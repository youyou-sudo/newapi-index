import { Elysia } from 'elysia'
import { toStageBatchPayload, type RoutingStageBatch } from '~/lib/routing/compact'
import { loadRoutingFeed } from '~/server/routing.server'

/**
 * 路由轨迹接口：SSE 长连接推送舞台增量（攒批）。
 *
 * 浏览器只打开一条同源 `/feed/routing/stream` 长连接：服务端每 300ms 轮询
 * 一次上游增量，把窗口里攒到的变化合并成一帧推过去。轨迹不再由客户端
 * 1.2 秒一轮地拉 `/feed/routing?after=`。
 *
 * 上游读取全部在服务端完成：网关 web 用 HttpOnly cookie 认人、/api 不带
 * CORS，浏览器直接请求会被 opaque origin 与 cookie 双双挡住。
 *
 * 路径刻意不放在 `/api` 前缀下：客户端 bundle 里不允许再出现那串旧框架的
 * API 前缀，验收脚本会扫描产物。
 *
 * `loadRoutingFeed` 永不 reject：上游不可达/未配置/被拒都收敛成 `source.state`
 * 与 `source.warning`，帧里照样带出，页面照常渲染提示文案。
 */
export const routingApi = new Elysia({ name: 'routing-api' }).get(
  '/feed/routing/stream',
  ({ request }) => routingStreamResponse(request),
)

/** SSE 攒批间隔：窗口内的上游增量合并成一帧再推，不逐条推。 */
const SSE_BATCH_MS = 300

/**
 * 舞台 SSE 长连接：每 300ms 攒一帧推给前端（`useRoutingStream` 的 EventSource）。
 *
 * - 响应头固定：`text/event-stream`（EventSource 才认）、`no-cache`、
 *   `keep-alive` 与 `X-Accel-Buffering: no`（告诉 Nginx/反代别攒这条流）。
 * - 服务端攒批：每 300ms 读一次上游增量；窗口里没有新轨迹、也没有状态
 *   变化时不发送（后端不发心跳空帧，长驻连接安静着）。攒到的变化按
 *   `toStageBatchPayload` 的舞台包线格式推出：紧凑行单独走
 *   `rows: [[timestamp, method, path, status], ...]`，舞台完整增量走
 *   `feed`（整条 route 的增量），状态走 `source`。
 * - 同一条 route 可能被上游重复发（新增一次尝试就重发整条）：前端按
 *   route id 合并覆盖即可；紧凑行按 route id 去重，每条请求只推一行。
 * - 断开/切后台的省流量主要在前端：`visibilitychange` 时前端 close()，
 *   服务端监听 `request.signal` 的 abort 与流的 cancel，两者任一触发都
 *   立刻清掉定时器并摘掉 abort 监听；`closed` 标记让已经在途的那次
 *   轮询回来时不再往关掉的流里写。
 * - 上游 `seq` 回落（重启）时后端不猜：帧里带着更小的 seq，前端合并时
 *   清表并从 0 重新读整段（见 routing.tsx 的 merge）。
 */
function routingStreamResponse(request: Request): Response {
  const encoder = new TextEncoder()
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let closed = false
  let polling = false
  let afterSeq = 0
  /** 上一帧推过的网关状态：没变化就不重推，避免每 300ms 把 source 再发一遍。 */
  let lastSourceKey = ''
  const seenRowIds = new Set<number>()

  const cleanup = () => {
    if (closed) return
    closed = true
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    request.signal.removeEventListener('abort', cleanup)
    try {
      controllerRef?.close()
    } catch {
      // 流已经关了就不用管。
    }
    controllerRef = null
  }

  const rememberRow = (id: number) => {
    seenRowIds.add(id)
    // 安全阀：映射只增不减时给它一个上限，最旧的先丢（与服务端 provider token 表同口径）。
    while (seenRowIds.size > 2_000) {
      const oldest = seenRowIds.values().next().value
      if (oldest === undefined) break
      seenRowIds.delete(oldest)
    }
  }

  const tick = async () => {
    // 上一次轮询还没回来就跳过这一拍：晚一拍只是合并进下一帧，不丢增量。
    if (closed || polling) return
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
      // loadRoutingFeed 永不 reject；真抛了就这一拍不推，下一拍接着来。
    } finally {
      polling = false
    }
    if (closed || !batch || !controllerRef) return
    try {
      controllerRef.enqueue(encoder.encode(`data: ${JSON.stringify(batch)}

`))
    } catch {
      cleanup()
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      request.signal.addEventListener('abort', cleanup, { once: true })
      timer = setInterval(() => {
        void tick()
      }, SSE_BATCH_MS)
    },
    cancel() {
      cleanup()
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  })
}
