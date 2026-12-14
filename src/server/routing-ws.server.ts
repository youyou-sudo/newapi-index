import '@teyik0/furin/server-only'
import type { ElysiaWSLike } from 'elysia/ws/types'
import { toStageBatchPayload, type RoutingStageBatch } from '~/lib/routing/compact'
import { loadRoutingFeed } from '~/server/routing.server'

/**
 * 路由轨迹 ws 广播：全进程只有一个 300ms 定时器和一份在播帧。
 *
 * 为什么不每个连接各跑一个定时器（旧实现踩的坑）：
 * - 每连接一个 `setInterval` + 一次 `JSON.stringify`：连接数线性涨时，
 *   定时器回调数和序列化次数跟着线性涨，CPU 随人数飙；
 * - 广播：定时器只跑一份，所有连接共用同一份已序列化好的字符串，
 *   `loadRoutingFeed` 也只调一次（它内部还有 single-flight 兜底，
 *   但广播后根本不需要靠它去合并）。
 *
 * 为什么连接池是 `Map<ws.id, ws>` 而不是 `Set<ws>`：Elysia 交给 `open` 和 `close`
 * 的 ws **不是同一个 JS 对象**（内部每次 `Object.create(connection)` 新建一层），
 * 按对象身份入池/摘除会摘不掉，池子只涨不落、定时器永远停不下来。
 * `ws.id` 是同一个连接上稳定的字符串，是这里唯一可靠的连接身份。
 *
 * 生命周期：第一个客户端连上时懒启动定时器，最后一个断开时停掉并清状态；
 * 新客户端连上先补推最近一帧（若有），不用等下一拍。
 *
 * 不阻塞型：本模块跑在 Bun 的事件循环上，广播是“一次序列化 + 一轮 `ws.send`”，
 * 没有同步阻塞的 worker 线程占位（对比 PHP-FPM / sync worker：一长连接死占一个 worker）。
 */

/** 攒批间隔：窗口内的上游增量合并成一帧再广播，不逐条推。 */
export const ROUTING_BATCH_MS = 300

/**
 * `readyState` 里的“可写”值（等价于 `WebSocket.OPEN`）。
 *
 * 用字面量而不是 `WebSocket.OPEN`：这个值就是 ws 规范定的 1，服务端模块不必为了
 * 一个常量去依赖运行时全局对象存在。
 */
const WS_OPEN = 1

/** 在线连接池：键是 `ws.id`（连接身份），值是 `send`/`close` 都认得的那层包装。 */
const clients = new Map<string, ElysiaWSLike>()
let timer: ReturnType<typeof setInterval> | null = null
let polling = false
/** 单进程单游标：所有连接共用同一条上游增量读取线，不再每连接各记一份 afterSeq。 */
let afterSeq = 0
let lastSourceKey = ''
/** 最近播出去的那一帧：已经是线上格式（纯 JSON 文本），新连接直接补推这一份。 */
let lastFrame: string | null = null
const seenRowIds = new Set<number>()

function rememberRow(id: number): void {
  seenRowIds.add(id)
  // 安全阀：只增不减时给个上限，最旧的先丢（与服务端 provider token 表同口径）。
  while (seenRowIds.size > 2_000) {
    const oldest = seenRowIds.values().next().value
    if (oldest === undefined) break
    seenRowIds.delete(oldest)
  }
}

function startBroadcaster(): void {
  if (timer !== null) return
  timer = setInterval(() => {
    void broadcastTick()
  }, ROUTING_BATCH_MS)
}

function stopBroadcasterIfIdle(): void {
  if (clients.size > 0 || timer === null) return
  clearInterval(timer)
  timer = null
  // 没人看时把游标和去重集清掉：下次有人连上从 0 重读整段当前轨迹，
  // 不会因为进程空转了很久的旧游标漏掉中间的请求。
  afterSeq = 0
  lastSourceKey = ''
  lastFrame = null
  seenRowIds.clear()
}

async function broadcastTick(): Promise<void> {
  // 上一次还没回来就跳过这一拍：晚一拍只是合并进下一帧，不丢增量。
  if (polling) return
  polling = true
  let batch: RoutingStageBatch | null = null
  try {
    const feed = await loadRoutingFeed(afterSeq)
    const snapshot = feed.snapshot
    const sourceKey = `${feed.source.state}|${feed.source.warning ?? ''}|${feed.source.fetchedAt ?? ''}`
    const sourceChanged = sourceKey !== lastSourceKey
    if (snapshot) {
      const freshRows = snapshot.routes.filter((route) => !seenRowIds.has(route.id))
      for (const route of freshRows) rememberRow(route.id)
      afterSeq = Math.max(afterSeq, snapshot.seq)
      batch = toStageBatchPayload(feed, freshRows)
    } else if (sourceChanged) {
      batch = toStageBatchPayload(feed, [])
    }
    if (batch) lastSourceKey = sourceKey
  } catch {
    // loadRoutingFeed 永不 reject；真抛了就这一拍不广播，下一拍接着来。
  } finally {
    polling = false
  }
  if (!batch || clients.size === 0) return

  // 一次序列化、全员共用同一个字符串：连接数涨不涨，序列化次数恒定。
  // 帧就是 JSON 本身，没有 SSE 的 `data: ...\n\n` 包装。
  const frame = JSON.stringify(batch)
  lastFrame = frame
  for (const [id, ws] of clients) {
    try {
      if (ws.readyState === WS_OPEN) ws.send(frame)
    } catch {
      // 单条连接写失败不能拖垮这一拍：摘掉它，其余连接照常收帧。
      // 摘完池空了下面的停表判断会接管（不在这里提前 return）。
      clients.delete(id)
    }
  }
  if (clients.size === 0) stopBroadcasterIfIdle()
}

/**
 * 把一个连接挂进广播池。
 *
 * 入池立刻补推最近一帧：页面刚挂上时舞台不该空等到下一拍（最多 300ms，但首帧
 * 还带着“未配置 / 连不上”的原因文案，早一帧就少一次无提示的空白）。
 */
export function routingWsOpen(ws: ElysiaWSLike): void {
  clients.set(ws.id, ws)
  if (lastFrame !== null) {
    try {
      ws.send(lastFrame)
    } catch {
      // 连首帧都写不出去，这条连接已经废了：摘掉，别等下一拍再来一次失败。
      clients.delete(ws.id)
      stopBroadcasterIfIdle()
      return
    }
  }
  startBroadcaster()
}

/** 连接断开：出池；池空了就停表并清游标（与 SSE 版的 cleanup 等价）。 */
export function routingWsClose(ws: ElysiaWSLike): void {
  clients.delete(ws.id)
  stopBroadcasterIfIdle()
}

/** 在线连接数（验收/调试用）：广播池里现在的连接数。 */
export function routingWsClientCount(): number {
  return clients.size
}
