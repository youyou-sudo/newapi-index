/**
 * 请求路径（routing）域的 UI 闭环：section 外壳 + 轮询 + 舞台渲染。
 *
 * 纯函数模块（labels / ghosts / motion / wiring 与 lib/routing/*）保持独立：它们被
 * 测试直接 import，且不依赖 React。
 *
 * 区块顺序固定为 Types → Mutations → Route → Subcomponents。
 */

import { Activity, Waypoints } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, useLayoutEffect, useReducer, type CSSProperties } from 'react'
import { svgPathProperties } from 'svg-path-properties'
import { Skeleton } from '~/components/ui/skeleton'
import { expireGhosts, syncGhosts, type GhostTrip, type KnownTrip } from '~/features/routing/ghosts'
import { emptyStageCopy, SOURCE_NOTICE, durationLabel, bareModel, compactModelLabel, resetLabel, tokensLabel, usedPercentLabel } from '~/features/routing/labels'
import { advanceDot, dotTrip } from '~/features/routing/motion'
import { computeWiring, focusTrip, type WireState } from '~/features/routing/wiring'
import { deriveRoutingView } from '~/lib/routing/derive'
import { easeInOut, hubCentre, layoutStage, stageMetrics, type Box, type Point, type StageLayout, type Wire } from '~/lib/routing/geometry'
import { frameForTrip, type TripFrame } from '~/lib/routing/timeline'
import type { RoutingFeed, RoutingView, RoutingRoute, RoutingSnapshot, RoutingSourceInfo, TripView, AgentView, SeatView } from '~/lib/routing/types'
import { cn } from '~/lib/utils'

// === Types ===

interface RoutingSectionProps {
  /** 首页 loader 拿到的首屏快照（800ms 预算内没等到就是 undefined）。 */
  seed?: RoutingFeed
}

type RoutingStream = ReturnType<typeof useRoutingStream>

type SeatTone = 'ok' | 'fail' | 'live' | 'idle'

interface RoutingStageProps {
  view: RoutingView
  /** 服务端时钟与本机时钟的差（毫秒）：时间是服务端给的，动画按服务端时钟走。 */
  clockOffset: number
  /** 已经从上游读到数据（网关是否“已启用”还要看 mine）。 */
  connected: boolean
  /** 候选卡片上的账户身份画成 ***，默认打码。 */
  masked?: boolean
}

interface WireSampler {
  total: number
  pointAtLength: (length: number) => Point
}

/**
 * 两段「看得见」的弧长区间。
 *
 * 两条线都在网关中心相接；进/出网关的那一小截（左边进去一点、右边出来一点）
 * 整颗光点都藏在卡片背后，计时只算看得见的部分——所以重做接缝之后网关照旧
 * 是同样的速度，不会因为多走了卡片背后那几十像素而变慢。
 */
interface LegArcs {
  /** 客户端卡片右边 -> 网关卡片里面一点。 */
  boardFrom: number
  boardTo: number
  /** 网关卡片里面一点 -> 账号卡片左边。 */
  outFrom: number
  outTo: number
}

interface NodeProps {
  box: Box
}

// === Mutations ===

/** 上游只保留最近一段轨迹；客户端也按这个上限丢最旧的，避免无限增长。 */
const MAX_ROUTES = 60
/** 一轮轮询结束到下一轮开始之间的间隔：上游本机毫秒级响应，1.1 秒足够跟手。 */
const POLL_MS = 1_200
/** 连续失败后的退避上限，网络恢复时下一轮就能接上。 */
const MAX_BACKOFF_MS = 6_000
/** 没配置或 key 被拒时不必每秒重试：这不是网络抖动，隔一会儿再看就行。 */
const IDLE_BACKOFF_MS = 30_000

/** 还没拿到第一份数据时的占位来源：页面此时只画骨架，不会读它。 */
const PENDING_SOURCE: RoutingSourceInfo = {
  state: 'unconfigured',
  fetchedAt: null,
  warning: null,
  revealed: false,
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function parseTime(iso: string | undefined): number {
  const value = iso ? Date.parse(iso) : Number.NaN
  return Number.isFinite(value) ? value : 0
}

/**
 * 订阅路由轨迹。
 *
 * 首屏那一条由首页 loader 拿好（SSR 也要有内容），这里从它的 `seq` 接着往下要
 * 增量，按 `id` 合并进同一个 Map——上游每次更新（多一次尝试、结束）都会重发整条
 * 路由，所以“新的覆盖旧的”就够了。
 *
 * 浏览器直接请求同源的 `/feed/routing?after=N`（不做成 server function：这条路径
 * 只是转发 JSON，没有任何序列化/校验的价值）。为什么用循环而不是定时器：`after`
 * 必须取上一轮响应的 `seq`，两轮之间不能有并发；而且页面在后台时应当停下来，
 * 回到前台再从当前 `seq` 续上。
 */
export function useRoutingStream(seed: RoutingFeed | undefined): {
  /** 最近一份完整数据；种子缺失时在第一次轮询返回前是 undefined。 */
  feed: RoutingFeed | undefined
  view: RoutingView
  source: RoutingSourceInfo
  live: boolean
  /** 服务端时钟 - 本机时钟（毫秒）：舞台上的飞行时刻一律按服务端时钟算。 */
  clockOffset: number
} {
  const seedNow = parseTime(seed?.snapshot?.now) || Date.now()
  const [feed, setFeed] = useState<RoutingFeed | undefined>(seed)
  /** 每次赶上一次服务端时间戳就更新，供舞台把本机时钟换算成服务端时钟。 */
  const [clockOffset, setClockOffset] = useState(0)
  // 种子里已经是一次成功的读取，首屏就该显示“已连上游”，否则会先闪一下“等待上游”。
  const [live, setLive] = useState(seed?.source.state === 'connected')
  const [revision, setRevision] = useState(0)

  const mapRef = useRef<Map<number, RoutingRoute>>(new Map())
  const seqRef = useRef(0)

  // 首屏种子：SSR 与 hydration 用同一个服务端时刻推导，首帧因此是静止且一致的。
  useEffect(() => {
    const snapshot = seed?.snapshot
    if (!seed || !snapshot) return
    const map = mapRef.current
    for (const route of snapshot.routes) map.set(route.id, route)
    trim(map)
    seqRef.current = snapshot.seq
    setClockOffset(parseTime(snapshot.now) - Date.now())
    setFeed(seed)
  }, [seed])

  useEffect(() => {
    let cancelled = false
    let backoff = 0

    const merge = (incoming: RoutingFeed) => {
      const snapshot = incoming.snapshot
      if (!snapshot) {
        // 这一轮没读到快照（未配置 / 被拒 / 连不上）：保留上一份内容，只换状态。
        setFeed((previous) => ({
          snapshot: previous?.snapshot ?? null,
          source: incoming.source,
        }))
        return
      }
      // 上游重启后 seq 会回落：清空本地合并表，从 0 重新要一次整段轨迹。
      if (snapshot.seq < seqRef.current) {
        mapRef.current.clear()
        seqRef.current = 0
      }
      const map = mapRef.current
      for (const route of snapshot.routes) map.set(route.id, route)
      trim(map)
      seqRef.current = Math.max(seqRef.current, snapshot.seq)
      setClockOffset(parseTime(snapshot.now) - Date.now())
      setFeed(incoming)
      setRevision((value) => value + 1)
    }

    const pump = async () => {
      while (!cancelled) {
        if (typeof document !== 'undefined' && document.hidden) {
          await sleep(POLL_MS)
          continue
        }
        try {
          const response = await fetch(
            `/feed/routing?after=${seqRef.current}`,
            {
              cache: 'no-store',
              headers: { accept: 'application/json' },
            },
          )
          if (!response.ok) throw new Error(`routing feed ${response.status}`)
          const incoming = (await response.json()) as RoutingFeed
          if (cancelled) return
          merge(incoming)
          if (incoming.source.state === 'connected') {
            backoff = 0
            setLive(true)
          } else {
            setLive(false)
            if (incoming.source.state !== 'unreachable') backoff = IDLE_BACKOFF_MS
          }
        } catch {
          if (cancelled) return
          setLive(false)
          backoff = Math.min(MAX_BACKOFF_MS, backoff ? backoff * 2 : POLL_MS * 2)
        }
        await sleep(Math.max(POLL_MS, backoff))
      }
    }

    void pump()
    return () => {
      cancelled = true
    }
  }, [])

  const view = useMemo(() => {
    const base = feed?.snapshot
    // 合并表是客户端唯一的事实来源，但它只在 effect 里播种：SSR 与 hydration 的
    // 第一帧还没有它，所以这里先把数据源自己的 routes 铺一层，再由合并表覆盖。
    // 少了这层，首屏 HTML 会是“最近 0 条”，hydrate 后才补上。
    const byId = new Map<number, RoutingRoute>()
    for (const route of base?.routes ?? []) byId.set(route.id, route)
    for (const [id, route] of mapRef.current) byId.set(id, route)

    const merged: RoutingSnapshot = {
      seq: base?.seq ?? seqRef.current,
      now: base?.now ?? new Date(seedNow).toISOString(),
      mine: base?.mine ?? false,
      totals: base?.totals ?? { requests: 0, rerouted: 0, errors: 0 },
      routes: [...byId.values()],
    }
    // LINGER 的判定用服务端时钟：本机时钟可能偏，偏了会让刚结束的路径立刻消失。
    return deriveRoutingView(merged, Date.now() + clockOffset)
  }, [feed, clockOffset, revision, seedNow])

  return {
    feed,
    view,
    source: feed?.source ?? PENDING_SOURCE,
    live,
    clockOffset,
  }
}

function trim(map: Map<number, RoutingRoute>): void {
  if (map.size <= MAX_ROUTES) return
  const oldest = [...map.values()].sort((a, b) => a.id - b.id).slice(0, map.size - MAX_ROUTES)
  for (const route of oldest) map.delete(route.id)
}

// === Route ===

/**
 * 首页里的一块“请求路径”图：只看图，不列请求。
 *
 * 数据通路：loader 的种子负责首屏（SSR 输出因此总是确定的形状，没有瀑布），
 * 挂载后由 useRoutingStream 接着按 `after=seq` 拉增量。种子缺失时先画骨架，
 * 第一次轮询回来就换成真的舞台。
 *
 * 身份默认在服务端就被抹成 ***，这里只把它画成高斯模糊的样子；本机调试
 * （revealed: true）时数据源会带真实账号与 provider，卡片直接显示原文，
 * 才能和上游页面逐张卡片对账。
 */
export function RoutingSection(props: RoutingSectionProps) {
  const stream = useRoutingStream(props.seed)
  const feed = stream.feed

  return (
    <section className="mt-12" aria-labelledby="routing-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2
            id="routing-heading"
            className="text-base font-semibold tracking-tight"
          >
            请求路径
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            每条真实调用怎么走：从智能体出发、在网关停靠、交给哪个账户，失败就退回换下一个。
            {feed?.source.revealed ? '本机调试：账户未打码。' : '账户已打码。'}
          </p>
        </div>
        {feed ? null : (
          <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
            <Activity aria-hidden="true" className="size-3.5" />
            正在读取轨迹…
          </span>
        )}
      </div>

      <div className="bg-card ring-border/70 mt-4 overflow-hidden rounded-2xl ring-1">
        {feed ? (
          <LiveStage stream={stream} />
        ) : (
          <div className="p-3 sm:p-4" aria-hidden="true">
            <Skeleton className="h-44 rounded-xl" />
          </div>
        )}
      </div>
    </section>
  )
}

function LiveStage(props: { stream: RoutingStream }) {
  const { view, source, live, clockOffset } = props.stream
  const hasTrips = view.trips.length > 0

  return (
    <>
      <div className="border-border/70 text-muted-foreground flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b px-3 py-2 text-[11px] sm:px-4">
        <span className="inline-flex items-center gap-1.5">
          <Activity aria-hidden="true" className="size-3.5" />
          实时
          <i
            aria-hidden="true"
            className={cn(
              'ml-0.5 size-1.5 rounded-full',
              live ? 'bg-success' : 'bg-muted-foreground/50',
            )}
          />
          {live ? '已连上游' : '等待上游'}
        </span>
        <span className="tabular">
          <LiveCount view={view} />
        </span>
      </div>

      {hasTrips ? (
        <RoutingStage
          view={view}
          clockOffset={clockOffset}
          connected={live}
          masked={!source.revealed}
        />
      ) : (
        <p className="text-muted-foreground px-4 py-10 text-center text-sm">
          {emptyStageCopy(source.state, view.mine).description}
        </p>
      )}

      <Narrative view={view} masked={!source.revealed} />

      {source.state === 'connected' ? null : (
        <p className="border-border/70 text-muted-foreground border-t px-3 py-2 text-[11px] leading-5 sm:px-4">
          {SOURCE_NOTICE[source.state]}
        </p>
      )}
    </>
  )
}

/** 在途 / 累计：放在同一个节点里，免得每秒重排两处文本。 */
function LiveCount(props: { view: RoutingView }) {
  const running = props.view.trips.filter((trip) => !trip.done).length
  return (
    <>
      在途 {running} · 累计 {props.view.totals.requests}
    </>
  )
}

/**
 * 最近一个请求是怎么被路由的——上游页面底部也有一句同样的说明。
 *
 * 名字都打了码，所以这里只讲“路由做了什么”：第几个候选、失败后退去哪、
 * 最后由谁回答、花了多久。没有在途请求时显示上一条。
 */
function Narrative(props: { view: RoutingView; masked: boolean }) {
  const trip = props.view.trips.reduce<(typeof props.view.trips)[number] | null>(
    (newest, candidate) => (!newest || candidate.startedAt >= newest.startedAt ? candidate : newest),
    null,
  )
  if (!trip) return null

  const last = trip.attempts[trip.attempts.length - 1]
  const seatName = (index: number) => {
    const seat = props.view.seats[index]
    if (!seat) return '未知位置'
    if (props.masked) return '***'
    return seat.who ?? seat.name ?? '未知位置'
  }
  const seconds = trip.ms ? `${(trip.ms / 1000).toFixed(trip.ms < 10_000 ? 1 : 0)} 秒` : null

  let sentence: string
  if (!last) {
    sentence = '路由还在挑候选。'
  } else if (!trip.done) {
    sentence = `路由把请求交给了第 ${trip.attempts.length} 个候选，正在等它作答。`
  } else if (trip.attempts.length === 1 && last.ok) {
    sentence = `路由把请求交给第一个候选（${seatName(last.seatIndex)}），它回答了这个请求${seconds ? `，用时 ${seconds}` : ''}。`
  } else if (last.ok) {
    sentence = `前 ${trip.attempts.length - 1} 个候选没答上来，路由退回网关后转给第 ${trip.attempts.length} 个（${seatName(last.seatIndex)}），由它回答${seconds ? `，共 ${seconds}` : ''}。`
  } else {
    sentence = `所有候选都没答上来（最后一个是 ${seatName(last.seatIndex)}：${last.status ?? '失败'}），请求以失败结束。`
  }

  return (
    <p className="border-border/70 text-muted-foreground border-t px-3 py-2 text-[11px] leading-5 sm:px-4">
      最近一个请求：{sentence}
    </p>
  )
}

// === Subcomponents ===

/** 舞台的最小高度：只有一两个节点时也不至于被压成一条。 */
const MIN_STAGE_HEIGHT = 184
/** 舞台上下留白，与 geometry.ts 的 padding 呼应（只用于算高度）。 */
const STAGE_PADDING = 76
/** 上限放宽到能放下 10 张候选卡：卡片有三行文字，压缩会裁字。 */
const MAX_STAGE_HEIGHT = 900
/** 渠道分组框与卡片之间的留白。 */
const GROUP_PAD = 6

/** 连线状态的强弱：实线 < 流动虚线；rest / idle 都只是“没亮”。 */
const WIRE_RANK: Record<WireState, number> = { idle: 0, rest: 1, lit: 2, live: 3 }

function mergeState(base: WireState, animated: WireState): WireState {
  return WIRE_RANK[animated] > WIRE_RANK[base] ? animated : base
}

/**
 * 页面挂载之后才给出“现在”。
 *
 * 卡片上的“6 天后重置”是相对时间，如果 SSR 也照同一份时钟算，服务端渲染的文本
 * 与浏览器 hydrate 时算出的分钟数会差一点，React 会报 hydration 不一致。所以
 * 首帧一律不画相对时间（nowMs = 0），挂载后每分钟补一次。
 */
function useClientNow(clockOffset: number): number {
  const [nowMs, setNowMs] = useState(0)
  useEffect(() => {
    const tick = () => setNowMs(Date.now() + clockOffset)
    tick()
    const handle = setInterval(tick, 60_000)
    return () => clearInterval(handle)
  }, [clockOffset])
  return nowMs
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false)
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const apply = () => setReduced(query.matches)
    apply()
    query.addEventListener('change', apply)
    return () => query.removeEventListener('change', apply)
  }, [])
  return reduced
}

/**
 * Frame -> 舞台坐标：点走的就是画出来的那条线（agentWire / seatWire）。
 *
 * 以前走的是“腿”（节点中心到节点中心的另一条曲线）：点和线是两条不同的曲线，
 * 点还会浮在节点卡片上面，看着像没走在路径上。现在两者同源，点只在网关卡片后面
 * 穿过一次（那一段本来就看不见）。
 *
 * 进度按 easeInOut 映射成位置：起步和到站都慢、中段快一点，点才不像被瞬移过去。
 * 时长在 timeline.ts（BOARD_MS / OUT_MS / BACK_MS / HOME_MS），想整体快慢改那里。
 */
/** 光点半径（SVG 用户坐标）+ 一点余量：贴在卡片边上时不能被卡片盖掉一半。 */
const DOT_MARGIN = 7

/** 同一条线只解析一次（卡片数量/布局变了才会出现新的 d）。 */
const samplerCache = new Map<string, WireSampler>()

/**
 * 沿着画出来的那条 SVG 路径做弧长采样（`svg-path-properties`）。
 *
 * 光点走的就是这条 d：以前自己算弧长表，与渲染出来的路径、以及两段路径在网关
 * 处的接缝各算各的，才会出现“点不在线上 / 到网关跳一下”。现在统一交给公共库，
 * 点一定落在路径上；两段又在网关中心相接，于是没有跳变。
 */
function samplerFor(wire: Wire): WireSampler {
  const cached = samplerCache.get(wire.d)
  if (cached !== undefined) return cached
  const properties = new svgPathProperties(wire.d)
  const total = properties.getTotalLength()
  const sampler: WireSampler = {
    total,
    pointAtLength: (length) =>
      properties.getPointAtLength(Math.min(total, Math.max(0, length))),
  }
  // 布局变化会产生新的 d；留一个上限，长跑页面不至于越攒越多。
  if (samplerCache.size > 240) samplerCache.clear()
  samplerCache.set(wire.d, sampler)
  return sampler
}

/** 沿一条线的弧长区间取点：进出网关的那一小截藏在卡片背后，不参与计时。 */
function pointOnArc(wire: Wire, t: number, from: number, to: number): Point {
  const sampler = samplerFor(wire)
  const clamped = Math.min(1, Math.max(0, t))
  return sampler.pointAtLength(from + (to - from) * clamped)
}

/** 光点半径 + 余量：停在账号卡旁边时整颗都在卡片外。 */
const HUB_CARD_INSET = 14

/** 弧长上的 x 交点（线是单调的，二分即可），按「线 + x」缓存。 */
const arcCache = new Map<string, number>()

function lengthAtX(wire: Wire, targetX: number): number {
  const key = wire.d + '|' + targetX.toFixed(1)
  const cached = arcCache.get(key)
  if (cached !== undefined) return cached
  const sampler = samplerFor(wire)
  let low = 0
  let high = sampler.total
  for (let step = 0; step < 24; step += 1) {
    const mid = (low + high) / 2
    if (sampler.pointAtLength(mid).x < targetX) low = mid
    else high = mid
  }
  if (arcCache.size > 240) arcCache.clear()
  arcCache.set(key, high)
  return high
}

function legArcs(agentWire: Wire, seatWire: Wire | null, hub: Box): LegArcs {
  const boardTo = lengthAtX(agentWire, hub.x + HUB_CARD_INSET)
  if (seatWire === null) {
    return { boardFrom: DOT_MARGIN, boardTo, outFrom: 0, outTo: 0 }
  }
  const outFrom = lengthAtX(seatWire, hub.x + hub.width - HUB_CARD_INSET)
  const outTo = Math.max(outFrom, samplerFor(seatWire).total - DOT_MARGIN)
  return { boardFrom: DOT_MARGIN, boardTo, outFrom, outTo }
}

function pointForFrame(frame: TripFrame, layout: StageLayout, agentIndex: number): Point {
  // seatIndex < 0：这个落点被 MAX_SEATS 挤掉了，点按“还没落座”处理，停在网关，
  // 不要飞到 layout.seatWire(-1) 造出来的假坐标上。
  const seatWire =
    frame.seatIndex === null || frame.seatIndex < 0 ? null : layout.seatWire(frame.seatIndex)
  const agentWire = layout.agentWire(agentIndex)
  const arcs = legArcs(agentWire, seatWire, layout.hub)
  const travel = easeInOut(frame.progress)
  switch (frame.phase) {
    case 'boarding':
      return pointOnArc(agentWire, travel, arcs.boardFrom, arcs.boardTo)
    case 'outbound':
      return seatWire
        ? pointOnArc(seatWire, travel, arcs.outFrom, arcs.outTo)
        : hubCentre(layout)
    case 'held':
      return seatWire ? pointOnArc(seatWire, 1, arcs.outFrom, arcs.outTo) : hubCentre(layout)
    case 'back':
      return seatWire
        ? pointOnArc(seatWire, 1 - travel, arcs.outFrom, arcs.outTo)
        : hubCentre(layout)
    case 'home': {
      // 先回网关、再回客户端：两段各占一半时间，各自也是 easeInOut。
      if (travel < 0.5) {
        return seatWire
          ? pointOnArc(seatWire, 1 - travel * 2, arcs.outFrom, arcs.outTo)
          : hubCentre(layout)
      }
      return pointOnArc(agentWire, 1 - (travel - 0.5) * 2, arcs.boardFrom, arcs.boardTo)
    }
    default:
      return hubCentre(layout)
  }
}

export function RoutingStage(props: RoutingStageProps) {
  const { view, clockOffset, connected, masked = true } = props
  const nowMs = useClientNow(clockOffset)
  const containerRef = useRef<HTMLDivElement | null>(null)
  /** 容器宽度：决定用宽屏还是窄屏（手机）尺寸，以及要不要整体缩放。 */
  const [viewportWidth, setViewportWidth] = useState(0)
  const reduced = usePrefersReducedMotion()

  // 分界不是屏幕宽度，而是“宽屏三列排得下吗”：比宽屏下限更窄就换窄屏尺寸，
  // 这样 640–703px 的平板/横屏手机不会落进“整块等比缩到 0.86”的那一档（字会变小）。
  const desktopMinWidth = stageMetrics(false).minWidth
  const compact = viewportWidth > 0 && viewportWidth < desktopMinWidth
  const metrics = useMemo(() => stageMetrics(compact), [compact])
  // 每一行占的高度：卡片本身 + 分组框留白（窄屏的分组框上下也各留 6px）。
  const rowHeight = metrics.nodeHeight + (compact ? 16 : 20)
  // 窄屏上下不必留出宽屏那么大的余量，否则手机会多出一屏空白。
  const stagePadding = compact ? 44 : STAGE_PADDING

  const stageHeight = useMemo(() => {
    const rows = Math.max(view.agents.length, view.seats.length, 1)
    return Math.min(MAX_STAGE_HEIGHT, Math.max(MIN_STAGE_HEIGHT, rows * rowHeight + stagePadding))
  }, [rowHeight, stagePadding, view.agents.length, view.seats.length])

  useLayoutEffect(() => {
    const host = containerRef.current
    if (!host) return
    const measure = () => setViewportWidth(host.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  // 三列排开至少 minWidth：容器更窄（手机竖屏）时整体等比缩下来，不出现横向滚动。
  const stageWidth = Math.max(metrics.minWidth, viewportWidth)
  const scale = viewportWidth > 0 ? Math.min(1, viewportWidth / stageWidth) : 1

  const layout = useMemo(
    () =>
      layoutStage({
        width: stageWidth,
        height: stageHeight,
        agentCount: view.agents.length,
        seatCount: view.seats.length,
        compact,
      }),
    [stageWidth, stageHeight, view.agents.length, view.seats.length, compact],
  )

  const hueOfAgent = useMemo(() => {
    const map = new Map<number, string>()
    view.agents.forEach((agent, index) => map.set(index, agent.hue))
    return map
  }, [view.agents])

  /**
   * 网关**最后**那一条请求：卡片上“回答了这个请求 / 失败”与实线都只讲它。
   *
   * 之前按“所有近期请求里最后一次尝试”来算，于是一条旧请求的“回答了这个请求”会和
   * 在途请求的“作答中…”并排出现，看着像同一次路由同时用了两张卡（上游页面不会这样）。
   */
  const focus = useMemo(() => focusTrip(view.trips), [view.trips])

  /** 连线状态由数据决定，不逐帧改 DOM（CSS 负责流动）。 */
  const wiring = useMemo(() => computeWiring(view), [view])

  const activeAgents = useMemo(() => {
    const set = new Set<number>()
    for (const trip of view.trips) if (!trip.done) set.add(trip.agentIndex)
    return set
  }, [view.trips])

  const liveCount = useMemo(() => view.trips.filter((trip) => !trip.done).length, [view.trips])

  // ---- 逐帧动画：光点 --------------------------------------------------------
  const dotRefs = useRef(new Map<number, SVGCircleElement>())
  /** 每条请求的“表演时间轴”（事件驱动，见 ./motion.ts 的 advanceDot）。 */
  const dotStatesRef = useRef(new Map<number, ReturnType<typeof advanceDot>>())
  /** 已经离开数据窗口、但动画还没播完的请求：一个点代表一条请求，不许中途删掉。 */
  const ghostsRef = useRef(new Map<number, GhostTrip>())
  /** 上一帧数据里的请求（用在被挤出窗口时留一份给 ghost）。 */
  const knownRef = useRef(new Map<number, KnownTrip>())
  const [ghostVersion, bumpGhosts] = useReducer((value: number) => value + 1, 0)
  /** 连线元素：点还在飞的时候，要把它的线保持在亮起/实线状态。 */
  const agentWireRefs = useRef(new Map<number, SVGPathElement>())
  const seatWireRefs = useRef(new Map<number, SVGPathElement>())
  /** 最近一次渲染算出的“静态”连线状态（没有动画叠加时的样子）。 */
  const wiringRef = useRef(wiring)
  wiringRef.current = wiring
  /** 当前的智能体列：幽灵只按稳定键找线，不按旧视图里的列位置。 */
  const agentsRef = useRef(view.agents)
  agentsRef.current = view.agents
  /**
   * 已经离开数据窗口、但动画还没播完的请求。
   *
   * 数据窗口最多 10 条、最多 4 个智能体，新请求会把旧的挤出去；可旧请求的小点可能
   * 还在回程路上。一个点代表一条请求，所以在它播完之前要留在舞台上（见 renderFrame）。
   */
  const ghostTrips = useMemo(
    () => [...ghostsRef.current.values()].map((ghost) => ghost.trip),
    // ghostVersion 变化时重新取；view.trips 变化时同步逻辑在下面的 effect 里。
    [ghostVersion, view.trips],
  )
  const dotTrips = useMemo(() => [...view.trips, ...ghostTrips], [view.trips, ghostTrips])

  useEffect(() => {
    // 幽灵的数据不会再更新：离开窗口时还在途的尝试要在这里收尾，否则点会永远停在
    // 账号旁边（见 ./ghosts.ts）。智能体已经不在舞台上的请求直接不留。
    const changed = syncGhosts(
      knownRef.current,
      ghostsRef.current,
      view.trips,
      (trip) => view.agents[trip.agentIndex]?.key ?? null,
      Date.now() + clockRef.current,
    )
    if (changed) bumpGhosts()
  }, [view.trips])

  /** 最新请求的候选优先级：座号 -> 第几顺位（1 起）。 */
  const rankBySeat = useMemo(() => {
    const ranks = new Map<number, number>()
    focus?.prioritySeatIndexes?.forEach((seatIndex, order) => {
      // -1 是“这个候选没进舞台”的占位：它仍占着顺位号，只是没有卡片可标。
      if (seatIndex < 0) return
      if (!ranks.has(seatIndex)) ranks.set(seatIndex, order + 1)
    })
    return ranks
  }, [focus])

  const layoutRef = useRef(layout)
  const tripsRef = useRef(view.trips)
  const clockRef = useRef(clockOffset)
  layoutRef.current = layout
  tripsRef.current = view.trips
  clockRef.current = clockOffset

  useEffect(() => {
    /**
     * 这条请求此刻的“表演版”：事件驱动的动画时间轴（见 ./motion.ts 的 advanceDot）。
     * 回答一完成就排上返程，但返程仍按正常时长播放——不补播、不快进。
     */
    const animatedTripFor = (trip: TripView, nowMs: number): TripView => {
      const state = advanceDot(dotStatesRef.current.get(trip.routeId), trip, nowMs)
      dotStatesRef.current.set(trip.routeId, state)
      return dotTrip(state, trip)
    }

    /** 画一个光点，并把这一帧的时间轴描述返回给连线的处理逻辑。 */
    const paint = (trip: TripView, nowMs: number): TripFrame => {
      const frame = frameForTrip(trip, nowMs)
      const dot = dotRefs.current.get(trip.routeId)
      if (!dot) return frame
      if (!frame.visible) {
        dot.setAttribute('visibility', 'hidden')
        return frame
      }
      const point = pointForFrame(frame, layoutRef.current, trip.agentIndex)
      const returning = frame.phase === 'back' || frame.phase === 'home'
      const failed = returning && trip.attempts[frame.attemptIndex]?.ok === false
      dot.setAttribute('cx', point.x.toFixed(2))
      dot.setAttribute('cy', point.y.toFixed(2))
      dot.setAttribute('visibility', 'visible')
      dot.setAttribute('data-held', frame.phase === 'held' ? 'true' : 'false')
      dot.setAttribute('data-return', returning ? 'true' : 'false')
      dot.setAttribute('data-failed', failed ? 'true' : 'false')
      return frame
    }

    /**
     * 光点还在飞的时候，它走过的线要一直亮着。
     *
     * 请求一结束、又有新请求接手时，静态状态会立刻把旧线降回灰色虚线——可小点
     * 还在回程路上，线先没了就成了“点不在路径上”。这里按**动画时间轴**把这条
     * 线的状态抬回 lit/live，等小点飞完（frame.visible 变 false）再交还给静态状态。
     */
    const wireStateFor = (done: boolean): WireState => (done ? 'lit' : 'live')

    const mergeWire = (map: Map<number, WireState>, index: number, next: WireState): void => {
      const current = map.get(index)
      if (current === undefined || WIRE_RANK[next] > WIRE_RANK[current]) map.set(index, next)
    }

    const applyWires = (
      agentAnimated: Map<number, WireState>,
      seatAnimated: Map<number, WireState>,
    ): void => {
      const base = wiringRef.current
      const write = (element: SVGPathElement | undefined, state: WireState): void => {
        if (!element) return
        if (element.getAttribute('data-state') !== state) element.setAttribute('data-state', state)
      }
      for (let index = 0; index < base.agentStates.length; index += 1) {
        const baseState = base.agentStates[index] ?? 'idle'
        const animated = agentAnimated.get(index)
        write(
          agentWireRefs.current.get(index),
          animated === undefined ? baseState : mergeState(baseState, animated),
        )
      }
      for (let index = 0; index < base.seatStates.length; index += 1) {
        const baseState = base.seatStates[index] ?? 'rest'
        const animated = seatAnimated.get(index)
        write(
          seatWireRefs.current.get(index),
          animated === undefined ? baseState : mergeState(baseState, animated),
        )
      }
    }

    /** 清理：离开画面的请求不再保留它的动画状态。 */
    const prune = (trips: Array<TripView>): void => {
      if (dotStatesRef.current.size <= trips.length) return
      const present = new Set(trips.map((trip) => trip.routeId))
      for (const routeId of dotStatesRef.current.keys()) {
        if (!present.has(routeId)) dotStatesRef.current.delete(routeId)
      }
    }

    /** 一张画面对：每个点在哪儿 + 每根线该亮成什么。 */
    const renderFrame = (nowMs: number): void => {
      const agents = new Map<number, WireState>()
      const seats = new Map<number, WireState>()
      let ghostsChanged = expireGhosts(ghostsRef.current, nowMs)
      // 幽灵的 agentIndex 是旧视图里的列位置，不能直接拿来点线：按稳定键查当前位置。
      const agentIndexByKey = new Map(
        agentsRef.current.map((agent, index) => [agent.key, index] as const),
      )
      // 数据窗口里 + 已经离开、但动画还没播完的请求：一个点代表一条请求。
      const trips: Array<TripView> = [...tripsRef.current]
      const agentIndexOf = new Map<number, number>()
      for (const trip of trips) agentIndexOf.set(trip.routeId, trip.agentIndex)
      for (const ghost of ghostsRef.current.values()) {
        // 数据已经把它交还回来了（同步 effect 还没跑）：别画两遍。
        if (agentIndexOf.has(ghost.trip.routeId)) continue
        const index = agentIndexByKey.get(ghost.agentKey)
        trips.push(ghost.trip)
        agentIndexOf.set(ghost.trip.routeId, index ?? -1)
      }
      for (const trip of trips) {
        const animated = animatedTripFor(trip, nowMs)
        const frame = paint(animated, nowMs)
        if (!frame.visible) {
          // 播完（或本来就没有动画）的 ghost 交还；数据窗口里的请求由数据决定去留。
          if (ghostsRef.current.delete(trip.routeId)) ghostsChanged = true
          continue
        }
        const state = wireStateFor(trip.done)
        const agentIndex = agentIndexOf.get(trip.routeId) ?? trip.agentIndex
        // 智能体已经不在舞台上（-1）：没有可以点亮的线，别点到别人身上。
        if (agentIndex >= 0) mergeWire(agents, agentIndex, state)
        for (const attempt of trip.attempts) {
          if (attempt.seatIndex < 0) continue
          mergeWire(seats, attempt.seatIndex, state)
        }
      }
      applyWires(agents, seats)
      prune(trips)
      if (ghostsChanged) bumpGhosts()
    }

    if (reduced) {
      renderFrame(Date.now() + clockRef.current)
      return
    }

    let handle = 0
    const tick = () => {
      renderFrame(Date.now() + clockRef.current)
      handle = requestAnimationFrame(tick)
    }
    handle = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(handle)
  }, [reduced, layout])

  /** 同一个渠道（provider）的候选卡片归成一组：外面一个方框括起来并标注渠道名。 */
  const seatGroups = useMemo(() => {
    const runs: Array<{ key: string; label: string; from: number; to: number }> = []
    view.seats.forEach((seat, index) => {
      const last = runs[runs.length - 1]
      if (last !== undefined && last.key === seat.provider) {
        last.to = index
      } else {
        runs.push({ key: seat.provider, label: seat.name, from: index, to: index })
      }
    })
    return runs
  }, [view.seats])

  const seats = view.seats
  const agents = view.agents

  return (
    <div ref={containerRef} className="overflow-hidden">
      {/* 窄屏整体等比缩到容器宽度，不出现横向滚动；宽屏 scale = 1。 */}
      <div style={{ height: stageHeight * scale }}>
        <div
          data-slot="routing-stage"
          role="img"
          aria-label={`请求路径舞台：${agents.length} 个智能体、${seats.length} 个候选位置、${liveCount} 条在途请求`}
          className="relative"
          style={{
            height: stageHeight,
            width: stageWidth,
            transform: scale < 1 ? `scale(${scale})` : undefined,
            transformOrigin: 'top left',
          }}
        >
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full"
          viewBox={`0 0 ${Math.max(layout.width, 1)} ${Math.max(layout.height, 1)}`}
          preserveAspectRatio="none"
        >
          {agents.map((agent, index) => {
            const box = layout.agents[index]
            if (!box) return null
            return (
              <path
                key={`aw-${agent.key}`}
                ref={(element) => {
                  if (element) agentWireRefs.current.set(index, element)
                  else agentWireRefs.current.delete(index)
                }}
                className="route-wire"
                data-state={wiring.agentStates[index] ?? 'idle'}
                d={layout.agentWire(index).d}
                style={{ '--agent': agent.hue } as CSSProperties}
              />
            )
          })}
          {seats.map((seat, index) => {
            const box = layout.seats[index]
            if (!box) return null
            const hue = agentHueForSeat(view, seat.key, hueOfAgent)
            return (
              <path
                key={`sw-${seat.key}`}
                ref={(element) => {
                  if (element) seatWireRefs.current.set(index, element)
                  else seatWireRefs.current.delete(index)
                }}
                className="route-wire"
                data-state={wiring.seatStates[index] ?? 'rest'}
                d={layout.seatWire(index).d}
                style={hue ? ({ '--agent': hue } as CSSProperties) : undefined}
              />
            )
          })}
        </svg>

        {/* 光点画在连线之上、节点卡片之下：穿过网关时被卡片挡住，不会浮在卡片上。 */}
        <svg
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 size-full"
          viewBox={`0 0 ${Math.max(layout.width, 1)} ${Math.max(layout.height, 1)}`}
          preserveAspectRatio="none"
        >
          {dotTrips.map((trip) => {
            const hue = view.agents[trip.agentIndex]?.hue ?? 'currentColor'
            return (
              <g key={`trip-${trip.routeId}`} style={{ '--agent': hue } as CSSProperties}>
                <circle
                  ref={(element) => {
                    if (element) dotRefs.current.set(trip.routeId, element)
                    else dotRefs.current.delete(trip.routeId)
                  }}
                  className="route-pkt"
                  data-route={trip.routeId}
                  r={4.5}
                  visibility="hidden"
                />
              </g>
            )
          })}
        </svg>

        {/* 渠道分组框：同一个 provider 的候选卡片用一条框括起来，左上角标渠道名。 */}
        {seatGroups.map((group) => {
          const first = layout.seats[group.from]
          const last = layout.seats[group.to]
          if (first === undefined || last === undefined) return null
          const count = group.to - group.from + 1
          return (
            <div
              key={`seat-group-${group.key}`}
              data-slot="seat-group"
              className="pointer-events-none absolute rounded-xl border border-border/60"
              style={{
                left: first.x - GROUP_PAD,
                top: first.y - GROUP_PAD,
                width: first.width + GROUP_PAD * 2,
                height: last.y + last.height - first.y + GROUP_PAD * 2,
              }}
            >
              <span className="bg-card text-muted-foreground absolute -top-2 left-2 max-w-[calc(100%-12px)] truncate rounded px-1 text-[10px] leading-4">
                {group.label}
                {count > 1 ? ` · ${count} 个账号` : ''}
              </span>
            </div>
          )
        })}

        {agents.map((agent, index) => {
          const box = layout.agents[index]
          if (!box) return null
          const model = latestModelForAgent(view, agent.key)
          return (
            <AgentNode
              key={`agent-${agent.key}`}
              box={box}
              agent={agent}
              model={model}
              active={activeAgents.has(index)}
              masked={masked}
              compact={compact}
            />
          )
        })}

        <HubNode
          box={layout.hub}
          enabled={connected && view.mine}
          count={liveCount}
          compact={compact}
        />

        {seats.map((seat, index) => {
          const box = layout.seats[index]
          if (!box) return null
          const status = seatStatus(focus, index, wiring.heldSeats.has(index))
          return (
            <SeatNode
              key={`seat-${seat.key}`}
              box={box}
              seat={seat}
              state={wiring.seatStates[index] ?? 'rest'}
              hue={agentHueForSeat(view, seat.key, hueOfAgent)}
              held={wiring.heldSeats.has(index)}
              tone={status?.tone ?? 'idle'}
              status={status?.label ?? null}
              rank={rankBySeat.get(index) ?? null}
              nowMs={nowMs}
              masked={masked}
              compact={compact}
            />
          )
        })}
        </div>
      </div>
    </div>
  )
}

/**
 * 一张候选卡片此刻的“路由状态”，措辞对齐上游页面：
 * 回答中… / 回答了这个请求 / 失败原因；这张卡这次没被用到就返回 null，
 * 由卡片改显示额度行（上游也是这么做的：一张卡只有一句状态）。
 */
function seatStatus(
  trip: TripView | null,
  seatIndex: number,
  held: boolean,
): { label: string; tone: SeatTone } | null {
  if (held) return { label: '回答中…', tone: 'live' }
  if (!trip) return null
  // 同一张卡可能被重试过两次：取这条请求里对它的最后一次尝试。
  const attempt = [...trip.attempts].reverse().find((entry) => entry.seatIndex === seatIndex)
  if (!attempt) return null
  if (!attempt.done) {
    // 数据打架（整条请求已经结束、这次尝试却没标完成）：按整条请求的结果收尾，
    // 别让“回答中…”永远钉在卡片上（时间轴早已按结束处理）。
    if (trip.done) {
      return trip.ok
        ? { label: '回答了这个请求', tone: 'ok' }
        : { label: trip.status === null ? '失败' : `${trip.status} · 失败`, tone: 'fail' }
    }
    return { label: '回答中…', tone: 'live' }
  }
  if (attempt.ok) {
    // 不显示耗时：卡片只讲“发生了什么”，秒数不写在状态里。
    return { label: '回答了这个请求', tone: 'ok' }
  }
  return { label: `${attempt.status ?? '失败'} · ${attempt.fail ?? '失败'}`, tone: 'fail' }
}

/** 某张座位卡当前归哪个智能体的颜色：取最近一条用到它的在途/刚结束请求。 */
function agentHueForSeat(
  view: RoutingView,
  seatKey: string,
  hueOfAgent: Map<number, string>,
): string | null {
  let best: { hue: string; at: number } | null = null
  for (const trip of view.trips) {
    const used = trip.attempts.some((attempt) => view.seats[attempt.seatIndex]?.key === seatKey)
    if (!used) continue
    const hue = hueOfAgent.get(trip.agentIndex)
    if (!hue) continue
    if (!best || trip.startedAt >= best.at) best = { hue, at: trip.startedAt }
  }
  return best?.hue ?? null
}

/** 智能体节点副标题：它最近一条请求的模型。 */
function latestModelForAgent(view: RoutingView, agentKey: string): string | null {
  const index = view.agents.findIndex((agent) => agent.key === agentKey)
  if (index < 0) return null
  let model: string | null = null
  let at = -Infinity
  for (const trip of view.trips) {
    if (trip.agentIndex !== index) continue
    if (trip.startedAt >= at) {
      at = trip.startedAt
      model = trip.model
    }
  }
  return model
}

function boxStyle(box: Box): CSSProperties {
  return {
    position: 'absolute',
    left: box.x,
    top: box.y,
    width: box.width,
    height: box.height,
  }
}

/** 左侧：发起请求的智能体。 */
export function AgentNode(props: NodeProps & {
  agent: AgentView
  model: string | null
  active: boolean
  /** 客户端名字默认打码：账户与客户端在页面上都只剩 ***。 */
  masked?: boolean
  /** 窄屏：卡片列让出宽度，这里只剩一行小字。 */
  compact?: boolean
}) {
  const { box, agent, model, active, masked = true, compact = false } = props
  // 窄屏用去了厂商前缀的短名；宽屏放得下，照上游原样显示。
  const modelLabel = model === null ? null : compact ? compactModelLabel(model) : bareModel(model)
  return (
    <div
      data-slot="agent-node"
      data-active={active ? 'true' : 'false'}
      className={cn(
        'flex flex-col items-center justify-center rounded-xl border bg-card text-center transition-colors duration-300',
        compact ? 'gap-0 px-1' : 'gap-0.5 px-2',
        active ? 'border-foreground/40 shadow-sm' : 'border-border',
      )}
      style={boxStyle(box)}
    >
      <span
        aria-hidden="true"
        className={cn('rounded-full', compact ? 'mb-0 size-1.5' : 'mb-0.5 size-1.5')}
        style={{ backgroundColor: agent.hue }}
      />
      <b
        title={masked ? undefined : agent.label}
        className={cn(
          'max-w-full truncate font-semibold',
          compact ? 'text-[10px] leading-4' : 'text-xs',
          masked && 'blur-[2.5px] select-none',
        )}
      >
        {agent.label}
      </b>
      <small
        title={model ?? undefined}
        className={cn(
          'max-w-full truncate text-muted-foreground',
          compact ? 'text-[9px] leading-3' : 'text-[10px]',
        )}
      >
        {modelLabel ?? '空闲'}
      </small>
    </div>
  )
}

/** 中间：把请求分发出去的网关，和上游页面一样给出“已启用/待命”的状态。 */
export function HubNode(props: NodeProps & { enabled: boolean; count: number; compact?: boolean }) {
  const { box, enabled, count, compact = false } = props
  return (
    <div
      data-slot="hub-node"
      data-enabled={enabled ? 'true' : 'false'}
      className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-foreground/30 bg-card text-center shadow-sm"
      style={boxStyle(box)}
    >
      <Waypoints aria-hidden="true" className={compact ? 'size-3.5 text-foreground' : 'size-5 text-foreground'} />
      <b className={compact ? 'text-[10px] leading-4 font-semibold' : 'text-xs font-semibold'}>网关</b>
      {compact ? (
        // 窄屏网关只有 46px 宽，塞不下“已启用”三个字：状态收成一个圆点，
        // 具体文案留给 title / 舞台的 aria-label。
        <span
          aria-hidden="true"
          title={enabled ? '已启用' : '待命'}
          className={cn(
            'size-1.5 rounded-full',
            enabled ? 'bg-success' : 'bg-muted-foreground/50',
          )}
        />
      ) : (
        <>
          <span
            className={cn(
              'rounded-full px-2 py-px text-[10px] font-medium',
              enabled ? 'bg-foreground text-background' : 'bg-muted text-muted-foreground',
            )}
          >
            {enabled ? '已启用' : '待命'}
          </span>
          <small className="text-[10px] text-muted-foreground tabular">
            {count > 0 ? `${count} 条在途` : '没有在途'}
          </small>
        </>
      )}
    </div>
  )
}

/**
 * 一张候选卡片此刻的额度说明：账号看“已用 X% · N 天后重置”，
 * 只有 Key 才看“最近 X token”（上游按发给它的 token 数给 Key 排序）。
 */
function allowanceLine(seat: SeatView, nowMs: number): string | null {
  if (seat.kind === 'key') {
    const tokens = tokensLabel(seat.tokens)
    if (tokens) return `最近 ${tokens}`
  }
  const used = usedPercentLabel(seat.usedPercent)
  if (!used) return null
  const reset = resetLabel(seat.renews[0], nowMs)
  return reset ? `${used} · ${reset}` : used
}

/** 右侧：一次请求可能落到的候选位置（provider、它的 key 或账号）。 */
export function SeatNode(props: NodeProps & {
  seat: SeatView
  state: 'idle' | 'live' | 'lit' | 'rest'
  hue: string | null
  held: boolean
  tone: SeatTone
  /** 这次路由对它做了什么：回答中… / 回答了这个请求 / 失败；没用到时为 null。 */
  status: string | null
  /** 在最新那条请求的候选顺序里排第几（1 起）；没排上就不显示。 */
  rank: number | null
  /** 服务端时钟（毫秒）；0 表示还没挂载，不画相对时间。 */
  nowMs: number
  masked?: boolean
  /** 窄屏卡片：方案标签挪到第一行，模型与额度各占一行。 */
  compact?: boolean
}) {
  const {
    box,
    seat,
    state,
    hue,
    held,
    tone,
    status,
    rank,
    nowMs,
    masked = true,
    compact = false,
  } = props
  // 账号身份在服务端就已经换成等字数星号；渠道名是明文（分组标题要看得出渠道）。
  const identity = seat.who ?? seat.name
  const blurIdentity = masked && seat.who !== null
  const allowance = allowanceLine(seat, nowMs)
  const statusText = status ?? allowance ?? (seat.fallback ? '兜底模型' : '')

  const rankBadge =
    rank === null ? null : (
      <span
        aria-label={`本次路由第 ${rank} 个尝试`}
        title={`本次路由第 ${rank} 个尝试（列顺序跟随账号在该 provider 里的固定次序）`}
        className="shrink-0 rounded-full border border-border px-1 text-[9px] leading-4 text-muted-foreground tabular"
      >
        {rank}
      </span>
    )
  const identityText = (
    <b
      title={blurIdentity ? undefined : identity}
      className={cn(
        'min-w-0 flex-1 truncate text-xs font-medium',
        blurIdentity && 'blur-[2.5px] select-none',
      )}
    >
      {identity}
    </b>
  )
  const planChip =
    seat.plan === null ? null : (
      <span
        title={seat.plan}
        className={cn(
          'min-w-0 shrink-0 truncate rounded border border-border px-1 text-[9px] leading-4 text-muted-foreground',
          // 窄屏那张卡把标签放在第一行：身份是星号，可以让它多让出一点宽度。
          compact ? 'max-w-[62%]' : 'max-w-[45%]',
        )}
      >
        {seat.plan}
      </span>
    )
  const statusClass = cn(
    'min-w-0 truncate text-[10px] tabular',
    status === null && 'text-muted-foreground',
    tone === 'ok' && 'text-success',
    tone === 'fail' && 'text-destructive',
    tone === 'live' && 'text-foreground',
    tone === 'idle' && 'text-muted-foreground',
  )
  const statusTitle = seat.renews[0] ? `额度窗口重置于 ${seat.renews[0]}` : undefined

  return (
    <div
      data-slot="seat-node"
      data-seat={seat.key}
      data-state={state}
      data-held={held ? 'true' : 'false'}
      data-tone={tone}
      data-identity={masked ? 'masked' : 'revealed'}
      className={cn(
        'flex flex-col justify-center gap-0.5 rounded-lg border bg-card transition-colors duration-300',
        compact ? 'px-2 pt-1.5 pb-2.5' : 'px-2.5 pt-1.5 pb-2.5',
        state === 'rest' && 'border-dashed opacity-70',
        state === 'live' && 'border-foreground/40',
      )}
      style={{
        ...boxStyle(box),
        ...(hue ? ({ '--agent': hue } as CSSProperties) : null),
        // “正在被回答”只换边框颜色，不加粗、不加光圈：边框还是 1px，视觉上不跳。
        ...(held && hue ? { borderColor: hue } : null),
      }}
    >
      <div className="flex min-w-0 items-baseline gap-1.5">
        {rankBadge}
        {identityText}
        {/* 窄屏把方案标签挪到第一行：身份是打码星号，缩短它不丢信息，
            而“额度/状态”那句必须整句读得清。 */}
        {compact ? planChip : null}
      </div>
      {compact ? (
        <>
          <code
            title={seat.model}
            className="w-fit max-w-full min-w-0 truncate rounded bg-muted px-1 text-[10px] leading-4"
          >
            {seat.model}
          </code>
          <div title={statusTitle} className={cn(statusClass, 'leading-4')}>
            {statusText}
          </div>
        </>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
            {planChip}
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-1">{seat.model}</code>
          </div>
          <div title={statusTitle} className={statusClass}>
            {statusText}
          </div>
        </>
      )}
      {/* 额度条：回答中的卡片也要能看见额度。不贴卡片边，上下左右都留一点距离。 */}
      {seat.usedPercent === null ? null : (
        <div
          aria-hidden="true"
          className="bg-muted/80 absolute inset-x-2.5 bottom-1.5 h-[3px] overflow-hidden rounded-full"
        >
          <div
            className="bg-foreground/45 h-full rounded-full"
            style={{ width: `${Math.min(100, Math.max(0, seat.usedPercent))}%` }}
          />
        </div>
      )}
    </div>
  )
}
