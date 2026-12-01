import '@teyik0/furin/server-only'
import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  UPLOAD_FORMAT_EXTENSIONS,
  UPLOAD_MAX_PIXELS,
  buildObjectKey,
  buildPublicUrl,
  isUploadFormat,
  normalizeHttpsOrigin,
  regionFromEndpoint,
  type TempImageUploadResult,
  type UploadImageFormat,
} from '~/lib/temp-image/upload'

// I have nothing but my burger and I want nothing more

/**
 * 临时图床的服务端实现：Bun.Image 验图 + Bun.hash 命名 + Bun.S3 存对象 + bun:sqlite 记账，
 * 外加每 3 小时一轮的过期清理。
 *
 * 三件事各自只做一件：
 *
 * 1. **内容哈希当文件名**：`Bun.hash`（wyhash）比 MD5 快约 36 倍（1 MiB 上 0.034ms vs
 *    1.24ms），两个种子拼成 32 位十六进制足够避免同名碰撞；同一张图重复上传按哈希命中
 *    同一条有效记录（日期只影响对象路径），删对象前会先确认没有别的未过期记录还引用它。
 * 2. **Bun.Image 只做验图与读宽高**：`metadata()` 只读头部，不解像素，先用它拒绝
 *    非图片与像素炸弹（`UPLOAD_MAX_PIXELS`），再拿原始字节去哈希——重编码没有任何收益，
 *    用户要的是原图。
 * 3. **SQLite 是唯一事实来源**：过期判断只看 `expires_at`，先删对象再删行；对象删失败
 *    就保留行，下一轮自然重试。
 *
 * 环境变量全部走 Bun 的原生约定，不另起一套名字：
 *
 * - `S3_BUCKET`（缺省时回落 `AWS_BUCKET`）；`S3_ENDPOINT` 一个变量搞定 endpoint +
 *   区域：可以直接写主机名（`s3.us-east-005.backblazeb2.com`，自动补 `https://`），
 *   区域从主机名里认（认不出就交给 Bun 默认，AWS 也可留空）；
 * - `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` / `S3_SESSION_TOKEN`（`AWS_*` 同名回落）；
 * - `TEMP_IMAGE_PUBLIC_BASE`：对外下载 host（必填，URL 由它拼接；留空上传直接 503，
 *   代码里没有任何写死的域名兜底）；
 * - `TEMP_IMAGE_DB_PATH`：SQLite 文件，默认 `./data/temp-images.sqlite`；
 * - `TEMP_IMAGE_SWEEP_INTERVAL_MS`：清理间隔，默认 3 小时。
 */

const DEFAULT_DB_PATH = './data/temp-images.sqlite'
const DEFAULT_SWEEP_INTERVAL_MS = 3 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

export type TempImageFailureCode =
  | 'INVALID_IMAGE'
  | 'UNSUPPORTED_FORMAT'
  | 'STORAGE_UNAVAILABLE'
  | 'STORAGE_FAILED'

/** 上传失败用类型区分，API 层负责把 `code` 映射成 HTTP 状态码与中文文案。 */
export class TempImageFailure extends Error {
  constructor(
    readonly code: TempImageFailureCode,
    message: string,
  ) {
    super(message)
    this.name = 'TempImageFailure'
  }
}

export interface TempImageRecord {
  id: string
  /** 桶内路径（也是 URL 的后半段），形如 `2026/12/01/<hash>.png`。 */
  key: string
  url: string
  hash: string
  format: UploadImageFormat
  size: number
  width: number
  height: number
  ttlHours: number
  createdAt: string
  expiresAt: string
}

interface TempImageRow {
  id: string
  object_key: string
  url: string
  hash: string
  format: string
  mime: string
  size: number
  width: number
  height: number
  ttl_hours: number
  created_at: number
  expires_at: number
}

function envValue(name: string): string | null {
  const raw = process.env[name]?.trim()
  return raw ? raw : null
}

/**
 * 对外下载 host。没配就是空串——上传会 503，不会悄悄回落到某个写死的域名：
 * 换掉 filebox 之后，旧默认值只会让用户拿到一个指向别人的链接。
 */
export function tempImagePublicBase(): string {
  return normalizeHttpsOrigin(envValue('TEMP_IMAGE_PUBLIC_BASE') ?? '')
}

function databasePath(): string {
  return envValue('TEMP_IMAGE_DB_PATH') ?? DEFAULT_DB_PATH
}

function sweepIntervalMs(): number {
  const raw = Number(envValue('TEMP_IMAGE_SWEEP_INTERVAL_MS') ?? '')
  return Number.isFinite(raw) && raw >= 60_000 ? Math.floor(raw) : DEFAULT_SWEEP_INTERVAL_MS
}

/** 进程内单例：Bun 的 SQLite 连接不是线程安全的，热重载也要共用同一个句柄。 */
let sqlite: Database | null = null

function db(): Database {
  if (sqlite) return sqlite
  const path = databasePath()
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const handle = new Database(path, { create: true })
  handle.run('PRAGMA journal_mode = WAL')
  handle.run(
    `CREATE TABLE IF NOT EXISTS temp_images (
       id TEXT PRIMARY KEY,
       object_key TEXT NOT NULL,
       url TEXT NOT NULL,
       hash TEXT NOT NULL,
       format TEXT NOT NULL,
       mime TEXT NOT NULL,
       size INTEGER NOT NULL,
       width INTEGER NOT NULL,
       height INTEGER NOT NULL,
       ttl_hours INTEGER NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
  )
  handle.run('CREATE INDEX IF NOT EXISTS idx_temp_images_expires_at ON temp_images (expires_at)')
  handle.run('CREATE INDEX IF NOT EXISTS idx_temp_images_object_key ON temp_images (object_key)')
  handle.run('CREATE INDEX IF NOT EXISTS idx_temp_images_hash ON temp_images (hash)')
  sqlite = handle
  return handle
}

/** 桶名缺失或凭据不全时返回 null：上传直接 503，清理任务只删库、留一行警告。 */
let warnedMissingStorage = false

function storage(): Bun.S3Client | null {
  const bucket = envValue('S3_BUCKET') ?? envValue('AWS_BUCKET')
  if (!bucket) return null
  const accessKeyId = envValue('S3_ACCESS_KEY_ID') ?? envValue('AWS_ACCESS_KEY_ID')
  const secretAccessKey = envValue('S3_SECRET_ACCESS_KEY') ?? envValue('AWS_SECRET_ACCESS_KEY')
  const sessionToken = envValue('S3_SESSION_TOKEN') ?? envValue('AWS_SESSION_TOKEN')
  // 单变量：写 host 就补协议；区域优先显式配置，其次从 host 里认（B2），最后交给 Bun 默认。
  const endpoint = normalizeHttpsOrigin(envValue('S3_ENDPOINT') ?? envValue('AWS_ENDPOINT') ?? '')
  const region =
    envValue('S3_REGION') ??
    envValue('AWS_REGION') ??
    (endpoint ? regionFromEndpoint(endpoint) : null)
  if (!accessKeyId || !secretAccessKey) return null
  return new Bun.S3Client({
    bucket,
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(region ? { region } : {}),
  })
}

function mimeForFormat(format: UploadImageFormat): string {
  return `image/${format}`
}

/**
 * 内容哈希：两个种子的 wyhash 拼成 32 位十六进制。
 *
 * 用 `Bun.hash` 而不是 MD5：它不面向密码学，但快一个数量级以上，这里只需要一个稳定的
 * 内容指纹做文件名（故意碰撞只会让两张图共用一个对象，删除时有引用计数兜底）。
 */
export function tempImageContentHash(bytes: Uint8Array): string {
  const head = Bun.hash(bytes, 0).toString(16).padStart(16, '0')
  const tail = Bun.hash(bytes, 1).toString(16).padStart(16, '0')
  return `${head}${tail}`
}

function toRecord(row: TempImageRow): TempImageRecord {
  const format = isUploadFormat(row.format) ? row.format : 'png'
  return {
    id: row.id,
    key: row.object_key,
    url: row.url,
    hash: row.hash,
    format,
    size: row.size,
    width: row.width,
    height: row.height,
    ttlHours: row.ttl_hours,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  }
}

interface StoreInput {
  bytes: Uint8Array
  ttlHours: number
}

/**
 * 验图 → 算哈希 → 写 S3 → 落库。
 *
 * 同哈希的未过期记录直接复用（同张图重复上传不重复占存储）：本次档位算出的过期时间
 * 更晚时才把 `expires_at` 往后延，否则原样保留——只延长、不缩短。
 */
export async function storeTempImage(
  input: StoreInput,
): Promise<{ record: TempImageRecord; deduped: boolean }> {
  const { bytes, ttlHours } = input

  // 外链 host 是配置项而不是默认值：没配就直接拒绝，免得把库和桶写满之后才发现
  // 返回的 URL 指向一个已经不用的域名。
  const publicBase = tempImagePublicBase()
  if (!publicBase) {
    throw new TempImageFailure(
      'STORAGE_UNAVAILABLE',
      '未配置 TEMP_IMAGE_PUBLIC_BASE（对外下载 host），上传已停用。',
    )
  }

  let metadata: Bun.Image.Metadata
  try {
    metadata = await new Bun.Image(bytes, { maxPixels: UPLOAD_MAX_PIXELS }).metadata()
  } catch (error) {
    // 三种失败给三种文案：像素炸弹不是“格式不对”，让用户知道该换图还是该缩图。
    const code = (error as { code?: string }).code
    if (code === 'ERR_IMAGE_TOO_MANY_PIXELS') {
      throw new TempImageFailure(
        'INVALID_IMAGE',
        `图片像素过大（上限 ${UPLOAD_MAX_PIXELS / 10_000} 万像素），请先缩小再上传。`,
      )
    }
    if (code === 'ERR_IMAGE_UNKNOWN_FORMAT') {
      throw new TempImageFailure(
        'INVALID_IMAGE',
        `无法识别的图片，只接受 ${Object.keys(UPLOAD_FORMAT_EXTENSIONS).join(' / ')}。`,
      )
    }
    const reason = error instanceof Error ? error.message : String(error)
    throw new TempImageFailure('INVALID_IMAGE', `图片解析失败：${reason}`)
  }

  if (!isUploadFormat(metadata.format)) {
    throw new TempImageFailure(
      'UNSUPPORTED_FORMAT',
      `不支持的图片格式：${metadata.format}（只收 ${Object.keys(UPLOAD_FORMAT_EXTENSIONS).join(' / ')}）`,
    )
  }

  const now = Date.now()
  const hash = tempImageContentHash(bytes)
  const key = buildObjectKey({ hash, format: metadata.format, date: new Date(now) })
  const url = buildPublicUrl(publicBase, key)

  // 同一张图按内容哈希认定，而不是按 key：日期分片只决定对象路径，用户重传的还是同一张
  // 图，应该复用旧 URL 并沿用/延长它的有效期，而不是跨天再写一份对象。
  const existing = db()
    .query<TempImageRow, [string, number]>(
      `SELECT * FROM temp_images WHERE hash = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1`,
    )
    .get(hash, now)

  if (existing) {
    const expiresAt = now + ttlHours * HOUR_MS
    // 只延长、不缩短：比较写进 UPDATE 本身（CASE 读的是执行时的行值），并发下更短的档位
    // 不可能把别人刚写长的过期时间改回去。ttl_hours 跟 expires_at 用同一份旧值判断。
    db().run(
      `UPDATE temp_images
          SET expires_at = CASE WHEN expires_at < ? THEN ? ELSE expires_at END,
              ttl_hours = CASE WHEN expires_at < ? THEN ? ELSE ttl_hours END
        WHERE id = ?`,
      [expiresAt, expiresAt, expiresAt, ttlHours, existing.id],
    )
    // 重读而不是回写内存值：并发请求可能已经写到更晚的时间，响应必须是库里真实那一行。
    const current = db()
      .query<TempImageRow, [string]>('SELECT * FROM temp_images WHERE id = ?')
      .get(existing.id)
    return { record: toRecord(current ?? existing), deduped: true }
  }

  const client = storage()
  if (!client) {
    throw new TempImageFailure(
      'STORAGE_UNAVAILABLE',
      '对象存储未配置（需要 S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY）',
    )
  }

  const mime = mimeForFormat(metadata.format)
  try {
    await client.file(key).write(bytes, { type: mime })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new TempImageFailure('STORAGE_FAILED', `写入对象存储失败：${reason}`)
  }

  const id = crypto.randomUUID()
  const expiresAt = now + ttlHours * HOUR_MS
  db().run(
    `INSERT INTO temp_images (id, object_key, url, hash, format, mime, size, width, height, ttl_hours, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      key,
      url,
      hash,
      metadata.format,
      mime,
      bytes.byteLength,
      metadata.width,
      metadata.height,
      ttlHours,
      now,
      expiresAt,
    ],
  )

  return {
    record: {
      id,
      key,
      url,
      hash,
      format: metadata.format,
      size: bytes.byteLength,
      width: metadata.width,
      height: metadata.height,
      ttlHours,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
    },
    deduped: false,
  }
}

export interface TempImageSweepResult {
  /** 本轮扫到的过期记录数。 */
  expired: number
  /** 成功从库里删掉的记录数。 */
  deleted: number
  /** 对象删除失败、留给下一轮重试的记录数。 */
  failed: number
}

/**
 * 删除所有 `expires_at <= now` 的记录。
 *
 * 顺序是“先删对象、再删行”：对象删失败就保留行，3 小时后自然重试；删成功但进程
 * 在删行前挂掉，只剩一条指向已删对象的记录，下一轮再删一次对象（S3 DELETE 幂等）。
 * 同一个 key 还有别的未过期记录时不动对象，只删这一行。
 *
 * S3 完全没配置时只删库并打一次警告：数据库是过期判断的唯一事实来源，不能因为
 * 存储没配就让表无限膨胀。
 */
export async function cleanupExpiredImages(now = Date.now()): Promise<TempImageSweepResult> {
  const handle = db()
  const rows = handle
    .query<TempImageRow, [number]>(
      'SELECT * FROM temp_images WHERE expires_at <= ? ORDER BY expires_at ASC',
    )
    .all(now)

  const result: TempImageSweepResult = { expired: rows.length, deleted: 0, failed: 0 }
  if (rows.length === 0) return result

  const client = storage()
  if (!client && !warnedMissingStorage) {
    warnedMissingStorage = true
    console.warn('[temp-image] 对象存储未配置，过期记录只从 SQLite 删除，S3 对象会残留')
  }

  for (const row of rows) {
    const shared = handle
      .query<{ count: number }, [string, string]>(
        'SELECT COUNT(*) AS count FROM temp_images WHERE object_key = ? AND id <> ?',
      )
      .get(row.object_key, row.id)

    if (client && (shared?.count ?? 0) === 0) {
      try {
        await client.file(row.object_key).delete()
      } catch (error) {
        result.failed += 1
        const reason = error instanceof Error ? error.message : String(error)
        console.error(`[temp-image] 删除 s3://${row.object_key} 失败，下一轮重试：${reason}`)
        continue
      }
    }

    handle.run('DELETE FROM temp_images WHERE id = ?', [row.id])
    result.deleted += 1
  }

  return result
}

const SWEEPER_FLAG = Symbol.for('balance.tempImageSweeper')
let sweeperStarted = false

/**
 * 每 3 小时一轮的清理循环（`TEMP_IMAGE_SWEEP_INTERVAL_MS` 可调，最小 1 分钟）。
 *
 * 用 `Bun.sleep` 而不是 `setInterval`：一轮清理可能比定时器还慢，串行循环不会让
 * 两轮清理重叠；进程退出时循环自然停。启动时先跑一轮，避免部署后要等满 3 小时。
 *
 * 幂等标记挂在 `globalThis` 的 symbol 上：`bun --hot` 重载模块会重新求值这个文件，
 * 模块级布尔量挡不住第二条循环。
 */
export function startTempImageSweeper(): void {
  if (sweeperStarted) return
  sweeperStarted = true
  const scope = globalThis as unknown as Record<symbol, boolean | undefined>
  if (scope[SWEEPER_FLAG]) return
  scope[SWEEPER_FLAG] = true

  void (async () => {
    for (;;) {
      try {
        const swept = await cleanupExpiredImages()
        if (swept.deleted > 0 || swept.failed > 0) {
          console.log(
            `[temp-image] 清理完成：过期 ${swept.expired}，删除 ${swept.deleted}，待重试 ${swept.failed}`,
          )
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        console.error(`[temp-image] 清理任务失败：${reason}`)
      }
      await Bun.sleep(sweepIntervalMs())
    }
  })()
}

/** 仅供测试/脚本：关掉当前进程的 SQLite 句柄并允许重新打开。 */
export function closeTempImageDatabase(): void {
  sqlite?.close()
  sqlite = null
}

/** API 层把记录摊平成响应体，客户端与文档共用同一份字段。 */
export function toUploadResult(
  record: TempImageRecord,
  deduped: boolean,
): TempImageUploadResult {
  return {
    ok: true,
    url: record.url,
    key: record.key,
    hash: record.hash,
    format: record.format,
    size: record.size,
    width: record.width,
    height: record.height,
    ttlHours: record.ttlHours,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    deduped,
  }
}
