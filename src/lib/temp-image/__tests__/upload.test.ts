import { describe, expect, it } from 'vitest'
import {
  UPLOAD_MAX_BYTES,
  UPLOAD_TTL_HOURS,
  buildObjectKey,
  buildPublicUrl,
  formatUploadBytes,
  isUploadFormat,
  normalizeHttpsOrigin,
  objectKeyPrefix,
  parseUploadTtl,
  regionFromEndpoint,
  validateUploadCandidate,
} from '~/lib/temp-image/upload'

/**
 * 这些断言锁的是“契约”而不是实现细节：档位只有 3/12/24/68、key 必须按 UTC
 * 日期分片且以内容哈希命名、URL 必须挂在 filebox host 下。清理任务与前端 URL
 * 框都依赖它们，改规则时这里必须先改。
 */
describe('上传档位', () => {
  it('只认 3 / 12 / 24 / 68 小时', () => {
    expect(UPLOAD_TTL_HOURS).toEqual([3, 12, 24, 68])
    for (const hours of UPLOAD_TTL_HOURS) {
      expect(parseUploadTtl(hours)).toBe(hours)
      expect(parseUploadTtl(String(hours))).toBe(hours)
    }
  })

  it('不把缺省、小数和越界值当成档位', () => {
    expect(parseUploadTtl(undefined)).toBeNull()
    expect(parseUploadTtl('')).toBeNull()
    expect(parseUploadTtl('1')).toBeNull()
    expect(parseUploadTtl('72')).toBeNull()
    expect(parseUploadTtl('3.5')).toBeNull()
    expect(parseUploadTtl('-3')).toBeNull()
  })
})

describe('客户端预校验', () => {
  it('放行白名单图片与拿不到 MIME 的文件', () => {
    expect(validateUploadCandidate({ mime: 'image/png', size: 1024 })).toBeNull()
    expect(validateUploadCandidate({ mime: '', size: 1024 })).toBeNull()
    expect(validateUploadCandidate({ mime: 'application/octet-stream', size: 1024 })).toBeNull()
  })

  it('拦掉空文件、超限和明显不是图片的类型', () => {
    expect(validateUploadCandidate({ mime: 'image/png', size: 0 })).toBe('empty')
    expect(validateUploadCandidate({ mime: 'image/png', size: UPLOAD_MAX_BYTES + 1 })).toBe('size')
    // 恰好 20 MB 仍然合法：上限是闭区间，不是“必须小于”。
    expect(validateUploadCandidate({ mime: 'image/png', size: UPLOAD_MAX_BYTES })).toBeNull()
    expect(validateUploadCandidate({ mime: 'application/pdf', size: 1024 })).toBe('type')
  })
})

describe('桶内路径', () => {
  it('按 UTC 日期分片，个位月份/日期补零', () => {
    expect(objectKeyPrefix(new Date('2026-01-05T00:00:00Z'))).toBe('2026/01/05')
    expect(objectKeyPrefix(new Date('2026-12-01T23:59:59Z'))).toBe('2026/12/01')
  })

  it('文件名是内容哈希 + 按格式定的扩展名', () => {
    const date = new Date('2026-12-01T16:14:19Z')
    expect(buildObjectKey({ hash: 'a1b2c3', format: 'png', date })).toBe('2026/12/01/a1b2c3.png')
    expect(buildObjectKey({ hash: 'a1b2c3', format: 'jpeg', date })).toBe('2026/12/01/a1b2c3.jpg')
  })

  it('只有白名单格式能落成 key', () => {
    expect(isUploadFormat('webp')).toBe(true)
    expect(isUploadFormat('heic')).toBe(false)
    expect(isUploadFormat('svg')).toBe(false)
  })
})

describe('公开 URL', () => {
  it('host 来自配置，容忍 base 尾部斜杠', () => {
    expect(buildPublicUrl('https://filebox.transmission2.eu.org', '2026/12/01/abc.png')).toBe(
      'https://filebox.transmission2.eu.org/2026/12/01/abc.png',
    )
    expect(buildPublicUrl('https://filebox.transmission2.eu.org/', '/2026/12/01/abc.png')).toBe(
      'https://filebox.transmission2.eu.org/2026/12/01/abc.png',
    )
  })
})

describe('endpoint 归一化', () => {
  it('只写主机名时补 https://，并去掉尾部斜杠', () => {
    expect(normalizeHttpsOrigin('s3.us-east-005.backblazeb2.com')).toBe(
      'https://s3.us-east-005.backblazeb2.com',
    )
    expect(normalizeHttpsOrigin('https://s3.us-east-005.backblazeb2.com/')).toBe(
      'https://s3.us-east-005.backblazeb2.com',
    )
    // 内网 MinIO 用明文 http，不能强行改成 https。
    expect(normalizeHttpsOrigin('http://minio:9000')).toBe('http://minio:9000')
    expect(normalizeHttpsOrigin('  ')).toBe('')
  })

  it('从 B2 的 host 里认出签名区域，认不出就交给默认值', () => {
    expect(regionFromEndpoint('https://s3.us-east-005.backblazeb2.com')).toBe('us-east-005')
    expect(regionFromEndpoint('s3.eu-central-003.backblazeb2.com')).toBe('eu-central-003')
    expect(regionFromEndpoint('https://<account-id>.r2.cloudflarestorage.com')).toBeNull()
    expect(regionFromEndpoint('http://minio:9000')).toBeNull()
  })
})

describe('体积文案', () => {
  it('按 1024 进制切 B / KB / MB', () => {
    expect(formatUploadBytes(0)).toBe('0 B')
    expect(formatUploadBytes(512)).toBe('512 B')
    expect(formatUploadBytes(1536)).toBe('1.5 KB')
    expect(formatUploadBytes(12 * 1024)).toBe('12 KB')
    expect(formatUploadBytes(20 * 1024 * 1024)).toBe('20.00 MB')
  })
})
