import { describe, expect, it } from 'vitest'
import {
  appendCompactRows,
  parseCompactRows,
  toCompactRow,
  MAX_REQUEST_ROWS,
  type CompactRequestRow,
} from '~/lib/routing/compact'
import type { RoutingRoute } from '~/lib/routing/types'

function route(partial: Partial<RoutingRoute>): RoutingRoute {
  return {
    seq: 1,
    id: 1,
    time: '2026-12-12T00:00:00.000Z',
    agent: 'agent-x',
    model: 'm',
    done: true,
    order: [],
    tries: [],
    ...partial,
  }
}

describe('toCompactRow', () => {
  it('produces [timestamp, method, path, status]', () => {
    const row = toCompactRow(
      route({ method: 'POST', path: '/v1/chat', status: 200, time: '2026-12-12T00:00:01.500Z' }),
    )
    expect(row).toEqual([Date.parse('2026-12-12T00:00:01.500Z'), 'POST', '/v1/chat', 200])
  })

  it('leaves method/path empty and status null when upstream gave nothing', () => {
    const row = toCompactRow(route({}))
    expect(row[1]).toBe('')
    expect(row[2]).toBe('')
    expect(row[3]).toBeNull()
  })

  it('falls back to the last try status while in flight', () => {
    const row = toCompactRow(
      route({ tries: [{ slot: 'k1', start: '', done: false, status: 429 }] }),
    )
    expect(row[3]).toBe(429)
  })
})

describe('parseCompactRows', () => {
  it('keeps well-formed rows and drops the rest', () => {
    const parsed = parseCompactRows([
      [1_700_000_000_000, 'GET', '/a', 200],
      [1_700_000_000_001, 'POST', '/b', null],
      'junk',
      [1, 2, 3],
      ['x', 'GET', '/c', 500],
      [1_700_000_000_002, 3, null, 'oops'],
    ])
    expect(parsed).toEqual([
      [1_700_000_000_000, 'GET', '/a', 200],
      [1_700_000_000_001, 'POST', '/b', null],
      [1_700_000_000_002, '', '', null],
    ])
  })

  it('returns an empty array for non-array payloads', () => {
    expect(parseCompactRows({ rows: [] })).toEqual([])
    expect(parseCompactRows(null)).toEqual([])
  })
})

describe('appendCompactRows', () => {
  const row = (n: number): CompactRequestRow => [n, 'GET', `/p${n}`, 200]

  it('appends and truncates to the newest 200 rows', () => {
    const current = Array.from({ length: 195 }, (_, i) => row(i))
    const incoming = Array.from({ length: 10 }, (_, i) => row(195 + i))
    const merged = appendCompactRows(current, incoming)
    expect(merged.length).toBe(MAX_REQUEST_ROWS)
    expect(MAX_REQUEST_ROWS).toBe(200)
    expect(merged[0]).toEqual(row(5))
    expect(merged[merged.length - 1]).toEqual(row(204))
  })

  it('does not mutate the current list', () => {
    const current = [row(1)]
    const merged = appendCompactRows(current, [row(2)])
    expect(current).toEqual([row(1)])
    expect(merged).toEqual([row(1), row(2)])
  })
})

describe('toStageBatchPayload / parseRoutingStageBatch', () => {
  const feed = {
    snapshot: null,
    source: { state: 'connected' as const, fetchedAt: null, warning: null, revealed: false },
  }

  it('packs compact rows with the feed and source, and parses it back', async () => {
    const { toStageBatchPayload, parseRoutingStageBatch } = await import('~/lib/routing/compact')
    const batch = toStageBatchPayload(feed, [
      {
        seq: 1, id: 9, time: '2026-12-12T00:00:00.000Z', method: 'POST', path: '/v1/chat',
        agent: 'a', model: 'm', done: true, status: 200, order: [], tries: [],
      },
    ])
    expect(batch.rows).toEqual([[Date.parse('2026-12-12T00:00:00.000Z'), 'POST', '/v1/chat', 200]])
    expect(batch.feed).toBe(feed)
    expect(batch.source.state).toBe('connected')

    const parsed = parseRoutingStageBatch(batch)
    expect(parsed?.rows).toEqual(batch.rows)
    expect(parsed?.feed.source.state).toBe('connected')

    // source-only frame (unconfigured / denied) still parses to a null-snapshot feed
    const sourceOnly = parseRoutingStageBatch({
      rows: [],
      source: { state: 'unconfigured', fetchedAt: null, warning: 'x', revealed: false },
    })
    expect(sourceOnly?.feed.snapshot).toBeNull()
    expect(sourceOnly?.source.state).toBe('unconfigured')

    expect(parseRoutingStageBatch('junk')).toBeNull()
    expect(parseRoutingStageBatch({ nope: true })).toBeNull()
  })
})
