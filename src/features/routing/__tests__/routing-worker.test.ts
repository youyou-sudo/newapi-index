import { describe, expect, it } from 'vitest'

import { createRoutingStreamHub, type RoutingPort, type RoutingSocket } from '../routing.worker'

/**
 * worker 侧“端口池 + 可见性 + 连接判定”的验收。
 *
 * 这些用例都冲着**为什么**去：跨标签页只许有一条 ws、后台标签页不许白拉连接、死掉的
 * 页面必须被清出池（否则那条 ws 永远关不掉）、旧实例的迟到事件不许带偏新实例。只断言
 * “不抛错”的写法在这里没有意义——真出问题时表现是“一条谁都关不掉的连接”和“永远没有帧”。
 */

/** worker 发给页面的消息（测试只关心 type / 字段，不关心顺序细节时就取这几个）。 */
interface Sent {
  type: string
  connected?: boolean
  data?: string
}

interface FakePort extends RoutingPort {
  /** 这个端口收到过的所有消息。 */
  sent: Sent[]
  /** 端口是否被 start 过（MessagePort 用 onmessage 赋值即已启动，但仍要显式 start 一次）。 */
  started: boolean
  /** 端口是否被页面关掉。 */
  closed: boolean
  close: () => void
  /** 模拟页面发来一条消息（走 onmessage，即真实通路）。 */
  deliver: (message: Record<string, unknown>) => void
}

function fakePort(): FakePort {
  const port: FakePort = {
    sent: [],
    started: false,
    closed: false,
    onmessage: null,
    postMessage(message) {
      port.sent.push(message as Sent)
    },
    start() {
      port.started = true
    },
    close() {
      port.closed = true
    },
    deliver(message) {
      port.onmessage?.({ data: message } as MessageEvent)
    },
  }
  return port
}

interface FakeSocket extends RoutingSocket {
  closed: boolean
  emit: (type: 'message' | 'open' | 'error' | 'close', event?: MessageEvent) => void
}

function fakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<(event: MessageEvent) => void>>()
  const socket: FakeSocket = {
    closed: false,
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
    close() {
      socket.closed = true
    },
    emit(type, event) {
      for (const listener of listeners.get(type) ?? []) listener(event ?? ({} as MessageEvent))
    },
  }
  return socket
}

/** 可手推的心跳表：真机 5s 一拍，测试里由 `tick()` 决定什么时候过去一个周期。 */
function fakeHeartbeat(): {
  running: boolean
  setInterval: (handler: () => void, ms: number) => unknown
  clearInterval: (handle: unknown) => void
  tick: (times?: number) => void
} {
  let handler: (() => void) | null = null
  const timers = {
    /** 表在跑吗：端口池空了就该停表，不让 worker 空转。 */
    running: false,
    setInterval: (next: () => void, _ms: number) => {
      timers.running = true
      handler = next
      return 1
    },
    clearInterval: (_handle: unknown) => {
      timers.running = false
      handler = null
    },
    tick: (times = 1) => {
      for (let index = 0; index < times; index += 1) {
        if (timers.running) handler?.()
      }
    },
  }
  return timers
}

function rig(): {
  hub: ReturnType<typeof createRoutingStreamHub>
  sockets: FakeSocket[]
  timers: ReturnType<typeof fakeHeartbeat>
} {
  const sockets: FakeSocket[] = []
  const timers = fakeHeartbeat()
  const hub = createRoutingStreamHub({
    createSocket: () => {
      const socket = fakeSocket()
      sockets.push(socket)
      return socket
    },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
  })
  return { hub, sockets, timers }
}

/** 挂一个端口并按页面的真实顺序上报：先可见性（`attachWorker` 的第一条消息），再 init。 */
function attach(
  hub: ReturnType<typeof createRoutingStreamHub>,
  hidden = false,
): FakePort {
  const port = fakePort()
  hub.handleConnect(port)
  port.deliver({ type: 'visibility', hidden })
  port.deliver({ type: 'init' })
  return port
}

/** 排好的 reconcile 走 microtask：断言“摘端口之后有没有断开”之前先把微任务放干净。 */
async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function types(port: FakePort, type: string): Sent[] {
  return port.sent.filter((message) => message.type === type)
}

describe('routing worker 的端口池', () => {
  it('两个可见端口只有一条上游连接，帧广播给两边的可见端口', () => {
    const { hub, sockets } = rig()
    const first = attach(hub)
    expect(sockets).toHaveLength(1)
    const second = attach(hub)
    // 第二个标签页不该开第二条 ws：这就是整个 SharedWorker 的存在理由。
    expect(sockets).toHaveLength(1)

    hub.broadcastFrame('{"seq":1}')
    expect(types(first, 'frame')).toHaveLength(1)
    expect(types(second, 'frame')).toHaveLength(1)
  })

  it('onconnect 不抢跑：页面报到可见性之前不建连接', () => {
    const { hub, sockets } = rig()
    const port = fakePort()
    hub.handleConnect(port)
    // 端口刚接上就 reconcile 的话，后台打开的标签页会先建连、紧接着被 visibility 打回
    // shutdown——白做一次握手 + 断开。
    expect(sockets).toHaveLength(0)
    port.deliver({ type: 'visibility', hidden: true })
    expect(sockets).toHaveLength(0)
    port.deliver({ type: 'visibility', hidden: false })
    expect(sockets).toHaveLength(1)
    expect(port.started).toBe(true)
  })

  it('init 补推当前 status 与最近一帧，隐藏端口只拿 status', () => {
    const { hub, sockets } = rig()
    attach(hub)
    sockets[0]!.emit('open')
    hub.broadcastFrame('{"seq":7}')

    const late = attach(hub)
    // 新标签页不必空等下一拍：当前状态 + 最近一帧一起给。
    expect(late.sent).toEqual([
      { type: 'status', connected: true },
      { type: 'frame', data: '{"seq":7}' },
    ])

    const background = attach(hub, true)
    // 隐藏端口一个帧都不收（心跳除外），“可见性”这一个口径在 init 上也不破例。
    expect(background.sent).toEqual([{ type: 'status', connected: true }])
  })

  it('隐藏端口不收帧，但心跳照样发给它', () => {
    const { hub, timers } = rig()
    const visible = attach(hub)
    const hidden = attach(hub, true)

    hub.broadcastFrame('{"seq":1}')
    expect(types(visible, 'frame')).toHaveLength(1)
    expect(types(hidden, 'frame')).toHaveLength(0)

    // 隐藏端口一个帧都收不到，连“投递失败”的机会都没有：判活只能靠心跳。
    timers.tick()
    expect(types(hidden, 'ping')).toHaveLength(1)
    expect(types(visible, 'ping')).toHaveLength(1)
  })

  it('全部隐藏就断开，重新可见时新建实例重连', () => {
    const { hub, sockets } = rig()
    const port = attach(hub)
    const first = sockets[0]!
    first.emit('open')

    port.deliver({ type: 'visibility', hidden: true })
    expect(first.closed).toBe(true)
    expect(port.sent.at(-1)).toEqual({ type: 'status', connected: false })

    port.deliver({ type: 'visibility', hidden: false })
    // 已 close 的实例不会自己醒，必须新建一条。
    expect(sockets).toHaveLength(2)
    expect(sockets[1]!.closed).toBe(false)
  })

  it('bye 把端口清出池；最后一个可见端口走掉就断开并停表', () => {
    const { hub, sockets, timers } = rig()
    const first = attach(hub)
    const second = attach(hub)
    const upstream = sockets[0]!
    expect(timers.running).toBe(true)

    second.deliver({ type: 'bye' })
    expect(upstream.closed).toBe(false)

    first.deliver({ type: 'bye' })
    expect(upstream.closed).toBe(true)
    // 池子空了：心跳表必须跟着停，不能让没有页面的 worker 空转。
    expect(timers.running).toBe(false)

    // 出池之后的端口再来迟到消息（比如 pagehide 与 visibilitychange 抢跑）一律忽略。
    first.deliver({ type: 'visibility', hidden: false })
    expect(sockets).toHaveLength(1)
    expect(upstream.closed).toBe(true)
  })

  it('连续两个周期不回 pong 的端口被清出池，最后可见端口被摘掉就断开', async () => {
    const { hub, sockets, timers } = rig()
    const port = attach(hub)
    const upstream = sockets[0]!
    upstream.emit('open')

    timers.tick()
    timers.tick()
    expect(types(port, 'ping')).toHaveLength(2)
    // 两个周期：还在给它机会（pong 可能还在路上）。
    expect(upstream.closed).toBe(false)

    timers.tick()
    await flush()
    // 第三个周期没等到回应：端口判死、摘掉；可见端口归零，那条 ws 必须关。
    expect(upstream.closed).toBe(true)
    expect(timers.running).toBe(false)
    expect(types(port, 'ping')).toHaveLength(2)
  })

  it('被判死的端口又开口说话时重新收进池（冻结的标签页解冻）', async () => {
    const { hub, sockets, timers } = rig()
    const port = attach(hub)
    const first = sockets[0]!
    first.emit('open')

    timers.tick(3)
    await flush()
    expect(first.closed).toBe(true)
    expect(timers.running).toBe(false)

    // 页面其实没死，只是定时器被冻住了：解冻后它手里还是同一个端口，只会继续上报可见性。
    // 这时不收回来，那个页面就永久停在“有端口、永远收不到帧”，而且它自己并不知道。
    port.deliver({ type: 'visibility', hidden: false })
    expect(sockets).toHaveLength(2)
    expect(sockets[1]!.closed).toBe(false)
    expect(timers.running).toBe(true)
    hub.broadcastFrame('{"seq":5}')
    expect(port.sent.at(-1)).toEqual({ type: 'frame', data: '{"seq":5}' })
  })

  it('被判死的端口只发来 pong 时也重新收进池并恢复连接', async () => {
    const { hub, sockets, timers } = rig()
    const port = attach(hub)
    const first = sockets[0]!
    first.emit('open')

    timers.tick(3)
    await flush()
    expect(first.closed).toBe(true)
    expect(timers.running).toBe(false)

    // 解冻后队列里堆积的 ping 先被处理，页面先回 pong（visibilitychange 可能根本不来）：
    // 端口已经出池，但这条 pong 必须把它收回来并拉起连接，否则页面永远收不到帧。
    port.deliver({ type: 'pong' })
    expect(sockets).toHaveLength(2)
    expect(sockets[1]!.closed).toBe(false)
    expect(timers.running).toBe(true)
  })

  it('每拍都回 pong 的端口一直留在池里，连接不断', async () => {
    const { hub, sockets, timers } = rig()
    const port = attach(hub)
    const upstream = sockets[0]!
    upstream.emit('open')

    for (let cycle = 0; cycle < 10; cycle += 1) {
      timers.tick()
      port.deliver({ type: 'pong' })
    }
    await flush()

    expect(upstream.closed).toBe(false)
    hub.broadcastFrame('{"seq":2}')
    expect(port.sent.at(-1)).toEqual({ type: 'frame', data: '{"seq":2}' })
  })

  it('投递失败摘掉最后一个可见端口之后，那条 ws 也跟着关掉', async () => {
    const { hub, sockets } = rig()
    const port = attach(hub)
    const upstream = sockets[0]!
    upstream.emit('open')

    // 真机上往死端口 postMessage 不抛错，但一旦抛了（端口被显式关掉 / 结构化克隆失败），
    // 摘端口之后没人 reconcile 的话 visibleCount 归零而 ws 还在——这里就是那条断言。
    port.postMessage = () => {
      throw new Error('port is gone')
    }
    hub.broadcastFrame('{"seq":3}')

    await flush()
    expect(upstream.closed).toBe(true)
  })

  it('旧 socket 实例的迟到事件不改新实例的状态', () => {
    const { hub, sockets } = rig()
    const port = attach(hub)
    const stale = sockets[0]!
    stale.emit('open')
    port.deliver({ type: 'visibility', hidden: true })
    port.deliver({ type: 'visibility', hidden: false })
    const fresh = sockets[1]!
    expect(fresh).not.toBe(stale)

    const before = port.sent.length
    stale.emit('open')
    stale.emit('message', { data: '{"stale":true}' } as MessageEvent)
    stale.emit('close')
    // 旧实例的 open / message / close 一条状态、一帧都不许冒出来。
    expect(port.sent.length).toBe(before)

    // 旧实例的帧也不能进 lastFrame：新端口 init 补推的必须是新实例收到的帧。
    const late = attach(hub)
    expect(late.sent.some((message) => message.type === 'frame')).toBe(false)

    fresh.emit('open')
    expect(port.sent.at(-1)).toEqual({ type: 'status', connected: true })
    fresh.emit('message', { data: '{"seq":9}' } as MessageEvent)
    expect(port.sent.at(-1)).toEqual({ type: 'frame', data: '{"seq":9}' })
    fresh.emit('close')
    expect(port.sent.at(-1)).toEqual({ type: 'status', connected: false })
  })
})
