import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  IFRAME_ALLOWED_ORIGIN_ENV,
  IFRAME_REDIRECT_ENV,
  frameAncestorsCsp,
  isTopLevelDocumentRequest,
  resolveIframePolicy,
} from '../embed-policy'

/** 三项互相影响：NODE_ENV 决定读不读，另外两项是策略输入，每个用例后都要还回去。 */
const ENV_KEYS = [IFRAME_REDIRECT_ENV, IFRAME_ALLOWED_ORIGIN_ENV, 'NODE_ENV'] as const

let original: Record<string, string | undefined> = {}

function documentRequest(method: string, headers: Record<string, string>) {
  return { method, headers: new Headers(headers) }
}

beforeEach(() => {
  original = {}
  for (const key of ENV_KEYS) original[key] = process.env[key]
  delete process.env[IFRAME_REDIRECT_ENV]
  delete process.env[IFRAME_ALLOWED_ORIGIN_ENV]
  process.env.NODE_ENV = 'production'
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
})

describe('resolveIframePolicy — NODE_ENV gating', () => {
  // 本地没有 new-api 父页面：规则若在 dev 生效，开发者一打开就被跳走 / 被 CSP 挡掉。
  it('ignores both env vars outside production', () => {
    process.env.NODE_ENV = 'development'
    process.env[IFRAME_REDIRECT_ENV] = 'https://newapi.example.com/dashboard'
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'https://newapi.example.com'
    expect(resolveIframePolicy()).toEqual({ redirectUrl: '', allowedOrigin: '' })
  })

  it('treats an unset NODE_ENV as development too', () => {
    delete process.env.NODE_ENV
    process.env[IFRAME_REDIRECT_ENV] = 'https://newapi.example.com/dashboard'
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'https://newapi.example.com'
    expect(resolveIframePolicy()).toEqual({ redirectUrl: '', allowedOrigin: '' })
  })

  it('applies both rules once NODE_ENV is production', () => {
    process.env[IFRAME_REDIRECT_ENV] = 'https://newapi.example.com/dashboard'
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'newapi.example.com'
    expect(resolveIframePolicy()).toEqual({
      redirectUrl: 'https://newapi.example.com/dashboard',
      allowedOrigin: 'https://newapi.example.com',
    })
  })

  it('returns two empty strings when nothing is configured', () => {
    expect(resolveIframePolicy()).toEqual({ redirectUrl: '', allowedOrigin: '' })
  })
})

describe('resolveIframePolicy — redirect URL', () => {
  it('returns an empty string when unset, so a bare deployment stays put', () => {
    expect(resolveIframePolicy().redirectUrl).toBe('')
  })

  it('treats blank values as unset', () => {
    process.env[IFRAME_REDIRECT_ENV] = '   '
    expect(resolveIframePolicy().redirectUrl).toBe('')
  })

  it('keeps a valid absolute URL byte for byte, including path and query', () => {
    process.env[IFRAME_REDIRECT_ENV] = 'https://newapi.example.com/dashboard?tab=balance'
    expect(resolveIframePolicy().redirectUrl).toBe('https://newapi.example.com/dashboard?tab=balance')
  })

  it('trims surrounding whitespace', () => {
    process.env[IFRAME_REDIRECT_ENV] = '  https://newapi.example.com/dashboard  '
    expect(resolveIframePolicy().redirectUrl).toBe('https://newapi.example.com/dashboard')
  })

  // 伪协议会把「服务端 302」变成「在面板域名下执行脚本」，必须整条丢掉。
  it('rejects the javascript: pseudo protocol', () => {
    process.env[IFRAME_REDIRECT_ENV] = 'javascript:alert(1)'
    expect(resolveIframePolicy().redirectUrl).toBe('')
  })

  it('rejects the data: pseudo protocol', () => {
    process.env[IFRAME_REDIRECT_ENV] = 'data:text/html,<script>alert(1)</script>'
    expect(resolveIframePolicy().redirectUrl).toBe('')
  })

  it('rejects values that are not absolute URLs', () => {
    process.env[IFRAME_REDIRECT_ENV] = 'not a url'
    expect(resolveIframePolicy().redirectUrl).toBe('')
    process.env[IFRAME_REDIRECT_ENV] = '/dashboard'
    expect(resolveIframePolicy().redirectUrl).toBe('')
  })
})

describe('resolveIframePolicy — allowed origin', () => {
  it('adds https to a bare host', () => {
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'newapi.example.com'
    expect(resolveIframePolicy().allowedOrigin).toBe('https://newapi.example.com')
  })

  it('keeps an explicit port on a bare host', () => {
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'newapi.example.com:8443'
    expect(resolveIframePolicy().allowedOrigin).toBe('https://newapi.example.com:8443')
  })

  // CSP 只比 origin：路径和结尾斜杠必须被吃掉，否则父域永远匹配不上、面板全白。
  it('collapses a full URL with path and trailing slash to its origin', () => {
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'https://newapi.example.com:8443/balance/'
    expect(resolveIframePolicy().allowedOrigin).toBe('https://newapi.example.com:8443')
  })

  it('keeps an explicit http origin for TLS-terminating sidecars', () => {
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'http://newapi.internal:8080/'
    expect(resolveIframePolicy().allowedOrigin).toBe('http://newapi.internal:8080')
  })

  // 非 http(s) 协议写进 frame-ancestors 只会得到一个浏览器不认的指令，等于没限制。
  it('rejects non-http(s) schemes', () => {
    for (const value of ['ftp://newapi.example.com', 'javascript:alert(1)', 'data:text/html,x']) {
      process.env[IFRAME_ALLOWED_ORIGIN_ENV] = value
      expect(resolveIframePolicy().allowedOrigin).toBe('')
    }
  })

  it('rejects a scheme-shaped value such as mailto: instead of guessing a host', () => {
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = 'mailto:ops@example.com'
    expect(resolveIframePolicy().allowedOrigin).toBe('')
  })

  it('treats empty and blank values as no restriction', () => {
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = ''
    expect(resolveIframePolicy().allowedOrigin).toBe('')
    process.env[IFRAME_ALLOWED_ORIGIN_ENV] = '   '
    expect(resolveIframePolicy().allowedOrigin).toBe('')
  })
})

describe('resolveIframePolicy — runtime reads', () => {
  // 同一份镜像部署多份、各自配不同父域：环境变量必须在每次调用时重新读。
  it('re-reads the environment on every call (no import-time freezing)', () => {
    process.env[IFRAME_REDIRECT_ENV] = 'https://one.example.com/dashboard'
    expect(resolveIframePolicy().redirectUrl).toBe('https://one.example.com/dashboard')
    process.env[IFRAME_REDIRECT_ENV] = 'https://two.example.com/dashboard'
    expect(resolveIframePolicy().redirectUrl).toBe('https://two.example.com/dashboard')
  })
})

describe('isTopLevelDocumentRequest', () => {
  // 只有「人在地址栏打开」这一种请求带 document + text/html：该跳转的就是它。
  it('accepts a top-level GET navigation that asks for HTML', () => {
    expect(
      isTopLevelDocumentRequest(
        documentRequest('GET', {
          'sec-fetch-dest': 'document',
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        }),
      ),
    ).toBe(true)
  })

  it('tolerates mixed-case method and header values', () => {
    expect(
      isTopLevelDocumentRequest(
        documentRequest('get', { 'sec-fetch-dest': ' Document ', accept: 'TEXT/HTML' }),
      ),
    ).toBe(true)
  })

  // 被嵌进来时文档请求的目的地是 iframe——这正是我们要放行（并加 CSP）的那种。
  it('rejects iframe document loads', () => {
    expect(
      isTopLevelDocumentRequest(
        documentRequest('GET', { 'sec-fetch-dest': 'iframe', accept: 'text/html' }),
      ),
    ).toBe(false)
  })

  // curl / 老浏览器 / 探活不带这些头：认不出来就不能动，否则健康检查会被跳转到外域。
  it('rejects requests without sec-fetch-dest', () => {
    expect(
      isTopLevelDocumentRequest(documentRequest('GET', { accept: 'text/html' })),
    ).toBe(false)
  })

  it('rejects non-GET methods even when the headers look like a document', () => {
    expect(
      isTopLevelDocumentRequest(
        documentRequest('POST', { 'sec-fetch-dest': 'document', accept: 'text/html' }),
      ),
    ).toBe(false)
  })

  // SPA 数据 / 接口请求要的是 JSON：跳走它们只会让页面拿到一段 HTML 登录页。
  it('rejects non-HTML documents such as JSON data requests', () => {
    expect(
      isTopLevelDocumentRequest(
        documentRequest('GET', { 'sec-fetch-dest': 'document', accept: 'application/json' }),
      ),
    ).toBe(false)
  })

  it('rejects requests with no headers at all', () => {
    expect(isTopLevelDocumentRequest(documentRequest('GET', {}))).toBe(false)
  })
})

describe('frameAncestorsCsp', () => {
  // '' 表示「不限制」：服务端据此不下发这条指令，而不是发一条空的非法指令。
  it('returns an empty string when no origin is configured', () => {
    expect(frameAncestorsCsp('')).toBe('')
  })

  // 指令必须逐字精确：多一个路径、少一个 https 都会被浏览器当成不匹配。
  it('emits the exact directive for an already normalized origin', () => {
    expect(frameAncestorsCsp('https://newapi.example.com')).toBe(
      'frame-ancestors https://newapi.example.com',
    )
  })
})
