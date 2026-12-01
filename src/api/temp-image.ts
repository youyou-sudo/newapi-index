import { Elysia } from 'elysia'
import {
  UPLOAD_MAX_BYTES,
  parseUploadTtl,
  validateUploadCandidate,
  UPLOAD_REJECTION_MESSAGES,
} from '~/lib/temp-image/upload'
import {
  TempImageFailure,
  storeTempImage,
  toUploadResult,
  type TempImageFailureCode,
} from '~/server/temp-image.server'

/**
 * 临时图片上传接口。
 *
 * 一次请求就是完整的闭环：`multipart/form-data` 里带 `file` 与 `ttl`（3/12/24/68 小时），
 * 服务端验图、按内容哈希命名、写 S3、落 SQLite，最后返回 `filebox.transmission2.eu.org`
 * 下的公开 URL。下载一律走那个 host，本服务不代理读流量。
 *
 * 为什么手写 `request.formData()` 而不是 `body: t.Object({ file: t.File() })`：
 * 体积上限、档位白名单和错误文案都在这里显式判断，Elysia 的 multipart 校验只会
 * 给出 422 的默认信息；同时先看 `content-length` 就能在缓冲 20 MB 之前拒掉超大请求。
 *
 * 路径挂在 `/feed/` 下而不是 `/api/*`：仓库约定所有给浏览器用的接口都在这里
 * （验收脚本会扫描客户端产物里的 `/api` 前缀）。
 */
export const tempImageApi = new Elysia({ name: 'temp-image-api' }).post(
  '/feed/upload',
  async ({ request, set }) => {
    // 上传结果是个人的临时资源，任何中间层都不该缓存这个响应。
    set.headers['cache-control'] = 'no-store'

    const contentType = request.headers.get('content-type') ?? ''
    if (!contentType.includes('multipart/form-data')) {
      return reject(set, 415, '请求必须是 multipart/form-data。')
    }

    // 先按声明长度挡一次：body 多出 boundary/字段的几 KB，留 1 MB 余量即可。
    const declaredLength = Number(request.headers.get('content-length') ?? '')
    if (Number.isFinite(declaredLength) && declaredLength > UPLOAD_MAX_BYTES + 1024 * 1024) {
      return reject(set, 413, UPLOAD_REJECTION_MESSAGES.size)
    }

    let form: FormData
    try {
      form = await request.formData()
    } catch {
      return reject(set, 400, '无法解析上传表单。')
    }

    const file = form.get('file')
    if (!(file instanceof Blob)) {
      return reject(set, 400, '缺少 file 字段。')
    }

    const ttlHours = parseUploadTtl(String(form.get('ttl') ?? ''))
    if (ttlHours === null) {
      return reject(set, 400, 'ttl 只能是 3 / 12 / 24 / 68（小时）。')
    }

    const rejection = validateUploadCandidate({ mime: file.type, size: file.size })
    if (rejection) {
      const status = rejection === 'size' ? 413 : rejection === 'type' ? 415 : 400
      return reject(set, status, UPLOAD_REJECTION_MESSAGES[rejection])
    }

    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const stored = await storeTempImage({ bytes, ttlHours })
      return toUploadResult(stored.record, stored.deduped)
    } catch (error) {
      if (error instanceof TempImageFailure) {
        return reject(set, statusForFailure(error.code), error.message)
      }
      const reason = error instanceof Error ? error.message : String(error)
      console.error(`[temp-image] 上传失败：${reason}`)
      return reject(set, 500, '上传失败，请稍后重试。')
    }
  },
)

function statusForFailure(code: TempImageFailureCode): number {
  switch (code) {
    case 'INVALID_IMAGE':
      return 400
    case 'UNSUPPORTED_FORMAT':
      return 415
    case 'STORAGE_UNAVAILABLE':
      return 503
    case 'STORAGE_FAILED':
      return 502
  }
}

function reject(
  set: { status?: number | string },
  status: number,
  error: string,
): { ok: false; error: string } {
  set.status = status
  return { ok: false, error }
}
