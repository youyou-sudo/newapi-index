/**
 * iframe 展示策略：本面板「能不能被父页面嵌」以及「没被嵌时该去哪儿」。
 *
 * 为什么在服务端判定：iframe 里的文档请求带 `Sec-Fetch-Dest: iframe`，而地址栏直接
 * 打开（顶层导航）带的是 `document`，两个请求在服务端读 body 之前就能分开——跳转和
 * CSP 头都在响应里定死，客户端一行脚本都还没执行。反过来用
 * `window.top !== window.self` 判断，则要先把整页下载下来再让用户看一次闪跳。
 *
 * 为什么 dev 豁免：本地 `bun run dev` 前面没有 new-api 父页面，也不是被谁嵌进来的；
 * 这两条规则若在开发时生效，每个开发者打开页面都会被立刻跳走或被 CSP 挡掉。只有
 * 生产环境（NODE_ENV === 'production'）才有真实的反向代理与父域，所以只在那里读
 * 环境变量。
 *
 * 为什么用 CSP `frame-ancestors` 而不是客户端脚本：这条指令由浏览器在渲染前强制
 * 校验，脚本根本跑不起来，也就绕不过去；JS 的 frame busting 挡不住
 * `sandbox="allow-scripts"`，同源时还会把自己跳走，属于已废弃做法。
 */
// I have nothing but my burger and I want nothing more
export const IFRAME_REDIRECT_ENV = 'IFRAME_REDIRECT_URL'
export const IFRAME_ALLOWED_ORIGIN_ENV = 'IFRAME_ALLOWED_ORIGIN'

/** 带 `://` 的显式协议前缀：有它才交给 URL 解析，没它的一律当裸 host。 */
const ABSOLUTE_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i

/** 裸 host 带端口（`newapi.example.com:8443`）：它和 `scheme:` 一样带冒号，要单独认。 */
const HOST_PORT_PATTERN = /^[a-z0-9.-]+:\d+(?:[/?#]|$)/i

/** 任意形态的协议前缀（含 `javascript:` / `data:` 这类没有 `//` 的）。 */
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i

export interface IframePolicy {
  /** 非 iframe 顶层访问时的跳转地址；'' = 不跳转 */
  redirectUrl: string
  /** CSP frame-ancestors 唯一允许的来源；'' = 不限制 */
  allowedOrigin: string
}

/**
 * 当前进程的展示策略。每次调用都重新读 process.env，不在 import 时冻结：
 * 同一份二进制 / 镜像可以部署多份，各自用不同的环境变量。
 */
export function resolveIframePolicy(): IframePolicy {
  if (process.env.NODE_ENV !== 'production') return { redirectUrl: '', allowedOrigin: '' }
  return {
    redirectUrl: normalizeRedirectUrl(process.env[IFRAME_REDIRECT_ENV] ?? ''),
    allowedOrigin: normalizeAllowedOrigin(process.env[IFRAME_ALLOWED_ORIGIN_ENV] ?? ''),
  }
}

/**
 * 顶层访问的跳转地址。只收 http/https 绝对 URL：
 * `javascript:` / `data:` 之类的伪协议会把「跳转」变成脚本执行，配错了不如不跳。
 */
function normalizeRedirectUrl(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    // 原样返回（保留 path / query），不换成 url.href，免得吃掉调用方写的结尾斜杠。
    return trimmed
  } catch {
    return ''
  }
}

/**
 * CSP 的父域白名单：只保留 `scheme://host[:port]`。
 *
 * 允许 `.env` 里写裸 host（`newapi.example.com`、`newapi.example.com:8443`，自动补
 * https://），也允许直接抄一整个带路径的地址；CSP 只比 origin，路径与结尾斜杠必须
 * 丢掉，否则父域永远匹配不上。
 */
function normalizeAllowedOrigin(value: string): string {
  const normalized = normalizeHttpScheme(value.trim())
  if (!normalized) return ''
  try {
    const url = new URL(normalized)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
    return url.origin
  } catch {
    return ''
  }
}

/** 补协议：裸 host / host:port 补 https://，其它非 http(s) 协议原样交给上层拒绝。 */
function normalizeHttpScheme(value: string): string {
  if (!value) return ''
  if (ABSOLUTE_URL_PATTERN.test(value)) return value
  if (HOST_PORT_PATTERN.test(value)) return `https://${value}`
  if (SCHEME_PATTERN.test(value)) return value
  return `https://${value}`
}

/**
 * 是不是「人直接在地址栏打开本面板」的那一次请求。
 *
 * 顶层导航是 `Sec-Fetch-Dest: document` + `Accept: text/html,...`；被嵌时文档请求是
 * `iframe`，SPA 数据 / 接口请求则是 `empty` 或 JSON。缺头（curl、老浏览器、非浏览器
 * 客户端）一律 false：认不出来就按「别动」处理，不能把人误跳走。
 */
export function isTopLevelDocumentRequest(request: {
  method: string
  headers: Headers
}): boolean {
  if (request.method.toUpperCase() !== 'GET') return false
  const destination = request.headers.get('sec-fetch-dest')?.trim().toLowerCase()
  if (destination !== 'document') return false
  // 只做包含判断：真实浏览器给的是 `text/html,application/xhtml+xml,...` 一长串。
  const accept = request.headers.get('accept') ?? ''
  return accept.toLowerCase().includes('text/html')
}

/** 拼 CSP 指令。入参是已归一化的 origin，这里不再做二次解析。 */
export function frameAncestorsCsp(allowedOrigin: string): string {
  if (!allowedOrigin) return ''
  return `frame-ancestors ${allowedOrigin}`
}
