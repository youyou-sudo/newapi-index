/**
 * 请求路径（routing）域的 UI 闭环：section 外壳 + 轮询 + 舞台渲染。
 *
 * 纯函数模块（labels / ghosts / motion / wiring 与 lib/routing/*）保持独立：它们被
 * 测试直接 import，且不依赖 React。
 *
 * 区块顺序固定为 Types → Mutations → Route → Subcomponents。
 */

import {
  Handle,
  Position,
  ReactFlow,
  getBezierPath,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type Node,
  type NodeProps,
  type NodeTypes,
} from '@xyflow/react'
import { Activity, Waypoints } from 'lucide-react'
import PartySocket from 'partysocket'
import { useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect, useReducer, type CSSProperties } from 'react'
import { Skeleton } from '~/components/ui/skeleton'
import { expireGhosts, syncGhosts, type GhostTrip, type KnownTrip } from '~/features/routing/ghosts'
import { emptyStageCopy, SOURCE_NOTICE, durationLabel, bareModel, compactModelLabel, resetLabel, tokensLabel, usedPercentLabel } from '~/features/routing/labels'
import { advanceDot, dotTrip } from '~/features/routing/motion'
import { computeWiring, focusTrip, type WireState } from '~/features/routing/wiring'
import { parseCompactRows, parseRoutingStageBatch, type RoutingStageBatch } from '~/lib/routing/compact'
import { deriveRoutingView } from '~/lib/routing/derive'
import { easeInOut, layoutStage, stageMetrics, type Box, type Point } from '~/lib/routing/geometry'
import { frameForTrip, type TripFrame } from '~/lib/routing/timeline'
import type { RoutingFeed, RoutingView, RoutingRoute, RoutingSnapshot, RoutingSourceInfo, TripView, SeatView } from '~/lib/routing/types'
import { cn } from '~/lib/utils'

// === Types ===

interface RoutingSectionProps {
  /** 首页 loader 拿到的首屏快照（800ms 预算内没等到就是 undefined）。 */
  seed?: RoutingFeed
}

type RoutingStream = ReturnType<typeof useRoutingStream>

type SeatTone = 'ok' | 'fail' | 'live' | 'idle'

interface RoutingStageProps {
  view: RoutingView
  /** 服务端时钟与本机时钟的差（毫秒）：时间是服务端给的，动画按服务端时钟走。 */
  clockOffset: number
  /** 已经从上游读到数据（网关是否“已启用”还要看 mine）。 */
  connected: boolean
  /** 候选卡片上的账户身份画成 ***，默认打码。 */
  masked?: boolean
}

/** 舞台节点的 data：一个类型一份，组件只读自己那一份。 */
interface AgentNodeData extends Record<string, unknown> {
  label: string
  hue: string
  model: string | null
  active: boolean
  masked: boolean
  compact: boolean
}

interface HubNodeData extends Record<string, unknown> {
  enabled: boolean
  count: number
  compact: boolean
}

interface SeatNodeData extends Record<string, unknown> {
  seat: SeatView
  state: WireState
  hue: string | null
  held: boolean
  tone: SeatTone
  status: string | null
  rank: number | null
  nowMs: number
  masked: boolean
  compact: boolean
}

/** 连线的 data：静态状态由 computeWiring 给，逐帧动画只在 DOM 上抬状态。 */
interface WireEdgeData extends Record<string, unknown> {
  state: WireState
  hue: string | null
}

type AgentFlowNode = Node<AgentNodeData, 'agent'>
type HubFlowNode = Node<HubNodeData, 'hub'>
type SeatFlowNode = Node<SeatNodeData, 'seat'>
type StageNode = AgentFlowNode | HubFlowNode | SeatFlowNode
type StageEdge = Edge<WireEdgeData, 'route-wire'>

// === Mutations ===

/** 上游只保留最近一段轨迹；客户端也按这个上限丢最旧的，避免无限增长。 */
const MAX_ROUTES = 60

/**
 * worker 装上之后多久一条消息都没来就当它装死、降级到主线程直连。
 *
 * worker 侧每 5s 会给**所有**端口发一条心跳（含隐藏端口），所以一条正常通路最多 5s 内
 * 必定有消息进来；超过这个窗口还是一片静默，只可能是脚本起来了却卡住 / 端口压根没接到
 * worker 上，此时 `error` 事件也不会来（见 `attachWorker`）。
 */
const WORKER_WATCHDOG_MS = 5_000

/** 还没拿到第一份数据时的占位来源：页面此时只画骨架，不会读它。 */
const PENDING_SOURCE: RoutingSourceInfo = {
  state: 'unconfigured',
  fetchedAt: null,
  warning: null,
  revealed: false,
}

/**
 * 跨标签页复用的 SharedWorker 脚本：路径必须与 scripts/build-worker.mjs 的产物对齐。
 *
 * 为什么是写死的字符串，而不是 `new SharedWorker(new URL('./routing.worker.ts', import.meta.url))`：
 * 本仓库的客户端是 `Bun.build` 打的（不是 vite），那种写法里的 URL 会被原样保留、
 * worker 产物根本不产出，dev 下直接 404。所以 worker 由脚本预构建成固定路径的静态文件
 * （`/public/*` 在 dev / build / `--compile embed` 三种形态下挂在同一条静态前缀上）。
 *
 * 名字必须是固定的（下面 `new SharedWorker` 里写死的 `routing-stream`）：同源 + 同名 +
 * 同 URL 的 SharedWorker 全浏览器只有一个实例，那个实例才是“一份 ws 服务所有标签页”的由来。
 */
const WORKER_URL = '/public/routing-worker.js'

function parseTime(iso: string | undefined): number {
  const value = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(value) ? value : 0
}

/**
 * 订阅路由轨迹。
 *
 * 首屏那一条由首页 loader 拿好（SSR 也要有内容），挂载后打开一条同源 ws 长连接
 * `/feed/routing/stream`（不做成 server function：这条路径只是转发攒批帧）。服务端
 * 每 300ms 读一次上游增量、攒成一帧推过来，前端按 `id` 合并进同一个 Map——上游每次
 * 更新（多一次尝试、结束）都会重发整条路由，所以“新的覆盖旧的”就够了。
 *
 * 为什么是 ws 而不是 SSE：页面会被 new-api 的 sandbox iframe 嵌（opaque origin，
 * Origin: null），ws 没有 CORS 那一层；面板走 https 时连接也必须是 wss（明文 ws 会被
 * 浏览器按混合内容拦掉）。连接用 partysocket，自带指数退避重连。
 *
 * 谁去开这条连接：优先 SharedWorker（`routing.worker.ts`，预构建成
 * `/public/routing-worker.js`）。同源同名同 URL 的 SharedWorker 全浏览器只有一个实例，
 * 于是“一份 ws 服务所有标签页”——面板常被同时开在好几个标签里，一页一条连接就是白开。
 * 页面只通过 MessagePort 收帧、上报可见性，帧的解析与合并仍在页面侧（worker 只搬运）。
 *
 * 为什么还必须留着主线程直连（下面 `connectDirect`）：面板会被不带 allow-same-origin 的
 * sandbox iframe 嵌（opaque origin），那里 SharedWorker 可能构造就抛错、也可能每个标签页
 * 各拿到一个互不相干的 worker；把 worker 当唯一通路的话，那种嵌入下页面永远没有数据。
 * 所以构造抛错、或 worker 脚本 404 / 被 CSP 挡（worker 对象上的 `error` 事件）就永久
 * 降级到主线程直连，不反复重试。
 *
 * 切后台省流量：worker 通路把可见性交给 worker 判定——只要还有一个可见端口就保持连接，
 * 全部隐藏（或全关掉）才 close()；主线程通路仍旧自己按 `document.hidden` 断开/重连。
 * 两条通路都靠 partysocket 的 close() 一起关掉自动重连，切回前台**新建**实例重连
 * （已 close 的实例不会自己醒），从服务端停住的 `seq` 继续读增量，不漏新请求。
 */
export function useRoutingStream(seed: RoutingFeed | undefined): {
  /** 最近一份完整数据；种子缺失时在第一帧 ws 帧返回前是 undefined。 */
  feed: RoutingFeed | undefined
  view: RoutingView
  source: RoutingSourceInfo
  live: boolean
  /** 服务端时钟 - 本机时钟（毫秒）：舞台上的飞行时刻一律按服务端时钟算。 */
  clockOffset: number
} {
  const seedNow = parseTime(seed?.snapshot?.now) || Date.now()
  const [feed, setFeed] = useState<RoutingFeed | undefined>(seed)
  /** 每次赶上一次服务端时间戳就更新，供舞台把本机时钟换算成服务端时钟。 */
  const [clockOffset, setClockOffset] = useState(0)
  // 种子里已经是一次成功的读取，首屏就该显示“已连上游”，否则会先闪一下“等待上游”。
  const [live, setLive] = useState(seed?.source.state === 'connected')
  const [revision, setRevision] = useState(0)

  const mapRef = useRef<Map<number, RoutingRoute>>(new Map())
  const seqRef = useRef(0)

  // 首屏种子：SSR 与 hydration 用同一个服务端时刻推导，首帧因此是静止且一致的。
  useEffect(() => {
    const snapshot = seed?.snapshot
    if (!seed || !snapshot) return
    const map = mapRef.current
    for (const route of snapshot.routes) map.set(route.id, route)
    trim(map)
    seqRef.current = snapshot.seq
    setClockOffset(parseTime(snapshot.now) - Date.now())
    setFeed(seed)
  }, [seed])

  useEffect(() => {
    /** 降级通路（主线程直连）的那条 ws。 */
    let socket: PartySocket | null = null
    /** worker 通路：SharedWorker 实例与其端口；降级后一直是 null。 */
    let worker: SharedWorker | null = null
    let port: MessagePort | null = null
    /** 走哪条通路。worker 一旦不可用就永久降级：不反复重试，免得每次重连都撞同一个错。 */
    let mode: 'worker' | 'direct' = 'worker'
    /** effect 已清理：迟到的 worker 事件不许再建连接（否则会漏一条关不掉的 ws）。 */
    let stopped = false
    /** worker 上次报过的 connected（只认 true 那一次，见 onWorkerStatus）。 */
    let workerSaidConnected = false
    /** 「worker 装死」兜底的定时器句柄；`null` 表示没在等。 */
    let watchdog: ReturnType<typeof setTimeout> | null = null

    const clearWatchdog = () => {
      if (watchdog === null) return
      clearTimeout(watchdog)
      watchdog = null
    }

    const merge = (incoming: RoutingFeed) => {
      const snapshot = incoming.snapshot
      if (!snapshot) {
        // 这一帧没读到快照（未配置 / 被拒 / 连不上）：保留上一份内容，只换状态。
        setFeed((previous) => ({
          snapshot: previous?.snapshot ?? null,
          source: incoming.source,
        }))
        return
      }
      // 上游重启后 seq 会回落：清空本地合并表。服务端那边 afterSeq 也只进不退，
      // 所以 seq 回落的这一帧先丢掉——下一拍服务端见 seq < afterSeq 会从 0 重读整段，
      // 那时前端 seqRef 已经归零，能接住整段（见 api/routing.ts 的 tick）。
      if (snapshot.seq < seqRef.current) {
        mapRef.current.clear()
        seqRef.current = 0
        return
      }
      const map = mapRef.current
      for (const route of snapshot.routes) map.set(route.id, route)
      trim(map)
      seqRef.current = Math.max(seqRef.current, snapshot.seq)
      setClockOffset(parseTime(snapshot.now) - Date.now())
      setFeed(incoming)
      setRevision((value) => value + 1)
    }

    const applyBatch = (batch: RoutingStageBatch) => {
      // rows 是紧凑行线格式：只做 200 条截断后丢弃，不渲染列表（舞台只看 feed）。
      parseCompactRows(batch.rows)
      merge(batch.feed)
      setLive(batch.source.state === 'connected')
    }

    /**
     * 一帧就是一条原始 JSON 文本（服务端攒批后的 `RoutingStageBatch`）。
     *
     * 两条通路共用它：ws 的 `event.data` 与 worker 转发的 `data` 是同一份字符串，
     * 所以解析只在这里做一次（worker 不解析，省那条线程的 CPU）。
     */
    const onFrame = (raw: unknown) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(String(raw)) as unknown
      } catch {
        // 一帧坏数据不拖垮连接：丢这一帧，下一帧接着来。
        return
      }
      const batch = parseRoutingStageBatch(parsed)
      if (batch) applyBatch(batch)
    }

    /**
     * 连接掉了（error / close）：先按“没连上游”显示。
     *
     * 不用自己排重连——partysocket 会退避重连；重连成功后服务端照旧推帧，第一帧的
     * `source.state` 会把 `live` 重新置位，所以这里只降不升。
     */
    const onDown = () => setLive(false)

    /**
     * worker 报来的 `connected`：只允许**往下压**，不许往上抬。
     *
     * 为什么不直接 `setLive(message.connected)`：worker 的 `open` 事件比上游第一帧先到，
     * 直接置真会让徽标先亮起来，而紧接着那一帧的 `source.state` 可能还是 unconfigured /
     * error（要等下一拍才纠正），于是先亮后灭；反过来，冷启动时 `init` 会如实回报
     * `connected: false`，又要把种子给的 `live: true` 压成 false，白闪一帧“等待上游”。
     *
     * 所以：`true` 一律认（徽标该亮）；`false` 只在它曾报过 `true` 之后才认（那是真的掉了），
     * 首次的 `false` 直接忽略——那时该由帧里的 `source.state` 说了算。
     */
    const onWorkerStatus = (next: boolean) => {
      if (next) {
        workerSaidConnected = true
        setLive(true)
        return
      }
      if (workerSaidConnected) setLive(false)
    }

    /**
     * 降级通路：主线程直连（partysocket，自带指数退避重连）。
     *
     * 参数与 worker 侧完全一致：同一个 host、同一条 `feed/routing/stream`、纯下行
     * （`maxEnqueuedMessages: 0`，绝不 send）、按页面协议定 ws / wss。
     */
    const connectDirect = () => {
      if (socket || document.hidden) return
      socket = new PartySocket({
        // host 只认“主机[:端口]”：partysocket 自己会剥掉协议前缀与结尾的 `/`。
        host: window.location.host,
        // basePath 以 `/` 开头 partysocket 会直接抛错；路径与原来的 SSE 完全一致。
        basePath: 'feed/routing/stream',
        // 默认规则靠主机名前缀猜（localhost / 内网段 → ws），代理域名会被猜成 wss：
        // 直接按页面协议定，https 面板一定是 wss（否则浏览器按混合内容拦掉）。
        protocol: window.location.protocol === 'https:' ? 'wss' : 'ws',
        // 纯下行，不调用 send()：把发送队列关掉，断线期间不会攒下永远发不出去的帧。
        maxEnqueuedMessages: 0,
        // 断开后 1s 起退避、最多 10s 一次：上游本来就是 300ms 一拍，重连不必更密。
        minReconnectionDelay: 1_000,
        maxReconnectionDelay: 10_000,
      })
      socket.addEventListener('message', (event: MessageEvent) => onFrame(event.data))
      socket.addEventListener('error', onDown)
      socket.addEventListener('close', onDown)
    }

    const disconnectDirect = () => {
      // close() 同时把 _shouldReconnect 关掉：不手动重连，后台就真的静默。
      socket?.close()
      socket = null
    }

    /**
     * 把 worker 端口摘掉（此后不再用它）。
     *
     * MessagePort 没有 close 事件，worker 那边只能靠 `bye` 消息知道页面走了；这里只管
     * 本侧收尾，`bye` 由调用方按场景发（脚本压根没起来时就没什么可道别的）。
     */
    const detachWorker = () => {
      const current = port
      port = null
      worker = null
      if (!current) return
      current.onmessage = null
      current.close()
    }

    /**
     * 离开页面：告诉 worker 这个端口没了。页面被直接关掉时 effect 的 cleanup 不会跑，
     * `pagehide` 才是可靠的那一下。
     *
     * 为什么必须靠消息：端口关掉后 worker 那边只是“不再有消息进来”，不清出池的话
     * 可见端口数永远 > 0，那条跨标签页的 ws 就再也关不掉了。
     */
    const sayBye = () => {
      // 说再见就意味着这条端口不再由我们看着：兜底定时器必须一起停，否则页面被冻进往返
      // 缓存、复活后第一拍之前它就先把正常通路误判成“装死”并降级掉。
      clearWatchdog()
      const current = port
      if (!current) return
      try {
        current.postMessage({ type: 'bye' })
      } catch {
        // 端口已经废了：worker 侧真正的兜底是心跳（往死端口 postMessage 不抛错，见 worker）。
      }
      detachWorker()
    }

    /**
     * 优先通路：SharedWorker。
     *
     * 返回 false 表示这条路走不通（浏览器没有 SharedWorker，或构造直接抛错：被不带
     * allow-same-origin 的 sandbox iframe 嵌时文档是 opaque origin，构造会抛）。
     */
    const attachWorker = (): boolean => {
      if (worker !== null) return true
      if (typeof SharedWorker === 'undefined') return false
      let next: SharedWorker
      try {
        next = new SharedWorker(WORKER_URL, { name: 'routing-stream' })
      } catch {
        return false
      }
      worker = next
      port = next.port
      // 脚本 404 / 被 CSP 挡：worker 根本不会 onconnect，只有这条 error 事件，拿到就降级。
      next.addEventListener('error', () => degradeToDirect())
      next.port.onmessage = (event: MessageEvent) => {
        // 收到**任意**一条消息（frame / status / ping）就说明 worker 是活的：装死兜底收工。
        clearWatchdog()
        const message = event.data as { type?: unknown; data?: unknown; connected?: unknown } | null
        if (!message || typeof message !== 'object') return
        // 帧原样转发过来：解析与合并仍旧走 onFrame（与主线程直连共用同一套逻辑）。
        if (message.type === 'frame') onFrame(message.data)
        // worker 的连接状态和帧里的 `source.state` 一起决定 live（只能往下压，见 onWorkerStatus）。
        else if (message.type === 'status') onWorkerStatus(message.connected === true)
        // 心跳：worker 每隔几秒问一次“你还在吗”。必须应答——页面崩溃 / 被系统回收时不会
        // 发 `pagehide`，worker 侧往死端口 postMessage 又不抛错，这条一问一答是它能察觉
        // “这个页面没了”的唯一信号（不回 pong 的端口会被清出池）。
        else if (message.type === 'ping') {
          try {
            next.port.postMessage({ type: 'pong' })
          } catch {
            // 回不了就不回：worker 那边照样会按超时把这个端口摘掉。
          }
        }
      }
      next.port.start()
      try {
        // 先报可见性再 init：后台打开的标签页不该把那条跨标签页的 ws 拉起来；
        // init 会让 worker 立刻补推最近一帧，新标签页不必空等下一拍。
        // worker 侧也按这个顺序设计：`onconnect` 里不判定连接，判定只看这两条消息。
        next.port.postMessage({ type: 'visibility', hidden: document.hidden })
        next.port.postMessage({ type: 'init' })
      } catch {
        // 端口建了却写不进去（worker 已经挂了）：直接降级，别留一个永远收不到帧的页面。
        detachWorker()
        return false
      }
      // 「worker 装死」的兜底：构造没抛错、`error` 事件也没来，但脚本可能压根卡住了、
      // 或者这个端口根本没被接到 worker 上——那样页面会一直停在“等帧、帧永远不来”，
      // 比降级更糟（连主线程直连都没有）。所以起一个定时器，在第一条消息到来之前倒计时。
      clearWatchdog()
      watchdog = setTimeout(() => {
        watchdog = null
        degradeToDirect()
      }, WORKER_WATCHDOG_MS)
      return true
    }

    /**
     * 降级到主线程直连：worker 第一次不可用时跑一次，之后不再尝试。
     *
     * 为什么非留这条路：面板会被 new-api 用不带 allow-same-origin 的 sandbox iframe 嵌
     * （opaque origin），那里 SharedWorker 可能构造抛错、也可能每个标签页各拿一个互不
     * 相干的 worker；把 worker 当唯一通路的话，那种嵌入下页面就永远没有数据。
     */
    const degradeToDirect = () => {
      if (stopped || mode === 'direct') return
      mode = 'direct'
      // 兜底定时器随通路一起作废：降级之后等的不再是 worker 的消息。
      clearWatchdog()
      // 先道别再摘端口：worker 可能只是“建起来了但用不了”，让它把这条端口清出池，
      // 否则它会一直以为还有个页面在看，那条 ws 就再也关不掉（脚本压根没起来时无害）。
      sayBye()
      // 连不连仍按当前可见性决定：后台标签页不该因为降级就开始连。
      connectDirect()
    }

    // 可见性：worker 通路只负责如实上报（连/断由 worker 按“还有没有可见端口”判定）；
    // 主线程通路自己断开/重连——后台攒下来的增量不补推，服务端 afterSeq 停在断开那拍，
    // 重连后从当前 seq 继续读（服务端每拍都读上游增量，不会漏新请求）。
    const onVisibilityChange = () => {
      if (mode === 'worker') {
        if (port === null) {
          // 端口在 pagehide 时已经关掉了（从往返缓存里复活的页面）：重新挂一个。
          if (!attachWorker()) degradeToDirect()
          return
        }
        try {
          port.postMessage({ type: 'visibility', hidden: document.hidden })
        } catch {
          degradeToDirect()
        }
        return
      }
      if (document.hidden) disconnectDirect()
      else connectDirect()
    }

    /**
     * 离开页面：`pagehide` 之后 effect 的 cleanup 不会跑（页面被直接关掉 / 冻进往返缓存），
     * 这一下才是可靠的道别时机。
     */
    const onPageHide = () => {
      // worker 通路：端口跟着页面一起没了，得主动说再见（见 sayBye）。
      sayBye()
      // 直连通路：`pagehide` 之后页面可能被冻进往返缓存，留着这条 ws 就是白占一条连接。
      if (mode === 'direct') disconnectDirect()
    }

    // 优先 worker；拿不到就当场降级（构造抛错 / 没有 SharedWorker 都走这里）。
    if (!attachWorker()) {
      mode = 'direct'
      connectDirect()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', onPageHide)
    // 从往返缓存（bfcache）复活时补挂回来：`pagehide` 里已经把端口关掉了，恢复只能重新挂。
    // 为什么不能只靠 `visibilitychange`：某些嵌入场景 / 移动端不会为“整页从缓存复活”补发
    // 可见性事件，那时页面就永久停在“没有帧、也没降级”的死状态。`pageshow` 一定会来
    // （首次加载也会来一次，此时端口还在，onVisibilityChange 只是空跑一遍上报）。
    window.addEventListener('pageshow', onVisibilityChange)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onVisibilityChange)
      // 组件卸载（换页 / HMR）：同样要让 worker 把端口摘掉，否则那条连接一直挂着。
      sayBye()
      disconnectDirect()
    }
  }, [])

  const view = useMemo(() => {
    const base = feed?.snapshot
    // 合并表是客户端唯一的事实来源，但它只在 effect 里播种：SSR 与 hydration 的
    // 第一帧还没有它，所以这里先把数据源自己的 routes 铺一层，再由合并表覆盖。
    // 少了这层，首屏 HTML 会是“最近 0 条”，hydrate 后才补上。
    const byId = new Map<number, RoutingRoute>()
    for (const route of base?.routes ?? []) byId.set(route.id, route)
    for (const [id, route] of mapRef.current) byId.set(id, route)

    const merged: RoutingSnapshot = {
      seq: base?.seq ?? seqRef.current,
      now: base?.now ?? new Date(seedNow).toISOString(),
      mine: base?.mine ?? false,
      totals: base?.totals ?? { requests: 0, rerouted: 0, errors: 0 },
      routes: [...byId.values()],
    }
    // LINGER 的判定用服务端时钟：本机时钟可能偏，偏了会让刚结束的路径立刻消失。
    return deriveRoutingView(merged, Date.now() + clockOffset)
  }, [feed, clockOffset, revision, seedNow])

  return {
    feed,
    view,
    source: feed?.source ?? PENDING_SOURCE,
    live,
    clockOffset,
  }
}

function trim(map: Map<number, RoutingRoute>): void {
  if (map.size <= MAX_ROUTES) return
  const oldest = [...map.values()].sort((a, b) => a.id - b.id).slice(0, map.size - MAX_ROUTES)
  for (const route of oldest) map.delete(route.id)
}


// === Route ===

/**
 * 首页里的一块“请求路径”图：只看图，不列请求。
 *
 * 数据通路：loader 的种子负责首屏（SSR 输出因此总是确定的形状，没有瀑布），
 * 挂载后由 useRoutingStream 打开一条同源 `/feed/routing/stream` ws 长连接（partysocket），
 * 服务端每 300ms 攒一批舞台增量推过来合并。种子缺失时先画骨架，第一帧回来就换成真的舞台。
 *
 * 身份默认在服务端就被抹成 ***，这里只把它画成高斯模糊的样子；本机调试
 * （revealed: true）时数据源会带真实账号与 provider，卡片直接显示原文，
 * 才能和上游页面逐张卡片对账。
 */
export function RoutingSection(props: RoutingSectionProps) {
  const stream = useRoutingStream(props.seed)
  const feed = stream.feed

  return (
    <section className="mt-12" aria-labelledby="routing-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2
            id="routing-heading"
            className="text-base font-semibold tracking-tight"
          >
            请求路径
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            每条真实调用怎么走：从智能体出发、在网关停靠、交给哪个账户，失败就退回换下一个。
            {feed?.source.revealed ? '本机调试：账户未打码。' : '账户已打码。'}
          </p>
        </div>
        {feed ? null : (
          <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
            <Activity aria-hidden="true" className="size-3.5" />
            正在读取轨迹…
          </span>
        )}
      </div>

      <div className="bg-card ring-border/70 mt-4 overflow-hidden rounded-2xl ring-1">
        {feed ? (
          <LiveStage stream={stream} />
        ) : (
          <div className="p-3 sm:p-4" aria-hidden="true">
            <Skeleton className="h-44 rounded-xl" />
          </div>
        )}
      </div>

    </section>
  )
}

function LiveStage(props: { stream: RoutingStream }) {
  const { view, source, live, clockOffset } = props.stream
  const hasTrips = view.trips.length > 0

  return (
    <>
      <div className="border-border/70 text-muted-foreground flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-3 py-2 text-[11px] sm:px-4">
        <span className="inline-flex items-center gap-1.5">
          <Activity aria-hidden="true" className="size-3.5" />
          实时
          <i
            aria-hidden="true"
            className={cn(
              'ml-0.5 size-1.5 rounded-full',
              live ? 'bg-success' : 'bg-muted-foreground/50',
            )}
          />
          {live ? '已连上游' : '等待上游'}
        </span>
        <span className="tabular">
          <LiveCount view={view} />
        </span>
      </div>

      {hasTrips ? (
        <RoutingStage
          view={view}
          clockOffset={clockOffset}
          connected={live}
          masked={!source.revealed}
        />
      ) : (
        <p className="text-muted-foreground px-4 py-10 text-center text-sm">
          {emptyStageCopy(source.state, view.mine).description}
        </p>
      )}

      <Narrative view={view} masked={!source.revealed} />

      {source.state === 'connected' ? null : (
        <p className="border-border/70 text-muted-foreground border-t px-3 py-2 text-[11px] leading-5 sm:px-4">
          {SOURCE_NOTICE[source.state]}
        </p>
      )}
    </>
  )
}

/** 在途 / 累计：放在同一个节点里，免得每秒重排两处文本。 */
function LiveCount(props: { view: RoutingView }) {
  const running = props.view.trips.filter((trip) => !trip.done).length
  return (
    <>
      在途 {running} · 累计 {props.view.totals.requests}
    </>
  )
}

/**
 * 最近一个请求是怎么被路由的——上游页面底部也有一句同样的说明。
 *
 * 名字都打了码，所以这里只讲“路由做了什么”：第几个候选、失败后退去哪、
 * 最后由谁回答、花了多久。没有在途请求时显示上一条。
 */
function Narrative(props: { view: RoutingView; masked: boolean }) {
  const trip = props.view.trips.reduce<(typeof props.view.trips)[number] | null>(
    (newest, candidate) => (!newest || candidate.startedAt >= newest.startedAt ? candidate : newest),
    null,
  )
  if (!trip) return null

  const last = trip.attempts[trip.attempts.length - 1]
  const seatName = (index: number) => {
    const seat = props.view.seats[index]
    if (!seat) return '未知位置'
    if (props.masked) return '***'
    return seat.who ?? seat.name ?? '未知位置'
  }
  const seconds = trip.ms ? `${(trip.ms / 1000).toFixed(trip.ms < 10_000 ? 1 : 0)} 秒` : null

  let sentence: string
  if (!last) {
    sentence = '路由还在挑候选。'
  } else if (!trip.done) {
    sentence = `路由把请求交给了第 ${trip.attempts.length} 个候选，正在等它作答。`
  } else if (trip.attempts.length === 1 && last.ok) {
    sentence = `路由把请求交给第一个候选（${seatName(last.seatIndex)}），它回答了这个请求${seconds ? `，用时 ${seconds}` : ''}。`
  } else if (last.ok) {
    sentence = `前 ${trip.attempts.length - 1} 个候选没答上来，路由退回网关后转给第 ${trip.attempts.length} 个（${seatName(last.seatIndex)}），由它回答${seconds ? `，共 ${seconds}` : ''}。`
  } else {
    sentence = `所有候选都没答上来（最后一个是 ${seatName(last.seatIndex)}：${last.status ?? '失败'}），请求以失败结束。`
  }

  return (
    <p className="border-border/70 text-muted-foreground border-t px-3 py-2 text-[11px] leading-5 sm:px-4">
      最近一个请求：{sentence}
    </p>
  )
}

// === Subcomponents ===

// I have nothing but my burger and I want nothing more

/**
 * RF 的节点/边类型表：模块级常量。
 *
 * 每次渲染新建一个对象会让 RF 认为所有节点都换了实现，整张图重建（每帧都在跑
 * 动画，重建就等于一直在闪）。所以这张表只建一次。
 */
const NODE_TYPES: NodeTypes = { agent: AgentNode, hub: HubNode, seat: SeatNode }
const EDGE_TYPES: EdgeTypes = { 'route-wire': RouteWire }

/** 舞台是只读的：RF 仍然要求这两个回调，全部吞掉。 */
const NOOP_NODES = () => {}
const NOOP_EDGES = () => {}

/** 舞台的最小高度：只有一两个节点时也不至于被压成一条。 */
const MIN_STAGE_HEIGHT = 184
/** 舞台上下留白，与 geometry.ts 的 padding 呼应（只用于算高度）。 */
const STAGE_PADDING = 76
/** 上限放宽到能放下 10 张候选卡：卡片有三行文字，压缩会裁字。 */
const MAX_STAGE_HEIGHT = 900
/** 连线状态的强弱：实线 < 流动虚线；rest / idle 都只是“没亮”。 */
const WIRE_RANK: Record<WireState, number> = { idle: 0, rest: 1, lit: 2, live: 3 }

function mergeState(base: WireState, animated: WireState): WireState {
  return WIRE_RANK[animated] > WIRE_RANK[base] ? animated : base
}

/**
 * 页面挂载之后才给出“现在”。
 *
 * 卡片上的“6 天后重置”是相对时间，如果 SSR 也照同一份时钟算，服务端渲染的文本
 * 与浏览器 hydrate 时算出的分钟数会差一点，React 会报 hydration 不一致。所以
 * 首帧一律不画相对时间（nowMs = 0），挂载后每分钟补一次。
 */
function useClientNow(clockOffset: number): number {
  const [nowMs, setNowMs] = useState(0)
  useEffect(() => {
    /**
     * 只认“第几分钟”，不认毫秒。
     *
     * 时钟偏移每轮轮询都会更新（服务端时刻 - 本机时刻），这个 effect 因此每 1.2 秒重跑
     * 一次。如果每次都写一个新的 nowMs，候选卡片的节点对象就每轮重建，React Flow 会把
     * 这些节点重新 adopt 一遍、各自重新 observe 一次——那个 ResizeObserver 回路就又被
     * 喂了一口。可“6 天后重置”这句话本来就是分钟级的，按分钟收敛没有任何视觉差别。
     */
    const minuteOf = (value: number) => Math.floor(value / 60_000)
    const tick = () => {
      const next = Date.now() + clockOffset
      setNowMs((before) => (minuteOf(before) === minuteOf(next) ? before : next))
    }
    tick()
    const handle = setInterval(tick, 60_000)
    return () => clearInterval(handle)
  }, [clockOffset])
  return nowMs
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false)
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => setReduced(query.matches)
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])
  return reduced
}

/**
 * 连线路径登记表：边组件把渲染出来的 `<path>` 挂进来，逐帧动画按 edgeId 取。
 *
 * 光点位置不再手算贝塞尔弧长——直接问浏览器要这条路径上的点
 * （`getTotalLength()` / `getPointAtLength()`）。手算的那份几何一旦和渲染出来的
 * 曲线差半个像素，点就会浮在线旁边；这里两者天然是同一条 `<path>`。
 */
const wirePaths = new Map<string, SVGPathElement>()

/**
 * 光点登记表。
 *
 * DotNode 是 RF 里单独渲染的组件，拿不到舞台组件的 ref，所以这张表提到模块级：
 * 逐帧动画按 routeId 取它这一帧要写 transform 的那个 div。
 */
const dotRegistry = new Map<number, HTMLElement>()

interface WireHit {
  point: Point
  length: number
}

/**
 * 沿一条已渲染的连线取点：t 是整条线的弧长比例，同时带回弧长。取不到返回 null。
 *
 * 取不到时退回该边上一帧的命中：RF 换边时旧 path 会先摘掉、新 path 还没
 * 挂上，中间那一帧直接退到网关中心，点就会闪回去一下。
 *
 * 注意这里只在“取不到”时用上一帧的命中兜底，不能拿上一帧的点跟这一帧
 * 比较、差太多就返回旧点：同一条线一帧要取两次（先量线尾、再按进度取点），
 * 第二次必然和第一次差很多，会被误判成“刚换边”而卡一帧，进度就跳一截。
 */
const lastWireHit = new Map<string, WireHit>()

function wireHit(edgeId: string, t: number): WireHit | null {
  const path = wirePaths.get(edgeId)
  if (!path) return lastWireHit.get(edgeId) ?? null
  let length = 0
  try {
    length = path.getTotalLength()
  } catch {
    // 还没进文档 / 浏览器不支持 SMIL 几何：这一帧就不画点。
    return lastWireHit.get(edgeId) ?? null
  }
  if (!Number.isFinite(length) || length <= 0) return lastWireHit.get(edgeId) ?? null
  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0))
  try {
    const point = path.getPointAtLength(length * clamped)
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return lastWireHit.get(edgeId) ?? null
    }
    const hit = { point: { x: point.x, y: point.y }, length }
    lastWireHit.set(edgeId, hit)
    return hit
  } catch {
    return lastWireHit.get(edgeId) ?? null
  }
}

/** 沿一条已渲染的连线取点：t 是整条线的弧长比例。取不到返回 null。 */
function pointOnWire(edgeId: string, t: number): Point | null {
  return wireHit(edgeId, t)?.point ?? null
}

function lerpPoint(from: Point, to: Point, t: number): Point {
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t }
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y)
}

/** 网关卡片中心：取不到连线时所有阶段都退回这里，绝不产生 NaN。 */
function hubMiddle(hub: Box): Point {
  return { x: hub.x + hub.width / 2, y: hub.y + hub.height / 2 }
}

/**
 * 补上“被网关盖住的半宽”：连线只画到网关边缘就停了（智能体线停在左边缘、
 * 候选线从右边缘出发），点按线上比例算时，上一段在左边缘收尾、下一段从右边缘
 * 起步，中间凭空跳一整格网关宽——就是现在看到的跳变。
 *
 * 解决：把缺的半段（线尾 -> 网关中心）算进总弧长。进网关的段在中心收尾，
 * 出网关的段从中心起步，有一段路在卡片下面走（光点层在 RF 节点之下、正被盖住），
 * 露面时已经在另一条线上了，左右连续、没有跳变。取不到线时退回中心点，同样不跳。
 */
interface HubLeg {
  /** 可见线长 */
  length: number
  /** 线在网关那一端的位置（t = hubT 的那个点） */
  tail: Point
  /** 线尾到网关中心的直线距离：被盖住那半段的长度 */
  hidden: number
}

function hubLeg(edgeKey: string | null, hubT: number, rest: Point): HubLeg | null {
  if (edgeKey === null) return null
  const hit = wireHit(edgeKey, hubT)
  if (hit === null) return null
  return { length: hit.length, tail: hit.point, hidden: distance(hit.point, rest) }
}

function clamp01Value(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0))
}

/**
 * 从远端（智能体/卡片）走进网关中心：t=0 在远端，t=1 在中心。hubT 是线在网关端那头的 t（0 或 1）。
 *
 * 取不到线返回 null 而不是中心点：连线刚重挂 / 还没进登记表的那一帧，返回中心会让
 * 球闪回网关中央再弹回线上（右边出程时最显眼的跳动就是这么来的）。调用方拿 null 时
 * 沿用上一帧的位置，等线挂回来再继续走。
 */
function pointEnteringHub(edgeKey: string | null, t: number, hubT: number, rest: Point): Point | null {
  const leg = hubLeg(edgeKey, hubT, rest)
  if (leg === null || edgeKey === null) return null
  const farT = 1 - hubT
  const total = leg.length + leg.hidden
  const arc = clamp01Value(t) * total
  if (arc < leg.length) {
    return pointOnWire(edgeKey, farT + (hubT - farT) * (arc / leg.length))
  }
  // 已进网关盖住的半段：沿“线尾 -> 中心”插值，点在卡片下。
  const k = leg.hidden > 0 ? (arc - leg.length) / leg.hidden : 1
  return lerpPoint(leg.tail, rest, clamp01Value(k))
}

/** 从网关中心走出到远端：t=0 在中心，t=1 在远端。hubT 同上；取不到线返回 null（见 pointEnteringHub）。 */
function pointLeavingHub(edgeKey: string | null, t: number, hubT: number, rest: Point): Point | null {
  const leg = hubLeg(edgeKey, hubT, rest)
  if (leg === null || edgeKey === null) return null
  const farT = 1 - hubT
  const total = leg.length + leg.hidden
  const arc = clamp01Value(t) * total
  if (arc < leg.hidden) {
    const k = leg.hidden > 0 ? arc / leg.hidden : 1
    return lerpPoint(rest, leg.tail, clamp01Value(k))
  }
  const k = leg.length > 0 ? (arc - leg.hidden) / leg.length : 1
  return pointOnWire(edgeKey, hubT + (farT - hubT) * clamp01Value(k))
}

/**
 * Frame -> 舞台坐标：点走的就是画出来的那条线。
 *
 * 智能体线 / 候选线都按稳定键（agent.key / seat.key）找路径，所以幽灵即使带着旧
 * 视图里的列位置，也只会点亮它真正归属的那条线。
 *
 * 进度按 easeInOut 映射成位置：起步和到站都慢、中段快一点，点才不像被瞬移过去。
 * 时长在 timeline.ts（BOARD_MS / OUT_MS / BACK_MS / HOME_MS），想整体快慢改那里。
 *
 * 过网关的几段（登机 / 出程 / 退回 / 回家）都走 pointEnteringHub / pointLeavingHub：
 * 连线在边缘截断、点却要穿过网关，在边缘处会直接跳到另一边。补上被盖住的半宽后，
 * 上一段在中心收尾、下一段从中心起步，连续不断。光点层在 RF 节点之下，穿网关时正被盖住。
 *
 * 朝向别搞错：智能体线是 agent -> hub，网关端在 t=1；候选线是 hub -> seat，网关端在 t=0。
 */
function pointForFrame(
  frame: TripFrame,
  hub: Box,
  agentKey: string | null,
  seatKey: string | null,
): Point | null {
  const rest = hubMiddle(hub)
  const travel = easeInOut(frame.progress)
  const agentEdge = agentKey === null ? null : `aw:${agentKey}`
  const seatEdge = seatKey === null ? null : `sw:${seatKey}`
  const onSeat = (t: number): Point => pointOnWire(seatEdge ?? '', t) ?? rest
  switch (frame.phase) {
    case 'boarding':
      // 走进网关中心收尾，而不是停在左边缘等出程从右边缘冒出来。
      return pointEnteringHub(agentEdge, travel, 1, rest)
    case 'outbound':
      // 从网关中心起步（前一小段在卡片下），出来时已在候选线上了。
      return pointLeavingHub(seatEdge, travel, 0, rest)
    case 'held':
      return onSeat(1)
    case 'back':
      // 退回也走进中心：再出发去下一候选时从中心起步，同样不跳。
      return pointEnteringHub(seatEdge, travel, 0, rest)
    case 'home':
      // 先回网关中心、再回智能体：两段各占一半时间，各自也是 easeInOut。
      return travel < 0.5
        ? pointEnteringHub(seatEdge, travel * 2, 0, rest)
        : pointLeavingHub(agentEdge, (travel - 0.5) * 2, 1, rest)
    default:
      return rest
  }
}

/**
 * 列表结构缓存：语义没变的元素复用上一轮的引用；整张表都没变时连数组也复用。
 *
 * React Flow 把 nodes/edges 当受控输入：数组或元素换成新对象，它就把节点重新 adopt
 * 一遍，然后每个节点都会**重新 observe 一次自己**。observe() 必定立刻投递一次回调，
 * 而 RF 在那个回调里同步测量、再更新内部状态——同一帧里剩下的通知投递不完，浏览器就报
 * “ResizeObserver loop completed with undelivered notifications”。
 *
 * 这里节点表每 1.2 秒（一轮轮询）重建一次，所以那个回路每轮都重放：卡片尺寸明明一个
 * 像素都没变，错误却一直在涨。只让真正变了的字段产出新对象，这条回路就没有触发源。
 */
function reuseStable<T extends { id: string }>(
  cache: { current: { list: Array<T>; byId: Map<string, T> } },
  next: Array<T>,
  same: (a: T, b: T) => boolean,
): Array<T> {
  const byId = new Map<string, T>()
  let changed = next.length !== cache.current.list.length
  const list = next.map((value) => {
    const before = cache.current.byId.get(value.id)
    if (before !== undefined && same(before, value)) {
      byId.set(value.id, before)
      return before
    }
    changed = true
    byId.set(value.id, value)
    return value
  })
  // 全部复用：连数组都不换，这一轮 RF 完全不动。
  if (!changed) return cache.current.list
  cache.current = { list, byId }
  return list
}

/** 候选卡片上真正画出来的那几个字段；轮询会重建 SeatView，引用不同但内容往往一样。 */
function sameSeatView(a: SeatView, b: SeatView): boolean {
  if (a === b) return true
  return (
    a.key === b.key &&
    a.who === b.who &&
    a.name === b.name &&
    a.model === b.model &&
    a.plan === b.plan &&
    a.kind === b.kind &&
    a.usedPercent === b.usedPercent &&
    a.tokens === b.tokens &&
    a.renews[0] === b.renews[0] &&
    (a.fallback ?? false) === (b.fallback ?? false)
  )
}

/** 两个舞台节点渲染出来的东西是否一样：位置、尺寸，以及各自 data 里的每个取值。 */
function sameStageNode(a: StageNode, b: StageNode): boolean {
  if (a.type !== b.type) return false
  if (a.position.x !== b.position.x || a.position.y !== b.position.y) return false
  if (a.style?.width !== b.style?.width || a.style?.height !== b.style?.height) return false
  if (a.data === b.data) return true
  switch (a.type) {
    case 'agent': {
      const next = (b as AgentFlowNode).data
      return (
        a.data.label === next.label &&
        a.data.hue === next.hue &&
        a.data.model === next.model &&
        a.data.active === next.active &&
        a.data.masked === next.masked &&
        a.data.compact === next.compact
      )
    }
    case 'hub': {
      const next = (b as HubFlowNode).data
      return (
        a.data.enabled === next.enabled &&
        a.data.count === next.count &&
        a.data.compact === next.compact
      )
    }
    case 'seat': {
      const next = (b as SeatFlowNode).data
      return (
        sameSeatView(a.data.seat, next.seat) &&
        a.data.state === next.state &&
        a.data.hue === next.hue &&
        a.data.held === next.held &&
        a.data.tone === next.tone &&
        a.data.status === next.status &&
        a.data.rank === next.rank &&
        a.data.nowMs === next.nowMs &&
        a.data.masked === next.masked &&
        a.data.compact === next.compact
      )
    }
    default:
      return false
  }
}

/** 连线的端点与状态没变就复用：RF 同样按引用判断边有没有变。 */
function sameStageEdge(a: StageEdge, b: StageEdge): boolean {
  return (
    a.source === b.source &&
    a.target === b.target &&
    a.sourceHandle === b.sourceHandle &&
    a.targetHandle === b.targetHandle &&
    a.type === b.type &&
    a.data?.state === b.data?.state &&
    a.data?.hue === b.data?.hue
  )
}

export function RoutingStage(props: RoutingStageProps) {
  const { view, clockOffset, connected, masked = true } = props
  const nowMs = useClientNow(clockOffset)
  const containerRef = useRef<HTMLDivElement | null>(null)
  /** 容器宽度：决定用宽屏还是窄屏（手机）尺寸，以及要不要整体缩放。 */
  const [viewportWidth, setViewportWidth] = useState(0)
  const reduced = usePrefersReducedMotion()

  // 分界不是屏幕宽度，而是“宽屏三列排得下吗”：比宽屏下限更窄就换窄屏尺寸，
  // 这样 640–703px 的平板/横屏手机不会落进“整块等比缩到 0.86”的那一档（字会变小）。
  const desktopMinWidth = stageMetrics(false).minWidth
  const compact = viewportWidth > 0 && viewportWidth < desktopMinWidth
  const metrics = useMemo(() => stageMetrics(compact), [compact])
  // 每一行占的高度：卡片本身 + 分组框留白（窄屏的分组框上下也各留 6px）。
  const rowHeight = metrics.nodeHeight + (compact ? 16 : 20)
  // 窄屏上下不必留出宽屏那么大的余量，否则手机会多出一屏空白。
  const stagePadding = compact ? 44 : STAGE_PADDING

  const stageHeight = useMemo(() => {
    const rows = Math.max(view.agents.length, view.seats.length, 1)
    return Math.min(MAX_STAGE_HEIGHT, Math.max(MIN_STAGE_HEIGHT, rows * rowHeight + stagePadding))
  }, [rowHeight, stagePadding, view.agents.length, view.seats.length])

  /**
   * 容器宽度 -> viewportWidth。
   *
   * 这里必须防自反馈环：`setViewportWidth` 会改 scale，scale 改外层 div 的高度，
   * 高度一变页面的纵向滚动条可能出现/消失，容器 `clientWidth` 跟着差约 15px，
   * 于是又触发一次 RO 通知——同一帧里没投递完的通知就是浏览器反复报的
   * “ResizeObserver loop completed with undelivered notifications”。
   *
   * 所以 RO 回调只**排队**、不当场 setState：下一帧再读一次宽度，差不到 1px 就当
   * 没变过（亚像素抖动不写状态，环路在第一圈就断了）。首帧那一次测量仍然是同步的，
   * 否则等比缩放的初值会慢一帧、先按 scale=1 画一下再跳。
   */
  useLayoutEffect(() => {
    const host = containerRef.current
    if (!host) return
    /** 上一次真正写进 state 的宽度：小于 1px 的差异一律视为没变。 */
    let applied = -1
    /** 已排队的帧句柄；非 0 表示这一帧已经排过，不再重复排队。 */
    let frame = 0
    const apply = () => {
      frame = 0
      const width = Math.round(host.clientWidth)
      if (width <= 0 || Math.abs(width - applied) < 1) return
      applied = width
      setViewportWidth(width)
    }
    const schedule = () => {
      if (frame !== 0) return
      frame = requestAnimationFrame(apply)
    }
    // 首帧同步量一次：等比缩放的初值不能等到下一帧。
    const initial = Math.round(host.clientWidth)
    if (initial > 0) {
      applied = initial
      setViewportWidth(initial)
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(host)
    return () => {
      observer.disconnect()
      if (frame !== 0) cancelAnimationFrame(frame)
    }
  }, [])

  // 三列排开至少 minWidth：容器更窄（手机竖屏）时整体等比缩下来，不出现横向滚动。
  const stageWidth = Math.max(metrics.minWidth, viewportWidth)
  // 量化到 0.001：比这更细的宽度抖动不该让 scale 连续变化，否则外层高度跟着抖，
  // 滚动条反复出现/消失又把宽度推回来——反馈环的另一半就在这里。
  const scale =
    viewportWidth > 0 ? Math.min(1, Math.floor((viewportWidth / stageWidth) * 1000) / 1000) : 1

  const layout = useMemo(
    () =>
      layoutStage({
        width: stageWidth,
        height: stageHeight,
        agentCount: view.agents.length,
        seatProviders: view.seats.map((seat) => seat.provider),
        compact,
      }),
    [stageWidth, stageHeight, view.agents.length, view.seats.length, compact],
  )

  const hueOfAgent = useMemo(() => {
    const map = new Map<number, string>()
    view.agents.forEach((agent, index) => map.set(index, agent.hue))
    return map
  }, [view.agents])

  /**
   * 网关**最后**那一条请求：卡片上“回答了这个请求 / 失败”与实线都只讲它。
   *
   * 之前按“所有近期请求里最后一次尝试”来算，于是一条旧请求的“回答了这个请求”会和
   * 在途请求的“作答中…”并排出现，看着像同一次路由同时用了两张卡（上游页面不会这样）。
   */
  const focus = useMemo(() => focusTrip(view.trips), [view.trips])

  /** 连线状态由数据决定，不逐帧改 DOM（CSS 负责流动）。 */
  const wiring = useMemo(() => computeWiring(view), [view])

  const activeAgents = useMemo(() => {
    const set = new Set<number>()
    for (const trip of view.trips) if (!trip.done) set.add(trip.agentIndex)
    return set
  }, [view.trips])

  const liveCount = useMemo(() => view.trips.filter((trip) => !trip.done).length, [view.trips])

  // ---- 逐帧动画：光点 --------------------------------------------------------
  /** 每条请求的“表演时间轴”（事件驱动，见 ./motion.ts 的 advanceDot）。 */
  const dotStatesRef = useRef(new Map<number, ReturnType<typeof advanceDot>>())
  /** 已经离开数据窗口、但动画还没播完的请求：一个点代表一条请求，不许中途删掉。 */
  const ghostsRef = useRef(new Map<number, GhostTrip>())
  /** 上一帧数据里的请求（用在被挤出窗口时留一份给 ghost）。 */
  const knownRef = useRef(new Map<number, KnownTrip>())
  const [ghostVersion, bumpGhosts] = useReducer((value: number) => value + 1, 0)
  /** 候选列：幽灵/尝试按稳定键找线，不按旧视图里的列位置。 */
  const seatsRef = useRef(view.seats)
  seatsRef.current = view.seats
  /** 最近一次渲染算出的“静态”连线状态（没有动画叠加时的样子）。 */
  const wiringRef = useRef(wiring)
  wiringRef.current = wiring
  /** 当前的智能体列：幽灵只按稳定键找线，不按旧视图里的列位置。 */
  const agentsRef = useRef(view.agents)
  agentsRef.current = view.agents
  /**
   * 已经离开数据窗口、但动画还没播完的请求。
   *
   * 数据窗口最多 10 条、最多 4 个智能体，新请求会把旧的挤出去；可旧请求的小点可能
   * 还在回程路上。一个点代表一条请求，所以在它播完之前要留在舞台上（见 renderFrame）。
   */
  const ghostTrips = useMemo(
    () => [...ghostsRef.current.values()].map((ghost) => ghost.trip),
    // ghostVersion 变化时重新取；view.trips 变化时同步逻辑在下面的 effect 里。
    [ghostVersion, view.trips],
  )
  const dotTrips = useMemo(() => [...view.trips, ...ghostTrips], [view.trips, ghostTrips])

  useEffect(() => {
    // 幽灵的数据不会再更新：离开窗口时还在途的尝试要在这里收尾，否则点会永远停在
    // 账号旁边（见 ./ghosts.ts）。智能体已经不在舞台上的请求直接不留。
    const changed = syncGhosts(
      knownRef.current,
      ghostsRef.current,
      view.trips,
      (trip) => view.agents[trip.agentIndex]?.key ?? null,
      Date.now() + clockRef.current,
    )
    if (changed) bumpGhosts()
  }, [view.trips])

  /** 最新请求的候选优先级：座号 -> 第几顺位（1 起）。 */
  const rankBySeat = useMemo(() => {
    const ranks = new Map<number, number>()
    focus?.prioritySeatIndexes?.forEach((seatIndex, order) => {
      // -1 是“这个候选没进舞台”的占位：它仍占着顺位号，只是没有卡片可标。
      if (seatIndex < 0) return
      if (!ranks.has(seatIndex)) ranks.set(seatIndex, order + 1)
    })
    return ranks
  }, [focus])

  const layoutRef = useRef(layout)
  const tripsRef = useRef(view.trips)
  const clockRef = useRef(clockOffset)
  layoutRef.current = layout
  tripsRef.current = view.trips
  clockRef.current = clockOffset

  useEffect(() => {
    /**
     * 这条请求此刻的“表演版”：事件驱动的动画时间轴（见 ./motion.ts 的 advanceDot）。
     * 回答一完成就排上返程，但返程仍按正常时长播放——不补播、不快进。
     */
    const animatedTripFor = (trip: TripView, nowMs: number): TripView => {
      const state = advanceDot(dotStatesRef.current.get(trip.routeId), trip, nowMs)
      dotStatesRef.current.set(trip.routeId, state)
      return dotTrip(state, trip)
    }

    /** 画一个光点，并把这一帧的时间轴描述返回给连线的处理逻辑。 */
    const paint = (trip: TripView, nowMs: number, agentKey: string | null): TripFrame => {
      const frame = frameForTrip(trip, nowMs)
      const dot = dotRegistry.get(trip.routeId)
      if (!dot) return frame
      if (!frame.visible) {
        // 挪到舞台外而不是 display:none：visibility 会让位图每帧重建。
        dot.style.transform = 'translate(-9999px,-9999px)'
        return frame
      }
      const seatIndex = frame.seatIndex ?? -1
      const seatKey = seatIndex < 0 ? null : (seatsRef.current[seatIndex]?.key ?? null)
      const point = pointForFrame(frame, layoutRef.current.hub, agentKey, seatKey)
      // 取不到线（刚重挂、还没进登记表）时留在上一帧位置，别闪回网关中心；下一帧线挂回来继续走。
      if (point === null) return frame
      const returning = frame.phase === 'back' || frame.phase === 'home'
      const failed = returning && trip.attempts[frame.attemptIndex]?.ok === false
      dot.style.transform = `translate(${point.x.toFixed(2)}px,${point.y.toFixed(2)}px)`
      dot.setAttribute('data-held', frame.phase === 'held' ? 'true' : 'false')
      dot.setAttribute('data-return', returning ? 'true' : 'false')
      dot.setAttribute('data-failed', failed ? 'true' : 'false')
      return frame
    }

    /**
     * 光点还在飞的时候，它走过的线要一直亮着。
     *
     * 请求一结束、又有新请求接手时，静态状态会立刻把旧线降回灰色虚线——可小点
     * 还在回程路上，线先没了就成了“点不在路径上”。这里按**动画时间轴**把这条
     * 线的状态抬回 lit/live，等小点飞完（frame.visible 变 false）再交还给静态状态。
     */
    const wireStateFor = (done: boolean): WireState => (done ? 'lit' : 'live')

    const mergeWire = (map: Map<string, WireState>, key: string, next: WireState): void => {
      const current = map.get(key)
      if (current === undefined || WIRE_RANK[next] > WIRE_RANK[current]) map.set(key, next)
    }

    const applyWires = (
      agentAnimated: Map<string, WireState>,
      seatAnimated: Map<string, WireState>,
    ): void => {
      const base = wiringRef.current
      const write = (edgeId: string, state: WireState): void => {
        const path = wirePaths.get(edgeId)
        if (!path) return
        if (path.getAttribute('data-state') !== state) path.setAttribute('data-state', state)
      }
      view.agents.forEach((agent, index) => {
        const baseState = base.agentStates[index] ?? 'idle'
        const animated = agentAnimated.get(agent.key)
        write(
          `aw:${agent.key}`,
          animated === undefined ? baseState : mergeState(baseState, animated),
        )
      })
      view.seats.forEach((seat, index) => {
        const baseState = base.seatStates[index] ?? 'rest'
        const animated = seatAnimated.get(seat.key)
        write(
          `sw:${seat.key}`,
          animated === undefined ? baseState : mergeState(baseState, animated),
        )
      })
    }

    /** 清理：离开画面的请求不再保留它的动画状态。 */
    const prune = (trips: Array<TripView>): void => {
      if (dotStatesRef.current.size <= trips.length) return
      const present = new Set(trips.map((trip) => trip.routeId))
      for (const routeId of dotStatesRef.current.keys()) {
        if (!present.has(routeId)) dotStatesRef.current.delete(routeId)
      }
    }

    /** 一张画面对：每个点在哪儿 + 每根线该亮成什么。 */
    const renderFrame = (nowMs: number): void => {
      const agents = new Map<string, WireState>()
      const seats = new Map<string, WireState>()
      let ghostsChanged = expireGhosts(ghostsRef.current, nowMs)
      // 幽灵的 agentIndex 是旧视图里的列位置，不能直接拿来点线：按稳定键查当前位置。
      const agentIndexByKey = new Map(
        agentsRef.current.map((agent, index) => [agent.key, index] as const),
      )
      // 数据窗口里 + 已经离开、但动画还没播完的请求：一个点代表一条请求。
      const trips: Array<TripView> = [...tripsRef.current]
      // 幽灵画的是它自己那条线（按稳定键），不是它离开时在视图里的列位置。
      const agentKeyOfTrip = new Map<number, string | null>()
      for (const trip of trips) {
        agentKeyOfTrip.set(trip.routeId, agentsRef.current[trip.agentIndex]?.key ?? null)
      }
      const present = new Set<number>(agentKeyOfTrip.keys())
      for (const ghost of ghostsRef.current.values()) {
        // 数据已经把它交还回来了（同步 effect 还没跑）：别画两遍。
        if (present.has(ghost.trip.routeId)) continue
        trips.push(ghost.trip)
        // 智能体已经不在舞台上：没有可以点亮的线，别点到别人身上。
        agentKeyOfTrip.set(
          ghost.trip.routeId,
          agentIndexByKey.has(ghost.agentKey) ? ghost.agentKey : null,
        )
      }
      for (const trip of trips) {
        const animated = animatedTripFor(trip, nowMs)
        const agentKey = agentKeyOfTrip.get(trip.routeId) ?? null
        const frame = paint(animated, nowMs, agentKey)
        if (!frame.visible) {
          // 播完（或本来就没有动画）的 ghost 交还；数据窗口里的请求由数据决定去留。
          if (ghostsRef.current.delete(trip.routeId)) ghostsChanged = true
          continue
        }
        const state = wireStateFor(trip.done)
        if (agentKey !== null) mergeWire(agents, agentKey, state)
        for (const attempt of trip.attempts) {
          if (attempt.seatIndex < 0) continue
          const seatKey = seatsRef.current[attempt.seatIndex]?.key
          if (seatKey !== undefined) mergeWire(seats, seatKey, state)
        }
      }
      applyWires(agents, seats)
      prune(trips)
      if (ghostsChanged) bumpGhosts()
    }

    if (reduced) {
      renderFrame(Date.now() + clockRef.current)
      return
    }

    let handle = 0
    const tick = () => {
      renderFrame(Date.now() + clockRef.current)
      handle = requestAnimationFrame(tick)
    }
    handle = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(handle)
  }, [reduced, layout])

  /** 节点/边的结构缓存：轮询每 1.2 秒重建一次表，只有内容真变了才换引用（见 reuseStable）。 */
  const nodesCache = useRef<{ list: Array<StageNode>; byId: Map<string, StageNode> }>({
    list: [],
    byId: new Map(),
  })
  const edgesCache = useRef<{ list: Array<StageEdge>; byId: Map<string, StageEdge> }>({
    list: [],
    byId: new Map(),
  })

  /** 舞台节点：三列卡片 + 每个正在播放的光点。位置全部来自 layoutStage 的纯坐标。 */
  const nodes = useMemo<Array<StageNode>>(() => {
    const list: Array<StageNode> = []
    view.agents.forEach((agent, index) => {
      const box = layout.agents[index]
      if (!box) return
      list.push({
        id: `agent:${agent.key}`,
        type: 'agent',
        position: { x: box.x, y: box.y },
        // RF 用节点尺寸决定首帧的 visibility：给出 initial* 才不会闪一下空白。
        style: { width: box.width, height: box.height },
        initialWidth: box.width,
        initialHeight: box.height,
        zIndex: 2,
        draggable: false,
        selectable: false,
        data: {
          label: agent.label,
          hue: agent.hue,
          model: latestModelForAgent(view, agent.key),
          active: activeAgents.has(index),
          masked,
          compact,
        },
      })
    })
    list.push({
      id: 'hub',
      type: 'hub',
      position: { x: layout.hub.x, y: layout.hub.y },
      style: { width: layout.hub.width, height: layout.hub.height },
      initialWidth: layout.hub.width,
      initialHeight: layout.hub.height,
      zIndex: 2,
      draggable: false,
      selectable: false,
      data: { enabled: connected && view.mine, count: liveCount, compact },
    })
    view.seats.forEach((seat, index) => {
      const box = layout.seats[index]
      if (!box) return
      const status = seatStatus(focus, index, wiring.heldSeats.has(index))
      list.push({
        id: `seat:${seat.key}`,
        type: 'seat',
        position: { x: box.x, y: box.y },
        style: { width: box.width, height: box.height },
        initialWidth: box.width,
        initialHeight: box.height,
        zIndex: 2,
        draggable: false,
        selectable: false,
        data: {
          seat,
          state: wiring.seatStates[index] ?? 'rest',
          hue: agentHueForSeat(view, seat.key, hueOfAgent),
          held: wiring.heldSeats.has(index),
          tone: status?.tone ?? 'idle',
          status: status?.label ?? null,
          rank: rankBySeat.get(index) ?? null,
          nowMs,
          masked,
          compact,
        },
      })
    })
    return reuseStable(nodesCache, list, sameStageNode)
    // 光点不在这个表里：它们挂在舞台层（RF 之外），不参与任何尺寸测量（见 RoutingStage 的返回）。
  }, [layout, view, wiring, activeAgents, liveCount, connected, masked, compact, nowMs, focus, hueOfAgent, rankBySeat])

  /** 连线：智能体 -> 网关 -> 候选卡片，状态仍由 computeWiring 决定。 */
  const edges = useMemo<Array<StageEdge>>(() => {
    const list: Array<StageEdge> = []
    view.agents.forEach((agent, index) => {
      list.push({
        id: `aw:${agent.key}`,
        type: 'route-wire',
        source: `agent:${agent.key}`,
        sourceHandle: 'out',
        target: 'hub',
        targetHandle: 'in',
        selectable: false,
        focusable: false,
        data: { state: wiring.agentStates[index] ?? 'idle', hue: agent.hue },
      })
    })
    view.seats.forEach((seat, index) => {
      list.push({
        id: `sw:${seat.key}`,
        type: 'route-wire',
        source: 'hub',
        sourceHandle: 'out',
        target: `seat:${seat.key}`,
        targetHandle: 'in',
        selectable: false,
        focusable: false,
        data: { state: wiring.seatStates[index] ?? 'rest', hue: agentHueForSeat(view, seat.key, hueOfAgent) },
      })
    })
    return reuseStable(edgesCache, list, sameStageEdge)
  }, [view.agents, view.seats, wiring, hueOfAgent])

  /**
   * 光点挂在舞台层（React Flow 之外）。
   *
   * 它们的位置由逐帧动画直接写 style.transform，本来就不需要 RF 的坐标系统；而作为 RF
   * 节点时，每个光点都会被 RF 的 ResizeObserver 观察一次、每轮轮询还要重新观察——10 个
   * 高频节点，纯粹是给那个回路加燃料。放在舞台上，它们完全不参与尺寸测量。
   */
  const dotPoints = dotTrips.map((trip) => (
    <DotNode
      key={trip.routeId}
      routeId={trip.routeId}
      hue={view.agents[trip.agentIndex]?.hue ?? 'currentColor'}
    />
  ))

  const seats = view.seats
  const agents = view.agents

  return (
    <div ref={containerRef} className="overflow-hidden">
      {/* 窄屏整体等比缩到容器宽度，不出现横向滚动；宽屏 scale = 1。
          高度向上取整：小数高度在部分浏览器下会让滚动条反复增减，反过来改容器宽度。 */}
      <div style={{ height: Math.ceil(stageHeight * scale) }}>
        <div
          data-slot="routing-stage"
          role="img"
          aria-label={`请求路径舞台：${agents.length} 个智能体、${seats.length} 个候选位置、${liveCount} 条在途请求`}
          className="relative"
          style={{
            height: stageHeight,
            width: stageWidth,
            transform: scale < 1 ? `scale(${scale})` : undefined,
            transformOrigin: 'top left',
          }}
        >
        {/* 渠道分组框画在 React Flow 之下、连线之后面：它只是版面的括注。 */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-0">
          {layout.groups.map((group) => {
            const count = group.to - group.from + 1
            const label = view.seats[group.from]?.name ?? group.provider
            return (
              <div
                key={`seat-group-${group.provider}-${group.from}`}
                data-slot="seat-group"
                className="border-border/60 absolute rounded-xl border"
                style={{ left: group.box.x, top: group.box.y, width: group.box.width, height: group.box.height }}
              >
                <span className="bg-card text-muted-foreground absolute -top-2 left-2 max-w-[calc(100%-12px)] truncate rounded px-1 text-[10px] leading-4">
                  {label}
                  {count > 1 ? ` · ${count} 个账号` : ''}
                </span>
              </div>
            )
          })}
        </div>

        {/* 光点层：在 RF 之下、分组框之上，和之前作为 RF 节点时一样被卡片挡住。 */}
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-[5]">
          {dotPoints}
        </div>

        <ReactFlow
          className="z-10"
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          defaultViewport={{ x: 0, y: 0, zoom: 1 }}
          fitView={false}
          minZoom={1}
          maxZoom={1}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag={false}
          zoomOnScroll={false}
          zoomOnPinch={false}
          zoomOnDoubleClick={false}
          preventScrolling={false}
          onNodesChange={NOOP_NODES}
          onEdgesChange={NOOP_EDGES}
          style={{ width: stageWidth, height: stageHeight }}
        />
        </div>
      </div>
    </div>
  )
}

/**
 * 一张候选卡片此刻的“路由状态”，措辞对齐上游页面：
 * 回答中… / 回答了这个请求 / 失败原因；这张卡这次没被用到就返回 null，
 * 由卡片改显示额度行（上游也是这么做的：一张卡只有一句状态）。
 */
function seatStatus(
  trip: TripView | null,
  seatIndex: number,
  held: boolean,
): { label: string; tone: SeatTone } | null {
  if (held) return { label: '回答中…', tone: 'live' }
  if (!trip) return null
  // 同一张卡可能被重试过两次：取这条请求里对它的最后一次尝试。
  const attempt = [...trip.attempts].reverse().find((entry) => entry.seatIndex === seatIndex)
  if (!attempt) return null
  if (!attempt.done) {
    // 数据打架（整条请求已经结束、这次尝试却没标完成）：按整条请求的结果收尾，
    // 别让“回答中…”永远钉在卡片上（时间轴早已按结束处理）。
    if (trip.done) {
      return trip.ok
        ? { label: '回答了这个请求', tone: 'ok' }
        : { label: trip.status === null ? '失败' : `${trip.status} · 失败`, tone: 'fail' }
    }
    return { label: '回答中…', tone: 'live' }
  }
  if (attempt.ok) {
    // 不显示耗时：卡片只讲“发生了什么”，秒数不写在状态里。
    return { label: '回答了这个请求', tone: 'ok' }
  }
  return { label: `${attempt.status ?? '失败'} · ${attempt.fail ?? '失败'}`, tone: 'fail' }
}

/** 某张座位卡当前归哪个智能体的颜色：取最近一条用到它的在途/刚结束请求。 */
function agentHueForSeat(
  view: RoutingView,
  seatKey: string,
  hueOfAgent: Map<number, string>,
): string | null {
  let best: { hue: string; at: number } | null = null
  for (const trip of view.trips) {
    const used = trip.attempts.some((attempt) => view.seats[attempt.seatIndex]?.key === seatKey)
    if (!used) continue
    const hue = hueOfAgent.get(trip.agentIndex)
    if (!hue) continue
    if (!best || trip.startedAt >= best.at) best = { hue, at: trip.startedAt }
  }
  return best?.hue ?? null
}

/** 智能体节点副标题：它最近一条请求的模型。 */
function latestModelForAgent(view: RoutingView, agentKey: string): string | null {
  const index = view.agents.findIndex((agent) => agent.key === agentKey)
  if (index < 0) return null
  let model: string | null = null
  let at = -Infinity
  for (const trip of view.trips) {
    if (trip.agentIndex !== index) continue
    if (trip.startedAt >= at) {
      at = trip.startedAt
      model = trip.model
    }
  }
  return model
}

/**
 * 连线：路径由 RF 算好交给 getBezierPath，状态由 data 决定；逐帧动画按 id 找 <path>。
 *
 * 直接写裸 <path> 而不是 <BaseEdge>：这里只需要一条线，而且必须拿到它自己的 DOM
 * 引用（动画按弧长取点）。BaseEdge 的内部 <path> 不转发 ref。
 */
function RouteWire(props: EdgeProps<StageEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data } = props
  const [path] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition })
  const state = data?.state ?? 'rest'
  const hue = data?.hue ?? null
  return (
    <path
      id={id}
      ref={(element: SVGPathElement | null) => {
        if (element) wirePaths.set(id, element)
        else wirePaths.delete(id)
      }}
      // 只挂自己的类，不用 react-flow__edge-path：@xyflow 的样式整体在
      // @layer xyflow 里，而图层顺序排在 tailwind 的 utilities 之后，
      // 那条默认描边会盖掉 .route-wire 的三态颜色。
      className="route-wire"
      data-state={state}
      d={path}
      fill="none"
      style={hue === null ? undefined : ({ '--agent': hue } as CSSProperties)}
    />
  )
}

/** 光点：位置每帧由动画循环写 transform，这里只负责挂一个可被点名的元素。 */
function DotNode(props: { routeId: number; hue: string }) {
  const { routeId, hue } = props
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !Number.isFinite(routeId)) return
    dotRegistry.set(routeId, element)
    return () => {
      dotRegistry.delete(routeId)
    }
  }, [routeId])
  return (
    <div
      ref={ref}
      className="route-pkt"
      data-route={routeId}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        transform: 'translate(-9999px,-9999px)',
        '--agent': hue,
      } as CSSProperties}
    />
  )
}

/** 左侧：发起请求的智能体。 */
export function AgentNode(props: NodeProps<AgentFlowNode>) {
  const { label, hue, model, active, masked, compact } = props.data
  // 窄屏用去了厂商前缀的短名；宽屏放得下，照上游原样显示。
  const modelLabel = model === null ? null : compact ? compactModelLabel(model) : bareModel(model)
  return (
    <div
      data-slot="agent-node"
      data-active={active ? 'true' : 'false'}
      className={cn(
        'size-full flex flex-col items-center justify-center rounded-xl border bg-card text-center transition-colors duration-300',
        compact ? 'gap-0 px-1' : 'gap-0.5 px-2',
        active ? 'border-foreground/40 shadow-sm' : 'border-border',
      )}
    >
      <Handle type="source" position={Position.Right} id="out" />
      <span
        aria-hidden="true"
        className={cn('rounded-full', compact ? 'mb-0 size-1.5' : 'mb-0.5 size-1.5')}
        style={{ backgroundColor: hue }}
      />
      <b
        title={masked ? undefined : label}
        className={cn(
          'max-w-full truncate font-semibold',
          compact ? 'text-[10px] leading-4' : 'text-xs',
          masked && 'blur-[2.5px] select-none',
        )}
      >
        {label}
      </b>
      <small
        title={model ?? undefined}
        className={cn(
          'max-w-full truncate text-muted-foreground',
          compact ? 'text-[9px] leading-3' : 'text-[10px]',
        )}
      >
        {modelLabel ?? '空闲'}
      </small>
    </div>
  )
}

/** 中间：把请求分发出去的网关，和上游页面一样给出“已启用/待命”的状态。 */
export function HubNode(props: NodeProps<HubFlowNode>) {
  const { enabled, count, compact } = props.data
  return (
    <div
      data-slot="hub-node"
      data-enabled={enabled ? 'true' : 'false'}
      className="size-full flex flex-col items-center justify-center gap-1 rounded-2xl border border-foreground/30 bg-card text-center shadow-sm"
    >
      <Handle type="target" position={Position.Left} id="in" />
      <Handle type="source" position={Position.Right} id="out" />
      <Waypoints aria-hidden="true" className={compact ? 'size-3.5 text-foreground' : 'size-5 text-foreground'} />
      <b className={compact ? 'text-[10px] leading-4 font-semibold' : 'text-xs font-semibold'}>网关</b>
      {compact ? (
        // 窄屏网关只有 46px 宽，塞不下“已启用”三个字：状态收成一个圆点，
        // 具体文案留给 title / 舞台的 aria-label。
        <span
          aria-hidden="true"
          title={enabled ? '已启用' : '待命'}
          className={cn(
            'size-1.5 rounded-full',
            enabled ? 'bg-success' : 'bg-muted-foreground/50',
          )}
        />
      ) : (
        <>
          <span
            className={cn(
              'rounded-full px-2 py-px text-[10px] font-medium',
              enabled ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground',
            )}
          >
            {enabled ? '已启用' : '待命'}
          </span>
          <small className="text-[10px] text-muted-foreground tabular">
            {count > 0 ? `${count} 条在途` : '没有在途'}
          </small>
        </>
      )}
    </div>
  )
}

/**
 * 一张候选卡片此刻的额度说明：账号看“已用 X% · N 天后重置”，
 * 只有 Key 才看“最近 X token”（上游按发给它的 token 数给 Key 排序）。
 */
function allowanceLine(seat: SeatView, nowMs: number): string | null {
  if (seat.kind === 'key') {
    const tokens = tokensLabel(seat.tokens)
    if (tokens) return `最近 ${tokens}`
  }
  const used = usedPercentLabel(seat.usedPercent)
  if (!used) return null
  const reset = resetLabel(seat.renews[0], nowMs)
  return reset ? `${used} · ${reset}` : used
}

/** 右侧：一次请求可能落到的候选位置（provider、它的 key 或账号）。 */
export function SeatNode(props: NodeProps<SeatFlowNode>) {
  const { seat, state, hue, held, tone, status, rank, nowMs, masked, compact } = props.data
  // 账号身份在服务端就已经换成等字数星号；渠道名是明文（分组标题要看得出渠道）。
  const identity = seat.who ?? seat.name
  const blurIdentity = masked && seat.who !== null
  const allowance = allowanceLine(seat, nowMs)
  const statusText = status ?? allowance ?? (seat.fallback ? '兜底模型' : '')

  const rankBadge =
    rank === null ? null : (
      <span
        aria-label={`本次路由第 ${rank} 个尝试`}
        title={`本次路由第 ${rank} 个尝试（列顺序跟随账号在该 provider 里的固定次序）`}
        className="shrink-0 rounded-full border border-border px-1 text-[9px] leading-4 text-muted-foreground tabular"
      >
        {rank}
      </span>
    )
  const identityText = (
    <b
      title={blurIdentity ? undefined : identity}
      className={cn(
        'min-w-0 flex-1 truncate text-xs font-medium',
        blurIdentity && 'blur-[2.5px] select-none',
      )}
    >
      {identity}
    </b>
  )
  const planChip =
    seat.plan === null ? null : (
      <span
        title={seat.plan}
        className={cn(
          'min-w-0 shrink-0 truncate rounded border border-border px-1 text-[9px] leading-4 text-muted-foreground',
          // 窄屏那张卡把标签放在第一行：身份是星号，可以让它多让出一点宽度。
          compact ? 'max-w-[62%]' : 'max-w-[45%]',
        )}
      >
        {seat.plan}
      </span>
    )
  const statusClass = cn(
    'min-w-0 truncate text-[10px] tabular',
    status === null && 'text-muted-foreground',
    tone === 'ok' && 'text-success',
    tone === 'fail' && 'text-destructive',
    tone === 'live' && 'text-foreground',
    tone === 'idle' && 'text-muted-foreground',
  )
  const statusTitle = seat.renews[0] ? `额度窗口重置于 ${seat.renews[0]}` : undefined

  return (
    <div
      data-slot="seat-node"
      data-seat={seat.key}
      data-state={state}
      data-held={held ? 'true' : 'false'}
      data-tone={tone}
      data-identity={masked ? 'masked' : 'revealed'}
      className={cn(
        'size-full flex flex-col justify-center gap-0.5 rounded-lg border bg-card transition-colors duration-300',
        compact ? 'px-2 pt-1.5 pb-2.5' : 'px-2.5 pt-1.5 pb-2.5',
        state === 'rest' && 'border-dashed opacity-70',
        state === 'live' && 'border-foreground/40',
      )}
      style={{
        ...(hue ? ({ '--agent': hue } as CSSProperties) : null),
        // “正在被回答”只换边框颜色，不加粗、不加光圈：边框还是 1px，视觉上不跳。
        ...(held && hue ? { borderColor: hue } : null),
      }}
    >
      <Handle type="target" position={Position.Left} id="in" />
      <div className="flex min-w-0 items-baseline gap-1.5">
        {rankBadge}
        {identityText}
        {/* 窄屏把方案标签挪到第一行：身份是打码星号，缩短它不丢信息，
            而“额度/状态”那句必须整句读得清。 */}
        {compact ? planChip : null}
      </div>
      {compact ? (
        <>
          <code
            title={seat.model}
            className="w-fit max-w-full min-w-0 truncate rounded bg-muted px-1 text-[10px] leading-4"
          >
            {seat.model}
          </code>
          <div title={statusTitle} className={cn(statusClass, 'leading-4')}>
            {statusText}
          </div>
        </>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
            {planChip}
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-1">{seat.model}</code>
          </div>
          <div title={statusTitle} className={statusClass}>
            {statusText}
          </div>
        </>
      )}
      {/* 额度条：回答中的卡片也要能看见额度。不贴卡片边，上下左右都留一点距离。 */}
      {seat.usedPercent === null ? null : (
        <div
          aria-hidden="true"
          className="bg-muted/80 absolute inset-x-2.5 bottom-1.5 h-[3px] overflow-hidden rounded-full"
        >
          <div
            className="bg-foreground/45 h-full rounded-full"
            style={{ width: `${Math.min(100, Math.max(0, seat.usedPercent))}%` }}
          />
        </div>
      )}
    </div>
  )
}
