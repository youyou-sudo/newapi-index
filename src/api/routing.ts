import { Elysia } from 'elysia'
import { websocket } from 'elysia/websocket'
import { routingWsClientCount, routingWsClose, routingWsOpen } from '~/server/routing-ws.server'

/**
 * 路由轨迹接口：一条同源 ws 长连接，推送舞台增量（广播攒批）。
 *
 * 浏览器只打开一条同源 `/feed/routing/stream` ws 长连接：服务端全局只有一个
 * 300ms 定时器读上游增量、序列化一次，然后把同一份字符串广播给所有在线
 * 连接（见 `~/server/routing-ws.server`）。连接数再多，定时器与序列化
 * 次数也恒定一份，不线性涨。
 *
 * 为什么是 ws 而不是 SSE：这条链路本来就只往一个方向推，握手之后每帧都是
 * 独立消息，不必让浏览器按 `data: ...\n\n` 逐行切包；连接断了也不需要重放
 * 半截帧（一帧一条消息，要么整条到、要么不到）。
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
export const routingApi = new Elysia({ name: 'routing-api' })
  // Elysia 2.0 把 ws 能力剥成了独立模块：不先注册 `websocket()`，`.ws()` 直接抛错。
  .use(websocket())
  .ws('/feed/routing/stream', {
    open(ws) {
      routingWsOpen(ws)
    },
    close(ws) {
      routingWsClose(ws)
    },
    message(ws) {
      // 这条链路纯服务端 → 客户端，客户端上行没有任何语义。直接按“违反策略”关掉
      // （1008）而不是静默忽略：静默忽略会让一个写错方向/带心跳的实现永远看不出问题，
      // 关连接能让它在客户端重连日志里立刻暴露。框架自己的 `/_furin/events` 也是这个口径。
      ws.close(1008, 'server-to-client only')
    },
    // 每拍都有一帧，连接本来就不“空闲”；显式 0 是兜底（关掉 idleTimeout 与自动 ping）：
    // 上游偶尔卡住一拍时不该被 Bun 默认的 120s 判定成死连接。
    idleTimeout: 0,
    // 客户端不该上行：给一个很小的上限，任何“握手后想发点东西”的实现都在协议层被挡掉。
    maxPayloadLength: 1024,
  })

/** 在线连接数（调试用）：广播池里现在的连接数。 */
export { routingWsClientCount }
