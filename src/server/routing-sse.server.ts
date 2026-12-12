import '@teyik0/furin/server-only'
import { toStageBatchPayload, type RoutingStageBatch } from '~/lib/routing/compact'
import { loadRoutingFeed } from '~/server/routing.server'

/**
 * 路由轨迹 SSE 广播：全进程只有一个 300ms 定时器和一份在播帧。
 *
 * 为什么不每个连接各跑一个定时器（旧实现踩的坑）：
 * - 每连接一个 `setInterval` + 一次 `JSON.stringify`：连接数线性涨时，
 *   定时器回调数和序列化次数跟着线性涨，CPU 随人数飙；
 * - 广播：定时器只跑一份，所有连接共用同一份已序列化的字节流，
 *   `loadRoutingFeed` 也只调一次（它内部还有 single-flight 兜底，
 *   但广播后根本不需要靠它去合并）。
 *
 * 生命周期：第一个客户端连上时懒启动定时器，最后一个断开时停掉并清状态；
 * 新客户端连上先补推最近一帧（若有），不用等下一拍。
 *
 * 不阻塞型：本模块跑在 Bun 的事件循环上，广播是 `controller.enqueue` +
 * 一次 `TextEncoder.encode`，没有同步阻塞的 worker 线程占位
 * （对比 PHP-FPM / sync worker：一长连接死占一个 worker）。
 */

/** SSE 攒批间隔：窗口内的上游增量合并成一帧再广播，不逐条推。 */
export const SSE_BATCH_MS = 300

/** 一份在播帧的字节：所有连接共用同一份 Uint8Array，不重复序列化。 */
interface SseClient {
  controller: ReadableStreamDefaultController<Uint8Array>
  cleanup: () => void
}

/** 在线连接池：连接建立时加入，断开（abort 或流 cancel）时立刻摘掉。 */
const clients = new Set<SseClient>()
let timer: ReturnType<typeof setInterval> | null = null
let polling = false
/** 单进程单游标：所有连接共用同一条上游增量读取线，不再每连接各记一份 afterSeq。 */
let afterSeq = 0
let lastSourceKey = ''
let lastFrame: Uint8Array | null = null
const seenRowIds = new Set<number>()
const encoder = new TextEncoder()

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
  }, SSE_BATCH_MS)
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

  // 一次序列化、全员共用同一份字节：连接数涨不涨，序列化次数恒定。
  const frame = encoder.encode(`data: ${JSON.stringify(batch)}\n\n`)
  lastFrame = frame
  for (const client of [...clients]) {
    try {
      client.controller.enqueue(frame)
    } catch {
      client.cleanup()
    }
  }
}

/**
 * 把一个连接挂进广播池并返回它的响应流。
 *
 * 断开处理（防泄漏）：`request.signal` 的 abort 与流的 `cancel` 任一触发，
 * 都立刻从连接池摘掉自己；池空了就停掉全局定时器。正在途的那次
 * `broadcastTick` 回来时见池已空就不再写。
 */
export function routingSseStream(request: Request): ReadableStream<Uint8Array> {
  let client: SseClient | null = null

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const entry: SseClient = {
        controller,
        cleanup: () => {
          if (client !== entry) return
          client = null
          clients.delete(entry)
          request.signal.removeEventListener('abort', entry.cleanup)
          try {
            controller.close()
          } catch {
            // 流已经关了就不用管。
          }
          stopBroadcasterIfIdle()
        },
      }
      client = entry
      clients.add(entry)
      request.signal.addEventListener('abort', entry.cleanup, { once: true })

      if (lastFrame) {
        try {
          controller.enqueue(lastFrame)
        } catch {
          entry.cleanup()
          return
        }
      }
      startBroadcaster()
    },
    cancel() {
      client?.cleanup()
    },
  })

  return stream
}

/** 在线连接数（验收/调试用）：广播池里现在的连接数。 */
export function routingSseClientCount(): number {
  return clients.size
}
