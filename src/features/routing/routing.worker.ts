/**
 * 请求路径（routing）流的 SharedWorker 入口：整个浏览器只保留一条 ws，所有标签页共用。
 *
 * 为什么不是一个页面一条连接：面板常被同时开在好几个标签页里（一个挂在宿主 iframe 里、
 * 一个单独打开对账）。每页各连一条，服务端就要多跑一份广播对象；而这个 worker 让
 * “连不连”只由**所有标签页的可见性**决定——只要还有一个可见页面就保持连接，
 * 全部切到后台（或全关掉）才 `close()`。原来单页面里“切后台省流量”的语义就这样升级成了
 * 跨标签页的一份，用户行为不变，连接数从“标签页数”降到 1。
 *
 * 为什么页面不是 `new SharedWorker(new URL('./routing.worker.ts', import.meta.url))`：
 * 本仓库的客户端是 `Bun.build` 打的（不是 vite），`new URL(..., import.meta.url)` 会被
 * 原样保留、worker 产物根本不产出，dev 下直接 404。所以这个文件由
 * `scripts/build-worker.mjs` 预构建成固定路径 `/public/routing-worker.js`，页面用字符串
 * 常量加载（见 routing.tsx 的 WORKER_URL）。
 *
 * 为什么页面必须还留着主线程直连的降级：面板会被宿主用不带 allow-same-origin 的
 * sandbox iframe 嵌（文档是 opaque origin），那里 SharedWorker 可能构造就抛错、也可能每个
 * 标签页各拿到一个互不相干的 worker。把 worker 当唯一通路的话，那种嵌入下页面就永远没有数据。
 *
 * 这个文件**不解析帧**：数据从 ws 原样搬到页面端口，解析留在页面（`parseRoutingStageBatch`）。
 * worker 跑在独立线程上，别在那里做每 300ms 一次的 JSON 解析和合并。
 *
 * 端口池 + 可见性 + 连接判定全部收在 `createRoutingStreamHub` 里（纯依赖注入的工厂，
 * 不碰模块顶层状态），文件末尾只剩“把它接到 SharedWorker 上”的几行——这样那套判定
 * 才可能被 `__tests__/routing-worker.test.ts` 直接拉进 node 里跑（见 AGENTS.md 的单文件闭环）。
 *
 * 消息协议：
 * - 页面 -> worker
 *   - `{ type: 'init' }`：页面挂上。worker 立刻回当前状态，可见端口再补一帧最近帧（若有），
 *     新标签页因此不用空等下一拍；
 *   - `{ type: 'visibility', hidden: boolean }`：页面切前台/后台时上报的真实可见性；
 *   - `{ type: 'pong' }`：对心跳的应答（页面还活着）；
 *   - `{ type: 'bye' }`：页面卸载 / `pagehide`。MessagePort 没有 close 事件，端口只能靠这条
 *     消息出池（不出池的话可见端口数永远 > 0，那条 ws 就再也关不掉了）。这条消息是终局：
 *     之后同一个端口的消息不再把它收回池（只有心跳判死才允许“回来”，见 handleMessage）。
 * - worker -> 页面
 *   - `{ type: 'status', connected: boolean }`：ws 连没连上（页面据此画“已连上游”徽标）；
 *   - `{ type: 'frame', data: string }`：一帧原始 JSON 文本，未解析；
 *   - `{ type: 'ping' }`：心跳，页面回 `pong`（见 `heartbeatTick` 的注释）。
 */

import PartySocket from 'partysocket'

/** worker 发给页面的消息。 */
export type WorkerToPage =
  | { type: 'status'; connected: boolean }
  | { type: 'frame'; data: string }
  | { type: 'ping' }

/** 页面的消息：只认这四个 `type`，其余一律忽略（协议变了也不至于崩掉整个 worker）。 */
type PageToWorker =
  | { type: 'init' }
  | { type: 'visibility'; hidden: boolean }
  | { type: 'pong' }
  | { type: 'bye' }

/**
 * 端口的最小接口（`MessagePort` 天然满足）：worker 只用到这三个成员，
 * 测试用 `{ postMessage, start, close, onmessage }` 的假端口顶上。
 */
export interface RoutingPort {
  postMessage(message: WorkerToPage): void
  start?(): void
  onmessage: ((event: MessageEvent) => void) | null
}

/** 上游连接的最小接口（真身是 `PartySocket`，测试里换成假 socket）。 */
export interface RoutingSocket {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void
  close(): void
}

/** 每个端口的池内状态。 */
interface PortState {
  /** 只有可见端口才投递帧：隐藏的标签页拿到帧也只是被唤醒一次再丢掉。 */
  hidden: boolean
  /** 上次心跳之后**未被回应**的 ping 数：连续两个周期没 pong 就判死（见 heartbeatTick）。 */
  missed: number
}

/** 心跳周期（毫秒）。5s 是“发现页面没了”和“别让 worker 空转”之间的折中。 */
const HEARTBEAT_MS = 5_000
/** 连续几个周期收不到 pong 就认定那个页面不在了。 */
const MISSED_PONGS = 2

export interface RoutingStreamHubDeps {
  /** 建一条上游连接。全隐藏后再可见时会被再次调用（已 close 的实例不会自己醒）。 */
  createSocket: () => RoutingSocket
  /** 心跳定时器。默认用全局 `setInterval`；测试注入假表以便手推周期。 */
  setInterval?: (handler: () => void, ms: number) => unknown
  clearInterval?: (handle: unknown) => void
  /** 心跳周期，默认 5000ms。 */
  heartbeatMs?: number
  /** 连续几个周期没回 pong 判死，默认 2。 */
  missedPongs?: number
}

/** 工厂返回的操作面：worker 入口与测试都只通过它操纵端口池。 */
export interface RoutingStreamHub {
  /** 接一个新端口（`SharedWorker` 的 `onconnect` 里调）。 */
  handleConnect: (port: RoutingPort) => void
  /** 一条来自页面的消息（`port.onmessage` 也走这里，测试可以直接喂）。 */
  handleMessage: (port: RoutingPort, raw: unknown) => void
  /** 一条上游帧（原始 JSON 文本）：记一份并投递给所有可见端口。 */
  broadcastFrame: (data: string) => void
  /** 拆掉连接、停表、清池（worker 从不卸载，给测试与收尾用）。 */
  dispose: () => void
}

/**
 * 端口池 + 可见性 + 连接判定的全部逻辑。
 *
 * 依赖全部注入（建连接、定时器），模块顶层不留任何运行期状态：这个文件要被 node 下的
 * vitest 直接 import，顶层一旦有 `self.location` 之类就只能靠 mock 才跑得起来。
 */
export function createRoutingStreamHub(deps: RoutingStreamHubDeps): RoutingStreamHub {
  const heartbeatMs = deps.heartbeatMs ?? HEARTBEAT_MS
  const missedPongs = deps.missedPongs ?? MISSED_PONGS
  const startTimer =
    deps.setInterval ?? ((handler: () => void, ms: number) => globalThis.setInterval(handler, ms))
  const stopTimer =
    deps.clearInterval ??
    ((handle: unknown) => globalThis.clearInterval(handle as Parameters<typeof clearInterval>[0]))

  /** 在线端口池。键是端口身份：端口没有 id，也没有 close 事件（见文件头）。 */
  const ports = new Map<RoutingPort, PortState>()
  /**
   * 已经道过别的端口：`bye` 是终局。
   *
   * 页面说再见时会顺手把端口关掉，关掉的端口再也发不出消息，所以正常情况下不会被用到；
   * 留着它是为了挡住同一次卸载里跟在 `bye` 后面的迟到消息——那些不该把端口收回池
   * （否则“最后一个页面走了，ws 关掉”会被一条迟到的 visibility 推翻）。
   */
  const retired = new WeakSet<RoutingPort>()
  let socket: RoutingSocket | null = null
  /** 最近一帧（原始 JSON 文本）：新端口挂上时补推，不必空等下一拍。 */
  let lastFrame: string | null = null
  /** ws 的连接状态：只在变化时广播，避免每拍都给所有端口发一条 status。 */
  let connected = false
  /** 心跳定时器句柄；`null` 表示表停着（端口池空时不该空转）。 */
  let timer: unknown = null
  /** dispose 之后迟到的 microtask（排好的 reconcile）不许再建连接。 */
  let disposed = false

  function visibleCount(): number {
    let count = 0
    for (const state of ports.values()) if (!state.hidden) count += 1
    return count
  }

  /** 从池子里摘掉一个端口；池空就把心跳表停掉（没有页面就不该有定时器在跑）。 */
  function removePort(port: RoutingPort): boolean {
    const deleted = ports.delete(port)
    if (deleted && ports.size === 0) stopHeartbeat()
    return deleted
  }

  /**
   * 投递失败 / 心跳判死之后摘端口。
   *
   * 这两处都可能正跑在 `setConnected` / `broadcastFrame` 的广播循环里，同步 reconcile
   * 会在遍历途中就建/断连接，所以排到 microtask：循环先走完，再按新的可见端口数判定一次。
   * 不这么做的话，“最后一个可见端口被摘掉”就没人去 `shutdown()`，那条 ws 会一直挂着。
   */
  function evictPort(port: RoutingPort): void {
    if (!removePort(port)) return
    queueMicrotask(() => {
      if (disposed) return
      reconcile()
    })
  }

  /**
   * 往端口写一条消息；端口明显已经失效就顺手摘掉。
   *
   * 注意这个 `catch` **不是**兜底：按 HTML 规范，向已关闭 / 未纠缠的 MessagePort
   * `postMessage` 不抛异常，消息直接被丢掉（这里发的又都是可结构化克隆的纯对象，也不会
   * DataCloneError）。真正的兜底是心跳——页面崩溃 / 被系统回收时不发 `pagehide`，
   * 端口只表现为“再也不说话”，只能靠 ping/pong 发现（见 heartbeatTick）。
   */
  function post(port: RoutingPort, message: WorkerToPage): void {
    try {
      port.postMessage(message)
    } catch {
      evictPort(port)
    }
  }

  function setConnected(next: boolean): void {
    if (connected === next) return
    connected = next
    // 快照一份再遍历：post 失败会从池子里删，别在遍历中改结构。
    for (const port of [...ports.keys()]) post(port, { type: 'status', connected })
  }

  function broadcastFrame(data: string): void {
    lastFrame = data
    for (const [port, state] of [...ports]) {
      if (state.hidden) continue
      post(port, { type: 'frame', data })
    }
  }

  function ensureHeartbeat(): void {
    if (timer !== null) return
    timer = startTimer(heartbeatTick, heartbeatMs)
  }

  function stopHeartbeat(): void {
    if (timer === null) return
    stopTimer(timer)
    timer = null
  }

  /**
   * 心跳：每个周期给**所有**端口（**含隐藏端口**）发一条 ping，页面回 pong。
   *
   * 为什么必须有这一问一答：标签页崩溃 / 被系统回收时不会触发任何端口事件，`bye` 不会来；
   * 而 worker 侧往那种端口 postMessage 既不抛错也不报错（见 post 的注释），所以“端口还在
   * 池里”这件事本身说明不了页面还在。没有心跳时，一个死掉的可见端口会让 `visibleCount()`
   * 永远 > 0，那条跨标签页的 ws 就再也关不掉了；隐藏端口更糟——它一个帧都收不到，连
   * “投递失败”的机会都没有。
   *
   * 计数口径：每发一个 ping 就 +1，收到任意一条页面消息归零；累计到 `missedPongs`（默认 2，
   * 即整整两个周期没有回应）的端口在下一个周期被摘掉。也就是说一个再也不回话的页面会在
   * 2~3 个周期（10~15s）内出池。
   */
  function heartbeatTick(): void {
    for (const [port, state] of [...ports]) {
      if (state.missed >= missedPongs) {
        evictPort(port)
        continue
      }
      state.missed += 1
      post(port, { type: 'ping' })
    }
  }

  function connect(): void {
    if (socket !== null) return
    const next = deps.createSocket()
    socket = next
    // 回调里认一下实例身份：close() 之后新建的那一条不该被旧实例的迟到事件带偏状态。
    next.addEventListener('message', (event: MessageEvent) => {
      if (socket !== next) return
      broadcastFrame(String(event.data))
    })
    next.addEventListener('open', () => {
      if (socket === next) setConnected(true)
    })
    // 掉线只更新状态：重连由 partysocket 自己退避做，这里不排自己的重连。
    next.addEventListener('error', () => {
      if (socket === next) setConnected(false)
    })
    next.addEventListener('close', () => {
      if (socket === next) setConnected(false)
    })
  }

  /** 断开并把状态压回“没连上游”：close() 同时关掉 partysocket 的自动重连。 */
  function shutdown(): void {
    const current = socket
    socket = null
    // 先把状态置位：下面 close() 触发的事件里实例身份已经不匹配，不会再走到这里。
    setConnected(false)
    current?.close()
  }

  /**
   * 连接判定：只要还有至少一个可见端口就保持连接；所有端口都隐藏、或端口数归零就断开。
   *
   * 有端口重新可见时**新建**一个 PartySocket 实例重连——已 close 的实例不会自己醒；
   * 服务端对新连接会先补推最近一帧（并从停住的 seq 继续读增量），重连后舞台不会空等。
   */
  function reconcile(): void {
    if (visibleCount() > 0) connect()
    else shutdown()
  }

  function handleConnect(port: RoutingPort): void {
    ports.set(port, { hidden: false, missed: 0 })
    port.onmessage = (event: MessageEvent) => handleMessage(port, event.data)
    // 端口用 onmessage 赋值即已启动（显式 start 一次也无害：重复调用是幂等的）。
    port.start?.()
    ensureHeartbeat()
    // 这里**不** reconcile：页面挂上后保证会先发一条 `visibility`（见 routing.tsx 的
    // attachWorker），后台打开的标签页因此不会先把那条 ws 拉起来、再被 visibility 打回
    // shutdown——那等于白做一次握手 + 断开。连接判定只由 visibility / init 两个分支触发。
  }

  function handleMessage(port: RoutingPort, raw: unknown): void {
    const message = raw as Partial<PageToWorker> | null
    if (!message || typeof message !== 'object') return
    let state = ports.get(port)
    if (!state) {
      if (message.type === 'bye' || retired.has(port)) return
      // 端口不在池里却开口说话了：这不是噪声，而是“被判死之后又醒过来”的页面。
      // 后台标签页会被浏览器冻住定时器，收不到心跳 → 被当作死端口摘掉；解冻后它手里
      // 还是同一个 MessagePort，而它自己并不知道被摘了。解冻后它先发出的不一定是
      // visibility / init：队列里堆积的 ping 可能先被处理，页面先回 pong（或协议里的
      // 未知类型）。不收回来，那个页面就永久停在“有端口、但永远收不到帧”，而且不会降级。
      // 按可见收进来（fail-open）：掌活权仍在心跳那边，真没人的话它 2~3 个周期后又被摘掉。
      state = { hidden: false, missed: 0 }
      ports.set(port, state)
      ensureHeartbeat()
      // 收回池必须和连接判定绑定：否则 pong / 未知消息只会补回端口，可见端口数从 0
      // 变 1 却没人 reconcile，连接就永远拉不起来。
      reconcile()
    }
    // 任何一条消息都证明这个页面还活着（pong 只是最便宜的那一条，不必每拍都发）。
    state.missed = 0
    switch (message.type) {
      case 'init': {
        // 立刻回当前状态：页面不必空等下一拍才有徽标。
        post(port, { type: 'status', connected })
        // 最近一帧只补给可见端口：“隐藏端口一个帧都不收”是这一侧唯一的口径，
        // init 也不破例（它重新可见时下一拍就有新帧，最多等 300ms）。
        if (!state.hidden && lastFrame !== null) post(port, { type: 'frame', data: lastFrame })
        // 兜底：页面协议是“先 visibility 再 init”，这里多判一次，老页面（缓存里的旧脚本）
        // 只发 init 时也不会永远没有连接。
        reconcile()
        break
      }
      case 'visibility': {
        state.hidden = message.hidden === true
        reconcile()
        break
      }
      case 'pong': {
        // missed 已在上面的 `state.missed = 0` 里归零，这里无事可做。
        break
      }
      case 'bye': {
        // 端口出池。MessagePort 没有 close 事件，页面卸载只能靠这条消息告诉我们。
        retired.add(port)
        removePort(port)
        reconcile()
        break
      }
      default:
        break
    }
  }

  function dispose(): void {
    disposed = true
    stopHeartbeat()
    ports.clear()
    const current = socket
    socket = null
    connected = false
    current?.close()
  }

  return { handleConnect, handleMessage, broadcastFrame, dispose }
}

/**
 * `self` 在 tsconfig 的 DOM lib 里是 `Window`，没有 `onconnect`（那是 worker 全局对象才有的
 * 成员）。仓库的 lib 是 `["DOM", "DOM.Iterable", "ES2024"]`，不引入 lib.webworker
 * （它和 DOM 类型互斥，整个项目会炸），所以这里只把真正用到的那一个成员断言出来。
 */
const scope = globalThis as unknown as {
  onconnect: ((event: MessageEvent) => void) | null
}

const hub = createRoutingStreamHub({
  createSocket: () =>
    new PartySocket({
      // worker 的 location 就是加载脚本的那个 http(s) URL（脚本不是 blob URL，也不是
      // eval），所以这里拿到的 host / protocol 与页面同源，参数与页面直连时完全一致。
      host: self.location.host,
      // 不要以 `/` 开头：partysocket 会直接抛错（它自己会拼协议与主机）。
      basePath: 'feed/routing/stream',
      // 按页面协议定，https 面板必须是 wss（否则浏览器按混合内容拦掉）。
      protocol: self.location.protocol === 'https:' ? 'wss' : 'ws',
      // 纯下行：绝不 send（服务端收到上行就按 1008 关连接），发送队列也一并关掉，
      // 断线期间不会攒下永远发不出去的帧。
      maxEnqueuedMessages: 0,
      // 断开后 1s 起退避、最多 10s 一次：上游本来就 300ms 一拍，重连不必更密。
      minReconnectionDelay: 1_000,
      maxReconnectionDelay: 10_000,
    }),
})

scope.onconnect = (event: MessageEvent) => {
  const port = event.ports[0]
  if (!port) return
  hub.handleConnect(port)
}

// I have nothing but my burger and I want nothing more
