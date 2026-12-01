import type {
  TempImageErrorPayload,
  TempImageUploadResult,
} from '~/lib/temp-image/upload'

/**
 * 临时图床的唯一上传出口。
 *
 * 为什么用 `XMLHttpRequest` 而不是 `fetch`：`fetch` 没有上传进度事件，进度条只能
 * 停在 0% 直到响应回来；XHR 的 `upload.onprogress` 是唯一能在浏览器里拿到
 * “已发送多少字节”的标准方式。除这条上传外，页面仍然只有 `/feed/routing` 取数、
 * `/feed/refresh` 失效缓存两条请求。
 */
export const UPLOAD_ENDPOINT = '/feed/upload'

export interface TempImageUploadRequestOptions {
  file: File
  ttlHours: number
  /** 0–100 的上传进度（只统计请求体，不含服务端处理时间）。 */
  onProgress?: (percent: number) => void
  signal?: AbortSignal
}

export class UploadRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'UploadRequestError'
  }
}

/**
 * POST `/feed/upload`（multipart）。
 *
 * 服务端失败时返回 `{ ok: false, error }`，这里把它翻成带上 HTTP 状态的异常，
 * 组件直接把 `error.message` 显示给用户。
 */
export function uploadTempImage(
  options: TempImageUploadRequestOptions,
): Promise<TempImageUploadResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new DOMException('上传已取消', 'AbortError'))
      return
    }

    const form = new FormData()
    form.append('file', options.file)
    form.append('ttl', String(options.ttlHours))

    const xhr = new XMLHttpRequest()
    xhr.open('POST', UPLOAD_ENDPOINT)
    xhr.responseType = 'json'
    xhr.setRequestHeader('accept', 'application/json')

    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort)
    }

    const onAbort = () => {
      xhr.abort()
    }

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || event.total <= 0) return
      options.onProgress?.(
        Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100))),
      )
    }

    // 请求体发完、服务端还在处理时进度就停在 100%：把这一步明确告诉组件。
    xhr.upload.onload = () => options.onProgress?.(100)

    xhr.onload = () => {
      cleanup()
      const payload: unknown = xhr.response
      if (xhr.status >= 200 && xhr.status < 300 && isUploadResult(payload)) {
        resolve(payload)
        return
      }
      reject(new UploadRequestError(readError(payload, xhr.status), xhr.status))
    }

    xhr.onerror = () => {
      cleanup()
      reject(new UploadRequestError('网络连接失败，请重试。', 0))
    }

    xhr.onabort = () => {
      cleanup()
      reject(new DOMException('上传已取消', 'AbortError'))
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })
    xhr.send(form)
  })
}

function isUploadResult(value: unknown): value is TempImageUploadResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === true &&
    typeof (value as { url?: unknown }).url === 'string'
  )
}

function readError(value: unknown, status: number): string {
  if (typeof value === 'object' && value !== null && 'error' in value) {
    const message = (value as TempImageErrorPayload).error
    if (typeof message === 'string' && message.trim() !== '') return message
  }
  return status > 0 ? `上传失败（HTTP ${status}）。` : '上传失败，请重试。'
}
