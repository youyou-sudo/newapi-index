import { Elysia } from 'elysia'
import { routingSseClientCount, routingSseStream } from '~/server/routing-sse.server'

/**
 * 路由轨迹接口：SSE 长连接推送舞台增量（广播攒批）。
 *
 * 浏览器只打开一条同源 `/feed/routing/stream` 长连接：服务端全局只有一个
 * 300ms 定时器读上游增量、序列化一次，然后把同一份字节广播给所有在线
 * 连接（见 `~/server/routing-sse.server`）。连接数再多，定时器与序列化
 * 次数也恒定一份，不线性涨。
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
  ({ request }) =>
    new Response(routingSseStream(request), {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    }),
)

/** 在线连接数（调试用）：广播池里现在的连接数。 */
export { routingSseClientCount }
