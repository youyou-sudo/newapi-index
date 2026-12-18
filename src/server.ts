import { furin } from '@teyik0/furin'
import { Elysia } from 'elysia'
import { initLogger } from 'evlog'
import { dashboardApi } from './api/dashboard'
import { routingApi } from './api/routing'
import { tempImageApi } from './api/temp-image'
import { frameAncestorsCsp, isTopLevelDocumentRequest, resolveIframePolicy } from './lib/embed-policy'
import { startTempImageSweeper } from './server/temp-image.server'

/**
 * 服务端入口：一个 Elysia 应用同时承载路由轨迹 API 与 furin 页面。
 *
 * 为什么 CORS 放在 onRequest 而不是某个插件里：页面会被 new-api 的 sandbox
 * iframe 嵌（`sandbox` 不带 allow-same-origin，文档是 opaque origin，Origin: null）。
 * 浏览器把文档、`/_client/*` 静态资源都当跨源请求，所以每个响应（包括 ISR 缓存
 * 命中的页面）都要带 Access-Control-Allow-Origin；预检必须在进入路由/loader 之前
 * 直接答掉。onRequest 是唯一对 furin 内部路由和静态资源都生效的钩子。
 *
 * 压缩与 CSS 内联不在这里做：furin 页面响应走自己的流式链路，onAfterHandle /
 * mapResponse 改不到；压缩交给反向代理（仓库文档已按此口径描述）。
 */

// Furin 0.9 起 evlog 由应用自己初始化（框架不再代劳）。请求 wide event、loader
// 上下文里的 log 与浏览器日志 ingest 共用这一份配置；始终开启 PII/密钥脱敏，
// 避免上游 Authorization 之类的字段进入日志。
initLogger({
  env: { service: 'balance-panel' },
  redact: true,
})

const DEFAULT_PORT = 3000
/** 健康检查最多等 4 秒（Docker --timeout=5s 留 1s 余量）：探活不能超过编排预算。 */
const HEALTHCHECK_TIMEOUT_MS = 4_000

/** CORS：iframe（opaque origin）只能用通配源，没有登录态、也不带凭据。 */
const CORS_ALLOW_METHODS = 'GET,HEAD,POST,OPTIONS'
const CORS_DEFAULT_ALLOW_HEADERS = 'accept,content-type'
const CORS_MAX_AGE = '600'
/** 跨源响应默认只暴露安全列表头：要让 iframe 读到构建 ID，必须显式 expose。 */
const CORS_EXPOSE_HEADERS = 'x-furin-build-id'

/**
 * SPA 数据响应必须让浏览器“每次都问服务端”。
 *
 * furin 给这类响应打的是 ISR 缓存头（见框架的 `isrCacheHeaders`）：alpha.17 起是
 * `cache-control: public, max-age=0, must-revalidate, s-maxage=60` +
 * `cdn-cache-control: public, max-age=60, stale-while-revalidate=60`（更早版本把
 * SWR 直接写在 cache-control 里）。`stale-while-revalidate` 会让缓存（老版本里还包括
 * 浏览器 fetch）把**上一次**的响应体直接交出去——网络请求照样发出去，但页面拿到的
 * 是旧 body，于是一分钟一轮的刷新每次都拿到上一轮的快照，数据年龄一路涨到一两分钟，
 * 看起来就像“根本没有在刷新”（时间线上还夹着一条后台重新验证请求，很容易误判成没事）。
 *
 * 这个响应只服务于“我要最新数据”的原地刷新：页面只有一条路由、首屏走的是文档，
 * 缓存 SPA 数据没有任何收益，所以直接 no-store。文档本身的 ISR 缓存头不受影响。
 */
const NAVIGATION_DATA_CACHE_CONTROL = 'private, no-store'

/**
 * SPA 数据 payload 的 content-type（见 furin 的 `cachedRouteDataResponse`）。
 *
 * 不能靠 URL 里的 `?_furin=data` 判断：furin 在挂载时用 `app.wrap()` 把请求包了
 * 一层，标记在进入我们的代码之前就被剥掉了（`createRequestScope` 的
 * `stripNavigationDataRequest`），所以按响应类型认更稳。
 */
const NAVIGATION_DATA_CONTENT_TYPES = ['application/x-ndjson', 'application/x-furin-route']

function isNavigationDataResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type') ?? ''
  return NAVIGATION_DATA_CONTENT_TYPES.some((type) => contentType.includes(type))
}

/** 把 SPA 数据响应的缓存头换成 no-store，其余（状态码、body 流）原样保留。 */
function withNavigationDataCacheControl(response: Response): Response {
  const headers = new Headers(response.headers)
  const alreadyNoStore = headers.get('cache-control') === NAVIGATION_DATA_CACHE_CONTROL
  if (alreadyNoStore && !headers.has('cdn-cache-control') && !headers.has('cache-tag')) return response
  headers.set('cache-control', NAVIGATION_DATA_CACHE_CONTROL)
  // cache-tag / cdn-cache-control 只对共享缓存有意义，no-store 下留着只会误导排查
  // （alpha.17 起 SWR 就挂在 cdn-cache-control 上，不清掉 CDN 仍会缓存这份数据）。
  headers.delete('cache-tag')
  headers.delete('cdn-cache-control')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * 给文档响应加 `frame-ancestors`：只允许一个父域用 iframe 嵌。
 *
 * 写法与上面那支一致（`new Headers` + `new Response(body)` 原样搬运状态码与 body），
 * 所以 ISR 的 cache-control / ETag 不会被覆盖；SPA 数据不是 text/html，根本走不到这里。
 */
function withFrameAncestors(response: Response, allowedOrigin: string): Response {
  const headers = new Headers(response.headers)
  headers.set('content-security-policy', frameAncestorsCsp(allowedOrigin))
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function resolvePort(): number {
  const raw = process.env.PORT?.trim()
  if (!raw) return DEFAULT_PORT
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 && value < 65_536 ? value : DEFAULT_PORT
}

const port = resolvePort()

/**
 * `--healthcheck`：给容器编排用的就绪探针。
 *
 * 编译产物是单个 `server` / `server.exe`（`furin build --compile embed`），镜像里
 * 没有 curl/wget；这个模式在构造 Elysia 应用、绑定端口之前直接请求本进程的
 * `/_furin/health/ready`，成功退 0、失败退 1（看门狗据此重启容器）。
 * 这个端点由 furin 的生产服务器提供，开发期 `bun src/server.ts` 下不注册，
 * 所以也只在成品镜像的 HEALTHCHECK 里使用。
 */
async function checkReadiness(): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HEALTHCHECK_TIMEOUT_MS)
  try {
    const response = await fetch(`http://127.0.0.1:${port}/_furin/health/ready`, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    if (!response.ok) {
      console.error(`[balance] healthcheck failed: HTTP ${response.status}`)
      return false
    }
    return true
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.error(`[balance] healthcheck failed: ${reason}`)
    return false
  } finally {
    clearTimeout(timer)
  }
}

if (process.argv.includes('--healthcheck')) {
  const ready = await checkReadiness()
  process.exit(ready ? 0 : 1)
}

const app = new Elysia()
  .onRequest(({ request, set }) => {
    if (request.method === 'OPTIONS') {
      // 预检：不回落到 SSR / loader，直接 204。
      const requested = request.headers.get('access-control-request-headers')?.trim()
      return new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': CORS_ALLOW_METHODS,
          'access-control-allow-headers':
            requested && requested.length <= 512 ? requested : CORS_DEFAULT_ALLOW_HEADERS,
          'access-control-max-age': CORS_MAX_AGE,
        },
      })
    }
    if (request.headers.get('origin')) {
      // 普通响应（文档、ISR 缓存页、静态资源、API、流式响应）都补读取权限。
      set.headers['access-control-allow-origin'] = '*'
      set.headers['access-control-expose-headers'] = CORS_EXPOSE_HEADERS
    }
  })
  .use(routingApi)
  .use(dashboardApi)
  .use(tempImageApi)
  .use(
    await furin({
      pagesDir: './src/pages',
      style: 'nextjs',
      // Furin 0.9 的 evlog 集成：服务端请求 wide event（配置见下方 logger）
      // 与浏览器事件 ingest（生产构建由 furin.config.ts 的 clientLogging 打包）。
      clientLogging: true,
      logger: {
        exclude: ['/_furin/health/**'],
        redact: true,
      },
    }),
  )

/**
 * 给 SPA 数据响应盖上 no-store。
 *
 * 为什么必须用 `app.wrap()` 而不是生命周期钩子：furin 的页面路由在它自己的实例上，
 * 父实例的 `onAfterHandle` / `mapResponse` 不会跑在它们身上（仓库里压缩与 CSS 内联
 * 早就踩过这个坑）；`onRequest` 的 `set.headers` 又会被处理器返回的 `Response` 覆盖
 * （Elysia 的 `responseToSetHeaders` 用 `Object.assign` 把响应头并到 `set.headers`
 * 上，响应头赢）。`wrap` 是在 fetch 最外层套一层，才能既看到最终响应、又改得动它的头。
 *
 * 注意 furin 自己也在 `use()` 时注册了 `wrap`（剥掉 `?_furin=data` 标记），Elysia 按
 * “先注册的在外层”组合，所以这里拿到的是已剥标记的请求——判断只看响应类型。
 */
app.wrap((fetch) => async (request, ...rest) => {
  // 展示策略也只能挂在这一层，理由同上：furin 的页面响应走自己的链路，父实例的生命周期
  // 钩子改不到它。每个请求只读一次环境变量，跳转与 CSP 用同一份快照，免得两次读取之间
  // 环境变化导致“该跳走的请求反而拿到了 CSP”。
  const policy = resolveIframePolicy()
  // 不是 iframe 里的展示（顶层文档导航）就 302 到指定域名。必须发生在 fetch 之前：
  // 跳走之后没人会看的那次 ISR 再生成会把整页 loader 和上游请求白跑一遍。
  // 判定用 Sec-Fetch-Dest 而不是客户端脚本：脚本要等 HTML 落地才开始跑，那时整页已经
  // 渲染完、跳转也拦不住闪一下；Fetch Metadata 在请求头上就能分开“顶层文档导航 / iframe
  // 内导航 / SPA 数据 / WebSocket 握手”，所以 ?_furin=data 与 /_furin/events 的 ws 升级
  // 不会被误跳。dev 下两条规则都不生效：本地直接开 localhost 调试不能被跳去生产域名。
  if (policy.redirectUrl && isTopLevelDocumentRequest(request)) {
    return new Response(null, {
      status: 302,
      headers: { location: policy.redirectUrl, 'cache-control': 'no-store' },
    })
  }
  const response = await fetch(request, ...rest)
  // WebSocket 升级成功时 Elysia 的 ws 路由把连接交给 server.upgrade 之后不返回 Response
  // （dev 下 /_furin/events 就是 ws 路由），这里必须原样放行 undefined；否则读
  // response.headers 会抛 TypeError，Bun 在已升级的连接上没机会回 500，直接带崩进程。
  if (!(response instanceof Response)) return response
  const withCacheControl = isNavigationDataResponse(response)
    ? withNavigationDataCacheControl(response)
    : response
  // 只给文档加 CSP（navigation data 是 ndjson，不是 html，不会被误加）；两条分支互相
  // 独立，同时命中时先改缓存头、再在它的结果上加 CSP，谁也不覆盖谁。
  const contentType = withCacheControl.headers.get('content-type') ?? ''
  return policy.allowedOrigin && contentType.includes('text/html')
    ? withFrameAncestors(withCacheControl, policy.allowedOrigin)
    : withCacheControl
})

/**
 * 临时图床的过期清理：每 3 小时一轮（启动时先跑一轮）。
 *
 * 放在模块顶层而不是 `import.meta.main` 里：`--compile embed` 产物的入口模块
 * 不保证 `import.meta.main` 为 true，清理任务必须跟着服务一起起来；
 * `startTempImageSweeper()` 自己用 `globalThis` 上的 symbol 做了幂等保护。
 */
startTempImageSweeper()

if (import.meta.main) {
  app.listen(port)
  console.log(`[balance] listening on http://127.0.0.1:${port}`)
}

export type App = typeof app
export default app
