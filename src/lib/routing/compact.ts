/**
 * 紧凑请求行：一帧 ws 消息里的线上格式 `[timestamp, method, path, status]`。
 *
 * 数组而不是对象纯粹为了省流量：长驻连接每 300ms 攒一帧，字段名重复几百次就是浪费。
 * timestamp 是请求到达时刻的 epoch 毫秒；status 还没出来（请求在途）时为 null。
 *
 * method/path 只透传上游真的给了的字段：现行 trace 契约里没有这两个字段，
 * 没有就留空串，绝不编造一个看起来合理的值。
 */

import type { RoutingFeed, RoutingRoute, RoutingSourceInfo } from './types'

/** 一行紧凑请求：`[timestampMs, method, path, status | null]`。 */
export type CompactRequestRow = [number, string, string, number | null]

/** 客户端请求列表的硬上限：只留最新这么多行，超了截断最旧的。 */
export const MAX_REQUEST_ROWS = 200

/** 把一条路由轨迹压成紧凑行：在途请求的 status 取最后一次尝试的（多半也没有）。 */
export function toCompactRow(route: RoutingRoute): CompactRequestRow {
  const parsed = Date.parse(route.time)
  const lastTry = route.tries[route.tries.length - 1]
  return [
    Number.isFinite(parsed) ? parsed : 0,
    route.method ?? '',
    route.path ?? '',
    route.status ?? lastTry?.status ?? null,
  ]
}

/** 解析帧里的紧凑行：形状不对就整行丢弃（返回空数组），不拖垮连接。 */
export function parseCompactRows(data: unknown): Array<CompactRequestRow> {
  if (!Array.isArray(data)) return []
  const rows: Array<CompactRequestRow> = []
  for (const entry of data) {
    if (!Array.isArray(entry) || entry.length !== 4) continue
    const [timestamp, method, path, status] = entry as Array<unknown>
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) continue
    rows.push([
      timestamp,
      typeof method === 'string' ? method : '',
      typeof path === 'string' ? path : '',
      typeof status === 'number' && Number.isFinite(status) ? status : null,
    ])
  }
  return rows
}

/**
 * 把一批新行追加到列表尾部，并截断到最新 `limit` 行。
 *
 * 返回新数组（不改入参）：列表是 React 状态，引用不变就不会重渲染。
 */
export function appendCompactRows(
  current: ReadonlyArray<CompactRequestRow>,
  incoming: ReadonlyArray<CompactRequestRow>,
  limit: number = MAX_REQUEST_ROWS,
): Array<CompactRequestRow> {
  if (incoming.length === 0) return [...current]
  const merged = [...current, ...incoming]
  return merged.length > limit ? merged.slice(merged.length - limit) : merged
}

/**
 * 舞台帧：服务端每 300ms 攒批、作为一条 ws 消息推出的一帧。
 *
 * 一帧三部分，各管一摊、互不重复：
 * - `rows`：紧凑请求行 `[[timestamp, method, path, status], ...]`，新请求才有；
 * - `feed`：舞台增量（RoutingFeed），路由被上游重发时整条覆盖合并；
 * - `source`：数据源状态（未配置 / 被拒 / 连不上），没快照时靠它说明原因。
 *
 * 前端 `useRoutingStream` 只消费 `feed`/`source` 驱动舞台图；`rows` 保留在
 * 线格式里给以后“最近请求”之类轻量视图用，前端收到也只做 200 条截断后丢弃，
 * 不渲染列表（也不允许它再长出一个列表组件）。
 */
export interface RoutingStageBatch {
  rows: Array<CompactRequestRow>
  feed: RoutingFeed
  source: RoutingSourceInfo
}

export function toStageBatchPayload(
  feed: RoutingFeed,
  freshRoutes: ReadonlyArray<RoutingRoute>,
): RoutingStageBatch {
  return {
    rows: freshRoutes.map(toCompactRow),
    feed,
    source: feed.source,
  }
}

/**
 * 解析一帧舞台 ws 数据（前端用）：形状不对就整帧丢弃（返回 null），不拖垮连接。
 *
 * 只收 `feed`/`source` 两部分驱动舞台；`rows` 顺带过一遍 `parseCompactRows`
 * 的 200 条截断口径后丢弃（不渲染列表）。`feed` 缺失时退到 doc 里的 source-only 帧。
 */
export function parseRoutingStageBatch(data: unknown): RoutingStageBatch | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  const feed = record.feed as RoutingFeed | undefined
  const source = record.source as RoutingSourceInfo | undefined
  const looksLikeFeed =
    feed !== undefined &&
    typeof feed === 'object' &&
    feed !== null &&
    'source' in feed &&
    'snapshot' in feed
  if (!looksLikeFeed || !source || typeof source !== 'object') {
    // 只有 source 的帧（没配好/被拒/连不上时）：合成一个 snapshot=null 的 feed。
    if (source && typeof source === 'object' && 'state' in source) {
      const rows = parseCompactRows(record.rows)
      void appendCompactRows([], rows)
      return {
        rows,
        feed: { snapshot: null, source },
        source,
      }
    }
    return null
  }
  const rows = parseCompactRows(record.rows)
  void appendCompactRows([], rows)
  return { rows, feed, source }
}
