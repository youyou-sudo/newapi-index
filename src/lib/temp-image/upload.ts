/**
 * 临时图床的纯逻辑：档位、体积/类型校验、S3 key 与公开 URL。
 *
 * 服务端（`src/server/temp-image.server.ts`）与浏览器（`src/pages/page.tsx` 的
 * 上传组件）共用这一份规则：能传什么、key 长什么样、URL 怎么拼，只有一套。
 * 这里不 import 任何 Bun API，测试直接跑 node 环境。
 */

/** 图片档位：过期时间完全由它决定，服务端落库后由 3 小时一轮的清理任务负责删除。 */
export interface UploadTtlOption {
  hours: number
  label: string
}

export const UPLOAD_TTL_OPTIONS: ReadonlyArray<UploadTtlOption> = [
  { hours: 3, label: '3 小时' },
  { hours: 12, label: '12 小时' },
  { hours: 24, label: '24 小时' },
  { hours: 68, label: '68 小时' },
]

/** 档位白名单：服务端只认这四个值，客户端传什么都过 `parseUploadTtl`。 */
export const UPLOAD_TTL_HOURS: ReadonlyArray<number> = UPLOAD_TTL_OPTIONS.map(
  (option) => option.hours,
)

/** 单文件上限 20 MB（客户端先按这个拦一次，服务端再独立校验一次）。 */
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024

/** 超大图保护：解码前按宽高乘积拒绝，避免 32 KB 的 PNG 解出 1 GB 像素。 */
export const UPLOAD_MAX_PIXELS = 50_000_000

/** 允许的图片格式（Bun.Image 嗅探出来的 `metadata().format`）。 */
export type UploadImageFormat = 'jpeg' | 'png' | 'webp' | 'gif' | 'avif'

export const UPLOAD_FORMAT_EXTENSIONS: Record<UploadImageFormat, string> = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  avif: 'avif',
}

/** MIME → Bun.Image 的格式名。只用于客户端提示与服务端兜底，最终以字节嗅探为准。 */
export const UPLOAD_MIME_FORMATS: Record<string, UploadImageFormat> = {
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
}

/** `<input type="file" accept>`：与上面的白名单保持一致。 */
export const UPLOAD_ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/avif'

/**
 * 一次上传的响应体。客户端拿它渲染 URL 框，API 文档也照抄这份字段。
 */
export interface TempImageUploadResult {
  ok: true
  /** 拼接好的公开 URL（`TEMP_IMAGE_PUBLIC_BASE` + key）。 */
  url: string
  /** 桶内路径，形如 `2026/12/01/<hash>.png`。 */
  key: string
  /** 内容哈希（`Bun.hash` 两个种子拼成 32 位十六进制），同一张图同名。 */
  hash: string
  format: UploadImageFormat
  size: number
  width: number
  height: number
  ttlHours: number
  createdAt: string
  expiresAt: string
  /** true 表示命中了同一张图（同哈希）的未过期记录，没有重复写 S3；过期间只延长、不缩短。 */
  deduped: boolean
}

/** 失败响应：HTTP 状态码在服务端决定，body 只需要给人看的一句话。 */
export interface TempImageErrorPayload {
  ok: false
  error: string
}

export type UploadRejection = 'empty' | 'size' | 'type'

export const UPLOAD_REJECTION_MESSAGES: Record<UploadRejection, string> = {
  empty: '请选择要上传的图片。',
  size: `图片不能超过 ${UPLOAD_MAX_BYTES / 1024 / 1024} MB。`,
  type: '只支持 JPG / PNG / WebP / GIF / AVIF 图片。',
}

/**
 * 客户端可先跑的校验。`mime` 允许为空（有些浏览器/系统给不出 type），
 * 这时交给服务端按字节嗅探；体积与空文件必须在这里先拦掉。
 */
export function validateUploadCandidate(input: {
  mime: string
  size: number
}): UploadRejection | null {
  if (input.size <= 0) return 'empty'
  if (input.size > UPLOAD_MAX_BYTES) return 'size'
  const mime = input.mime.trim().toLowerCase()
  // 空 MIME 与通用二进制类型都放行，最终判定在服务端（Bun.Image 只看字节）。
  if (mime === '' || mime === 'application/octet-stream') return null
  return mime in UPLOAD_MIME_FORMATS ? null : 'type'
}

/** 档位归一化：只接受白名单里的整数，其余（缺省、乱填、负数）一律 null。 */
export function parseUploadTtl(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null
  const raw = typeof value === 'number' ? value : Number(value.trim())
  if (!Number.isInteger(raw)) return null
  return UPLOAD_TTL_HOURS.includes(raw) ? raw : null
}

export function isUploadFormat(value: string): value is UploadImageFormat {
  return value in UPLOAD_FORMAT_EXTENSIONS
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0')
}

/**
 * 日期路径（UTC）：`YYYY/MM/DD`。
 *
 * 用 UTC 而不是 `Asia/Shanghai`：这是桶里的物理路径、只用来分片，不是给人读的
 * 时间；跨时区部署时 UTC 的日界不会跟着宿主机时区漂。
 */
export function objectKeyPrefix(date: Date): string {
  return `${date.getUTCFullYear()}/${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}`
}

/**
 * 桶内 key：日期路径 + 内容哈希 + 扩展名。
 *
 * 同名同内容 → 同一个 key，重复上传不会在桶里留副本；清理任务删对象前会先确认
 * 没有别的未过期记录还引用这个 key。
 */
export function buildObjectKey(input: {
  hash: string
  format: UploadImageFormat
  date: Date
}): string {
  const extension = UPLOAD_FORMAT_EXTENSIONS[input.format]
  return `${objectKeyPrefix(input.date)}/${input.hash}.${extension}`
}

/** 公开 URL：base 去掉尾部斜杠再拼 key（key 不带前导斜杠）。 */
export function buildPublicUrl(base: string, key: string): string {
  return `${base.trim().replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}`
}

/**
 * endpoint / 外链 host 归一化：允许只写主机名（`s3.us-east-005.backblazeb2.com`），
 * 没写协议就补 `https://`，并去掉尾部斜杠。
 *
 * 这样 `.env` 里一个变量既能写 `s3.us-east-005.backblazeb2.com`，也能写
 * `http://minio:9000`（内网 MinIO 不用 https）。
 */
export function normalizeHttpsOrigin(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

/**
 * 从 endpoint 主机名里认出签名区域：`s3.us-east-005.backblazeb2.com` → `us-east-005`。
 *
 * 只为 B2 这类「区域写在 host 里」的服务商兜底；R2 / MinIO / AWS 的 host 里没有
 * 形如 `xx-yyyy-000` 的段，返回 null 交给 Bun 自己的默认（us-east-1）。
 */
export function regionFromEndpoint(endpoint: string): string | null {
  const host = endpoint
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .split('/')[0]
    ?.split(':')[0]
  if (!host) return null
  for (const label of host.toLowerCase().split('.').slice(1)) {
    if (/^[a-z]{2}-[a-z]+-\d{3}$/.test(label)) return label
  }
  return null
}

/** 人读体积：`820 B` / `1.4 MB`（1024 进制，与上传进度同一口径）。 */
export function formatUploadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}
