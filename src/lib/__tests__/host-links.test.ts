import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveNewApiDashboardHref, resolveSitePublicBase } from '../host-links'

const ENV_KEY = 'VITE_NEWAPI_DASHBOARD_URL'

describe('resolveNewApiDashboardHref', () => {
  let original: string | undefined

  beforeEach(() => {
    original = process.env[ENV_KEY]
  })

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = original
  })

  it('falls back to the shared-origin /dashboard path when unset', () => {
    delete process.env[ENV_KEY]
    expect(resolveNewApiDashboardHref()).toBe('/dashboard')
  })

  it('uses the configured absolute console URL', () => {
    process.env[ENV_KEY] = 'https://console.example.com/dashboard'
    expect(resolveNewApiDashboardHref()).toBe('https://console.example.com/dashboard')
  })

  it('trims surrounding whitespace', () => {
    process.env[ENV_KEY] = '  https://console.example.com/dashboard  '
    expect(resolveNewApiDashboardHref()).toBe('https://console.example.com/dashboard')
  })

  it('treats blank values as unset', () => {
    process.env[ENV_KEY] = '   '
    expect(resolveNewApiDashboardHref()).toBe('/dashboard')
  })

  it('re-reads the environment on every call (no import-time freezing)', () => {
    process.env[ENV_KEY] = 'https://one.example.com/dashboard'
    expect(resolveNewApiDashboardHref()).toBe('https://one.example.com/dashboard')
    process.env[ENV_KEY] = 'https://two.example.com/dashboard'
    expect(resolveNewApiDashboardHref()).toBe('https://two.example.com/dashboard')
  })
})

describe('resolveSitePublicBase', () => {
  let original: string | undefined

  beforeEach(() => {
    original = process.env.SITE_PUBLIC_BASE
  })

  afterEach(() => {
    if (original === undefined) delete process.env.SITE_PUBLIC_BASE
    else process.env.SITE_PUBLIC_BASE = original
  })

  // 文档里的 curl 示例地址必须由部署方决定：留空就退回占位符，绝不写死域名。
  it('returns an empty string when unset so the docs fall back to a placeholder', () => {
    delete process.env.SITE_PUBLIC_BASE
    expect(resolveSitePublicBase()).toBe('')
  })

  it('adds https:// to a bare host and trims trailing slashes', () => {
    process.env.SITE_PUBLIC_BASE = '  balance.example.com/  '
    expect(resolveSitePublicBase()).toBe('https://balance.example.com')
  })

  it('keeps an explicit scheme (including plain http)', () => {
    process.env.SITE_PUBLIC_BASE = 'http://localhost:3000'
    expect(resolveSitePublicBase()).toBe('http://localhost:3000')
  })
})
