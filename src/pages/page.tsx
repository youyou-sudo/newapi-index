/**
 * 首页 `/`：路由定义 + 页面全部局部 UI（单文件特性闭环）。
 *
 * 数据只有一条通路：loader 一次取回余额快照与轨迹种子，之后浏览器本地筛选；
 * 刷新由 `useDashboardRefresh` 走 `POST /feed/refresh` + `router.refresh()`。
 *
 * 区块顺序固定为 Types → Mutations → Route → Subcomponents，便于按锚点定位。
 */

import { defineRoute } from '@teyik0/furin'
import { useRouter } from '@teyik0/furin/link'
import { t } from 'elysia'
import { RefreshCw, ArrowUpRight, Clock3, Database, Sparkles, TriangleAlert, LayoutGrid, List, Search, CalendarClock, Layers, Users, ImageUp, Copy, Check, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useRef, useState, useMemo, type CSSProperties } from 'react'
import { Badge } from '~/components/ui/badge'
import { Button, buttonVariants } from '~/components/ui/button'
import { Card, CardContent, CardHeader } from '~/components/ui/card'
import { EmptyState } from '~/components/ui/empty-state'
import { Input } from '~/components/ui/input'
import { Progress } from '~/components/ui/progress'
import { CACHE_LABELS, STATUS_OPTIONS, kindLabel, renewLabel, resetLabel, windowLabel } from '~/features/dashboard/labels'
import { requestServerRefresh } from '~/features/dashboard/refresh-request'
import { LazySortSelect } from '~/features/dashboard/sort-select'
import { RoutingSection } from '~/features/routing/routing'
import { UploadRequestError, uploadTempImage } from '~/features/temp-image/upload-request'
import { buildDashboard, applyDashboardFilters } from '~/lib/balance/derive'
import { formatAge, formatDateTime, formatCountdown, formatNumber, formatPercent, formatQuotaNumber } from '~/lib/balance/format'
import { parseDashboardSearch, DEFAULT_SEARCH, type DashboardSearch } from '~/lib/balance/search'
import type { DashboardPayload, SourceInfo, DashboardSummary, AccountView, WindowView } from '~/lib/balance/types'
import { resolveNewApiDashboardHref, resolveSitePublicBase } from '~/lib/host-links'
import type { RoutingFeed } from '~/lib/routing/types'
import {
  UPLOAD_ACCEPT,
  UPLOAD_MAX_BYTES,
  UPLOAD_TTL_OPTIONS,
  UPLOAD_REJECTION_MESSAGES,
  formatUploadBytes,
  validateUploadCandidate,
  type TempImageUploadResult,
} from '~/lib/temp-image/upload'
import { cn } from '~/lib/utils'
import { loadBalanceSnapshot } from '~/server/balance.server'
import { loadRoutingSeed } from '~/server/routing.server'
import { tempImagePublicBase } from '~/server/temp-image.server'

// === Types ===

/** 工具栏「刷新」按钮要的状态与动作。 */
export interface DashboardRefresh {
  /** 上一次刷新是否失败（失败后按钮文案会变成「重试刷新」）。 */
  failed: boolean
  /** 点一次就算一次更新：强制重读上游 + 重跑 loader，并把 60 秒的节奏从头算起。 */
  refresh: () => Promise<void>
  refreshing: boolean
}

interface DashboardPageProps {
  dashboard: DashboardPayload
  search: DashboardSearch
  /** 路由轨迹的首屏快照（首页 loader 里和余额一起取，超时则 undefined）。 */
  routingSeed?: RoutingFeed
  /**
   * new-api 控制台入口。由首页 loader 在请求时从 VITE_NEWAPI_DASHBOARD_URL
   * 解析后随 props 下发：运行时读取，一次构建可以部署多份。
   */
  dashboardHref: string
  /**
   * 临时图床的对外下载 host（`TEMP_IMAGE_PUBLIC_BASE`）。由 loader 在请求时读取，
   * 只用于 API 文档里的示例 URL；真实 URL 由上传接口按同一份配置拼好返回。
   */
  uploadBase: string
  /**
   * 本面板自己的站点域名（`SITE_PUBLIC_BASE`）。由 loader 在请求时读取，只用于
   * 上传 API 文档里的 curl 示例；留空时显示占位符。
   */
  siteBase: string
}

interface DashboardHeroProps {
  source: SourceInfo
  generatedAt: string
  /** new-api 控制台入口；服务端在请求时解析，浏览器端不读环境变量。 */
  dashboardHref: string
}

interface DashboardToolbarProps {
  /** 本地搜索词：输入即筛，不发请求（见 DashboardPage）。 */
  query: string
  onQueryChange: (query: string) => void
  /** 展示筛选：本地状态，切换时不发请求（见 DashboardPage）。 */
  status: DashboardSearch['status']
  sort: DashboardSearch['sort']
  view: DashboardSearch['view']
  onFilterChange: (
    patch: Partial<Pick<DashboardSearch, 'status' | 'sort' | 'view'>>,
  ) => void
  onRefresh: () => void
  refreshing: boolean
  /** 上一次手动刷新失败：按钮文案换成「重试刷新」，仍保留当前数据。 */
  refreshFailed: boolean
}

interface SegmentedProps<T extends string> {
  label: string
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  onChange: (value: T) => void
}

interface ViewToggleProps {
  value: DashboardSearch['view']
  onChange: (value: DashboardSearch['view']) => void
}

interface RefreshButtonProps {
  failed: boolean
  onRefresh: () => void
  refreshing: boolean
}

interface SummaryStatsProps {
  summary: DashboardSummary
  generatedAt: string
  className?: string
}

interface StatTile {
  key: string
  icon: LucideIcon
  label: string
  value: string
  valueTitle: string
  valueClassName: string
  hint: string
  hintClassName?: string
  iconClassName?: string
}

interface AccountCardProps {
  account: AccountView
}

interface AccountIdentityProps {
  account: AccountView
  className?: string
}

interface AccountBalanceMetaProps {
  account: AccountView
  layout?: 'stacked' | 'inline'
  className?: string
}

interface AccountRowProps {
  account: AccountView
}

interface AccountWindowsProps {
  account: AccountView
  /**
   * 可见窗口上限。默认全部显示：额度窗口就是这个页面的全部信息，
   * 折成“另有 N 个未显示”只会把最重要的剩余额度藏起来。
   */
  max?: number
  compact?: boolean
}

/** 临时图床上传组件的状态与动作（见 `useTempImageUpload`）。 */
export interface TempImageUploadController {
  file: File | null
  ttlHours: number
  uploading: boolean
  /** 0–100；null 表示这一轮还没开始传。 */
  progress: number | null
  error: string | null
  /** 最近一次成功的结果；换文件时清空，避免旧 URL 和新文件对不上。 */
  result: TempImageUploadResult | null
  selectFile: (file: File | null) => void
  selectTtl: (hours: number) => void
  upload: () => void
}

/** 复制按钮的三态：还没点、复制成功、复制失败（宿主 iframe 可能禁掉剪贴板）。 */
type CopyState = 'idle' | 'copied' | 'failed'

// === Mutations ===

/** 长驻 iframe 标签页的更新节奏：每 60 秒一轮，和上游余额的 TTL（30 秒）错开设。 */
export const DASHBOARD_REFRESH_INTERVAL_MS = 60_000
/** 连续失败时的退避上限：上游挂掉时别每分钟打一次，但最多两分钟也要再试。 */
export const DASHBOARD_REFRESH_MAX_BACKOFF_MS = 120_000

function pageHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden
}

/**
 * 让长驻的 iframe 页面每 60 秒拿到一次新数据，并给工具栏「刷新」按钮提供入口。
 *
 * **自动更新**（每 60 秒一轮）由两步组成，缺一不可：
 *
 *   1. `POST /feed/refresh?reload=0` —— 清掉首页的 ISR 条目（不强制重读上游，
 *      余额快照仍受 `BALANCE_CACHE_TTL_SECONDS` 保护）；
 *   2. `router.refresh()` —— Furin 原地重跑 loader，不新增历史、不重置滚动，
 *      工具栏的本地搜索输入也不会丢。
 *
 * 为什么第 1 步不能省：首页是 ISR（`revalidate: 60`），`router.refresh()` 会命中
 * 已有的 ISR 条目，把**页面加载时那份快照**原样返回；即使条目已过期，furin 也是
 * “先把旧条目返回、后台再生成”，浏览器永远慢一轮。只调 `router.refresh()` 时
 * 页面每分钟都发了请求，显示的却是 1–2 分钟前的数据（Hero 的“N 分钟前更新”
 * 一直停在一分钟以上）。第 1 步让这次 loader 重跑变成一次真正的重新渲染。
 *
 * 另外，SPA 数据响应在 `src/server.ts` 里被改成 `no-store`：否则浏览器会按
 * `stale-while-revalidate` 把上一轮的 body 交给 fetch，慢一轮的问题只修一半。
 *
 * **手动刷新**（工具栏「刷新」）也算一次更新：它走同一个接口的强制模式（跳过 TTL
 * 重读上游），完成后把 60 秒的节奏从头算起——不会出现“刚点完刷新，5 秒后又自动
 * 刷一次”的观感。
 *
 * 数据仍然只有一条通路（路由 loader）：这里不取数，只让服务端缓存失效，
 * 客户端新增的网络请求依旧只有 `/feed/routing`（取数）与 `POST /feed/refresh`
 * （失效缓存，不搬运数据）两条。
 */
export function useDashboardRefresh(): DashboardRefresh {
  const router = useRouter()
  // 每次渲染同步最新的 router：effect 只跑一次，定时器里读到的必须是当前这次
  // 导航的 isNavigating / refresh，不能是挂载时闭包里的旧值。
  const routerRef = useRef(router)
  routerRef.current = router

  const [refreshing, setRefreshing] = useState(false)
  const [failed, setFailed] = useState(false)
  // 连点保护：一次刷新没结束前忽略后续点击（也避免两次 revalidate 叠在一起）。
  const busy = useRef(false)
  const mounted = useRef(true)
  // 由下方 effect 提供：把自动更新的节奏复位成“从现在起满一个间隔”。
  const restartCadence = useRef<() => void>(() => undefined)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let backoffMs = 0
    // 上次尝试刷新（即“数据可能还是新的”）的时刻：挂载时 loader 刚跑过，从此刻算。
    let lastAttemptAt = Date.now()

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
    }

    const schedule = (delayMs: number) => {
      clearTimer()
      if (cancelled) return
      timer = setTimeout(tick, Math.max(0, delayMs))
    }

    /** 下一次在“距上次尝试满一个间隔”时触发：一轮耗时不会把节奏越拖越长。 */
    const scheduleNextCycle = () => {
      schedule(DASHBOARD_REFRESH_INTERVAL_MS - (Date.now() - lastAttemptAt))
    }

    /**
     * 刷新一轮：先失效服务端 ISR 条目，再原地重跑 loader。
     *
     * 两步都成功才算这一轮成功；任何一步失败都按失败退避，页面继续显示旧内容
     * （刷新失败不是数据坏了）。
     */
    const refreshOnce = async (): Promise<void> => {
      await requestServerRefresh({ reloadUpstream: false })
      await routerRef.current.refresh()
    }

    function tick(): void {
      if (cancelled) return
      // 页面不可见时不浪费上游读取；回到前台由 visibilitychange 立即补一次。
      if (pageHidden()) {
        schedule(DASHBOARD_REFRESH_INTERVAL_MS)
        return
      }
      // 正在导航 / 已有 refresh 在跑：跳过这一轮，既不并发也不计入失败退避。
      // 从 ref 取当前导航的 router，effect 闭包里的那个可能还是挂载时的旧对象。
      if (routerRef.current.isNavigating) {
        schedule(DASHBOARD_REFRESH_INTERVAL_MS)
        return
      }

      lastAttemptAt = Date.now()
      refreshOnce()
        .then(() => {
          if (cancelled) return
          backoffMs = 0
          scheduleNextCycle()
        })
        .catch(() => {
          if (cancelled) return
          // 失败不是页面数据坏了：保留旧内容，只把下一次拉取推远一点。
          backoffMs =
            backoffMs === 0
              ? DASHBOARD_REFRESH_INTERVAL_MS * 2
              : Math.min(DASHBOARD_REFRESH_MAX_BACKOFF_MS, backoffMs * 2)
          lastAttemptAt = Date.now()
          schedule(backoffMs)
        })
    }

    /** 手动刷新完成后调用：把它当成刚发生过的一次更新，重置 60 秒节奏。 */
    restartCadence.current = () => {
      if (cancelled) return
      lastAttemptAt = Date.now()
      backoffMs = 0
      scheduleNextCycle()
    }

    const onVisibilityChange = () => {
      if (pageHidden()) return
      const elapsed = Date.now() - lastAttemptAt
      if (elapsed >= DASHBOARD_REFRESH_INTERVAL_MS) {
        clearTimer()
        tick()
        return
      }
      // 后台期间挂起的定时器可能还很远：对齐到“距上次尝试满一个间隔”，既不重复
      // 刷新，也不让刚回到前台的页面白等一轮。
      schedule(DASHBOARD_REFRESH_INTERVAL_MS - elapsed)
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    // 首次渲染的数据就是新的，所以第一轮等满一个间隔，不在挂载时额外打一次。
    schedule(DASHBOARD_REFRESH_INTERVAL_MS)

    return () => {
      cancelled = true
      clearTimer()
      restartCadence.current = () => undefined
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
    }
  }, [])

  const refresh = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    if (mounted.current) {
      setRefreshing(true)
      setFailed(false)
    }
    try {
      // 手动刷新 = 立刻要最新数据：跳过余额 TTL 强制重读上游，再清 ISR 重跑 loader。
      await requestServerRefresh({ reloadUpstream: true })
      await routerRef.current.refresh()
      // 点一次也算一次更新：把自动更新的节奏从头算起。
      restartCadence.current()
    } catch {
      // 上游/网络失败：保留旧内容，不弹错误页，按钮提示可以重试。
      if (mounted.current) setFailed(true)
    } finally {
      busy.current = false
      if (mounted.current) setRefreshing(false)
    }
  }, [])

  return { failed, refresh, refreshing }
}

/** Whole seconds between a target ISO timestamp and a server-side base time. */
export function secondsBetween(
  targetIso: string | null,
  baseIso: string,
): number | null {
  if (!targetIso) return null
  const target = Date.parse(targetIso)
  const base = Date.parse(baseIso)
  if (Number.isNaN(target) || Number.isNaN(base)) return null
  return Math.max(0, Math.round((target - base) / 1000))
}

/**
 * 数据快照年龄的实时版本：首帧用服务端算好的 age（SSR/hydration 一致），
 * 挂载后按 fetchedAt 与本机时钟每秒重算。
 *
 * 不能像倒计时代码那样从挂载时刻往后累加：ISR 的 HTML 可能是在 60 秒前生成的，
 * 页面现在才被打开；只有 Date.now() - fetchedAt 才能反映真正的数据年龄。
 */
export function useLiveAge(
  fetchedAt: string | null,
  initialSeconds: number | null,
): number | null {
  const [seconds, setSeconds] = useState(initialSeconds)

  useEffect(() => {
    const fetchedMs = fetchedAt ? Date.parse(fetchedAt) : Number.NaN
    if (!Number.isFinite(fetchedMs)) {
      setSeconds(null)
      return
    }
    const tick = () =>
      setSeconds(Math.max(0, Math.floor((Date.now() - fetchedMs) / 1000)))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [fetchedAt, initialSeconds])

  return seconds
}

/**
 * Counts down from a server-computed number of seconds. The first render uses
 * the server value so hydration stays consistent; after mount the deadline is
 * anchored to the local clock and refreshed once per second.
 */
export function useLiveCountdown(initialSeconds: number | null): number | null {
  const [seconds, setSeconds] = useState(initialSeconds)

  useEffect(() => {
    if (initialSeconds === null) {
      setSeconds(null)
      return
    }
    const deadline = Date.now() + initialSeconds * 1000
    const tick = () =>
      setSeconds(Math.max(0, Math.round((deadline - Date.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [initialSeconds])

  return seconds
}

/**
 * 临时图床的上传状态机：选文件 → 选档位 → 上传 → 出可复制 URL。
 *
 * 全是浏览器本地状态；唯一的网络动作是 `upload()` 里的一次 `POST /feed/upload`
 * （走 `uploadTempImage`，用 XHR 才能拿到上传进度）。服务端返回的 `expiresAt`
 * 原样展示，不在前端自己算过期时间。
 */
export function useTempImageUpload(): TempImageUploadController {
  const [file, setFile] = useState<File | null>(null)
  const [ttlHours, setTtlHours] = useState(UPLOAD_TTL_OPTIONS[0]?.hours ?? 3)
  const [uploading, setUploading] = useState(false)
  const [progress, setProgress] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<TempImageUploadResult | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const selectFile = useCallback((next: File | null) => {
    setFile(next)
    // 换文件就把上一张的 URL 清掉：留着一个不相干的地址比空着更容易误复制。
    setResult(null)
    setProgress(null)
    setError(null)
    if (!next) return
    const rejection = validateUploadCandidate({ mime: next.type, size: next.size })
    if (rejection) setError(UPLOAD_REJECTION_MESSAGES[rejection])
  }, [])

  const selectTtl = useCallback((hours: number) => {
    setTtlHours(hours)
  }, [])

  const upload = useCallback(async () => {
    if (!file || uploading) return
    const rejection = validateUploadCandidate({ mime: file.type, size: file.size })
    if (rejection) {
      setError(UPLOAD_REJECTION_MESSAGES[rejection])
      return
    }

    setUploading(true)
    setProgress(0)
    setError(null)
    setResult(null)

    try {
      const uploaded = await uploadTempImage({
        file,
        ttlHours,
        onProgress: (percent) => {
          if (mounted.current) setProgress(percent)
        },
      })
      if (!mounted.current) return
      setResult(uploaded)
      setProgress(100)
    } catch (failure) {
      if (!mounted.current) return
      setError(
        failure instanceof UploadRequestError || failure instanceof Error
          ? failure.message
          : '上传失败，请重试。',
      )
      setProgress(null)
    } finally {
      if (mounted.current) setUploading(false)
    }
  }, [file, ttlHours, uploading])

  return { file, ttlHours, uploading, progress, error, result, selectFile, selectTtl, upload }
}

// === Route ===

/**
 * 首页。
 *
 * - `mode: "isr", revalidate: 60`：公开数据（余额快照 + 轨迹种子）按 URL（含
 *   query）缓存 60 秒，CDN 与进程内缓存语义一致；SSR 的 no-store 拿不到缓存头。
 * - query schema 只做“这是不是字符串”的把关：长度、枚举、非法值回落全部交给
 *   `parseDashboardSearch()`，服务端 / 浏览器 / 测试只有一套归一化规则。
 * - loader 一次取回全部账户；搜索和筛选都在浏览器里做，URL 的 `q` 只是首屏初值
 *   （分享链接 / 禁用 JS 的 GET 提交也照此渲染）。路由轨迹用 800ms 预算的种子，
 *   超时就先渲染骨架，浏览器轮询会补上。
 */
export const route = defineRoute('/')
  .config({
    mode: 'isr',
    revalidate: 60,
    query: t.Object({
      q: t.Optional(t.String()),
      status: t.Optional(t.String()),
      sort: t.Optional(t.String()),
      view: t.Optional(t.String()),
    }),
  })
  .loader(async ({ log }) => {
    const [snapshot, routing] = await Promise.all([
      loadBalanceSnapshot(),
      loadRoutingSeed(800),
    ])
    const now = Date.now()
    const dashboard = buildDashboard(
      snapshot,
      now,
      // 本机调试时账户身份未打码（snapshot.source.revealed），页面照实显示；
      // 生产构建里这里恒为 false，server 端已经把身份抹成 ***。
      { reveal: snapshot.source.revealed },
    )
    // Furin 0.9 的结构化日志：ISR 渲染的 wide event 带上这次快照的来源与缓存命中。
    log.set({
      dashboard: {
        accounts: dashboard.summary.accountCount,
        source: snapshot.source.mode,
        cache: snapshot.source.cache,
        routingSeed: Boolean(routing),
      },
    })
    // 控制台入口在请求时从进程环境读取：同一份构建可以部署多份，各自指向
    // 不同的 new-api，不需要重新打包。
    return {
      dashboard,
      routing,
      dashboardHref: resolveNewApiDashboardHref(),
      uploadBase: tempImagePublicBase(),
      siteBase: resolveSitePublicBase(),
    }
  })
  .head(({ dashboard }) => ({
    meta: [{ title: `余额面板 · ${dashboard.summary.accountCount} 个账户` }],
  }))
  .page(({ dashboard, routing, dashboardHref, uploadBase, siteBase, query }) => (
    <DashboardPage
      dashboard={dashboard}
      search={parseDashboardSearch({ ...query })}
      routingSeed={routing}
      dashboardHref={dashboardHref}
      uploadBase={uploadBase}
      siteBase={siteBase}
    />
  ))

// === Subcomponents ===

function describeEmptyResult(search: DashboardSearch): string {
  if (search.q) {
    return `没有找到与“${search.q}”匹配的账户，试试更短的关键词或清空搜索。`
  }
  if (search.status === 'error') {
    return '当前所有账户都读取正常，没有需要处理的异常。'
  }
  if (search.status === 'ok') {
    return '当前没有状态正常的账户，请检查异常账户的报错信息。'
  }
  return '数据源还没有返回任何账户，请稍后刷新页面重试。'
}

/**
 * 账户列表的主体。
 *
 * 数据流是纯 props：loader 一次取回全部账户，搜索词（q）、状态、排序、视图全是
 * **浏览器本地状态**，由 `applyDashboardFilters()` 套在同一份 payload 上——输入
 * 搜索词或切换筛选都不会产生任何请求，清空搜索就立刻回到完整列表。
 *
 * URL 里的 q/status/sort/view 只是初值（分享链接、前进后退、禁用 JS 的表单提交），
 * 用户在本页操作时只改本地状态、不写回 URL，避免一次输入就触发一次该 URL 的 ISR
 * 数据请求。
 */
export function DashboardPage(props: DashboardPageProps) {
  const { dashboard, search } = props

  // 长驻 iframe 标签页不会自己重新请求：页面是 ISR 缓存，只有主动 refresh 才能
  // 看到新数据。每 60 秒自动更新一轮；工具栏「刷新」按钮也算一次更新（强制重读
  // 上游 + 把节奏从头算起）。refresh 是原地重载，筛选/滚动/本地搜索输入都由组件
  // 状态保留。
  const refresh = useDashboardRefresh()

  // 展示筛选与搜索词的本地状态。URL 只是初值：外部导航（前进后退、分享链接、
  // 无 JS 的表单提交）会把它同步进来，用户在本页操作则只更新这里。
  const [query, setQuery] = useState(search.q)
  const [status, setStatus] = useState<DashboardSearch['status']>(search.status)
  const [sort, setSort] = useState<DashboardSearch['sort']>(search.sort)
  const [view, setView] = useState<DashboardSearch['view']>(search.view)

  useEffect(() => {
    setQuery(search.q)
    setStatus(search.status)
    setSort(search.sort)
    setView(search.view)
  }, [search.q, search.status, search.sort, search.view])

  const filters = useMemo<DashboardSearch>(
    () => ({ q: query, status, sort, view }),
    [query, status, sort, view],
  )

  // The staggered fade-in is interaction-only: first paint and hydration stay
  // still (hero copy already owns the entry animation), then every filter
  // switch replays it. The signature is compared by value because the router
  // may hand us a fresh object reference for unchanged state.
  const searchSignature = JSON.stringify([query, status, sort, view])
  const hydrated = useRef(false)
  const previousSearch = useRef(searchSignature)
  const [reveal, setReveal] = useState(false)

  useEffect(() => {
    hydrated.current = true
  }, [])

  if (hydrated.current && previousSearch.current !== searchSignature) {
    previousSearch.current = searchSignature
    if (!reveal) setReveal(true)
  }

  // Search, status and sorting are derived from the data the loader already
  // returned; they are plain string operations, never a new request.
  const accounts = useMemo(
    () => applyDashboardFilters(dashboard.accounts, filters),
    [dashboard.accounts, filters],
  )

  const errorCount = accounts.filter(
    (account) => account.status === 'error',
  ).length
  const okCount = accounts.length - errorCount
  const highUsageCount = accounts.filter(
    (account) => (account.usagePercent ?? -1) >= 80,
  ).length

  let accountSummary = `显示 ${accounts.length} / ${dashboard.totalAccounts} 个账户`
  if (accounts.length > 0) {
    if (okCount > 0) accountSummary += ` · 正常 ${okCount}`
    if (errorCount > 0) accountSummary += ` · 异常 ${errorCount}`
    if (highUsageCount > 0) accountSummary += ` · 高用量 ${highUsageCount}`
  }

  const isGrid = view === 'grid'

  // 清除筛选：全部是本地状态（列表本来就有全量数据），不发请求也不改 URL。
  const resetFilters = () => {
    setQuery(DEFAULT_SEARCH.q)
    setStatus(DEFAULT_SEARCH.status)
    setSort(DEFAULT_SEARCH.sort)
    setView(DEFAULT_SEARCH.view)
  }

  return (
    <div
      data-ssr-dashboard=""
      className="mx-auto w-full max-w-6xl px-4 pt-6 pb-16 sm:px-6 sm:pt-8"
    >
      <DashboardHero
        source={dashboard.source}
        generatedAt={dashboard.generatedAt}
        dashboardHref={props.dashboardHref}
      />

      <div className="flex flex-wrap items-end justify-between gap-3 p-3">
        <div>
          <h2
            id="accounts-heading"
            className="text-base font-semibold tracking-tight"
          >
            魔力
          </h2>
          <p
            data-filtered-count=""
            className="text-muted-foreground mt-0.5 text-xs"
          >
            {accountSummary}
          </p>
        </div>
        {/* 状态行保留占位：筛选是本地计算，这里不再有“正在更新列表”的中间态。 */}
        <p
          role="status"
          aria-live="polite"
          className="text-muted-foreground flex min-h-4 items-center gap-1.5 text-[11px]"
        />
      </div>

      <section aria-labelledby="accounts-heading">
        <div className="bg-card ring-foreground/10 overflow-hidden rounded-2xl text-sm ring-1">
          <DashboardToolbar
            query={query}
            onQueryChange={setQuery}
            status={status}
            sort={sort}
            view={view}
            onFilterChange={(patch) => {
              if (patch.status !== undefined) setStatus(patch.status)
              if (patch.sort !== undefined) setSort(patch.sort)
              if (patch.view !== undefined) setView(patch.view)
            }}
            onRefresh={() => {
              void refresh.refresh()
            }}
            refreshing={refresh.refreshing}
            refreshFailed={refresh.failed}
          />

          {accounts.length === 0 ? (
            <div className="p-3 sm:p-4">
              <EmptyState
                className="border-0 bg-transparent"
                title="没有符合条件的账户"
                description={describeEmptyResult(filters)}
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={resetFilters}
                  >
                    <RefreshCw className="size-3.5" aria-hidden="true" />
                    清除筛选
                  </Button>
                }
              />
            </div>
          ) : (
            <div
              // Remounting on every filter switch replays the staggered fade-in
              // even when the same accounts come back in a new order.
              key={`${sort}-${status}-${view}`}
              className={cn(
                'transition-opacity duration-200',
                reveal && 'list-stagger',
                isGrid
                  ? 'grid gap-3 p-3 sm:grid-cols-2 sm:p-4 lg:grid-cols-3'
                  : 'divide-border/70 flex flex-col divide-y',
              )}
            >
              {accounts.map((account) =>
                isGrid ? (
                  <AccountCard key={account.id} account={account} />
                ) : (
                  <AccountRow key={account.id} account={account} />
                ),
              )}
            </div>
          )}
        </div>
      </section>

      <RoutingSection seed={props.routingSeed} />

      <section className="mt-12" aria-labelledby="usage-heading">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2
              id="usage-heading"
              className="text-base font-semibold tracking-tight"
            >
              用量概览
            </h2>
            <p className="text-muted-foreground mt-0.5 text-xs">
              按全部账户汇总额度窗口与重置时间。
            </p>
          </div>
        </div>
        <SummaryStats
          className="mt-4"
          summary={dashboard.summary}
          generatedAt={dashboard.generatedAt}
        />
      </section>

      <TempImageUploader />

      <UploadApiDocs publicBase={props.uploadBase} siteBase={props.siteBase} />
    </div>
  )
}

// I have nothing but my burger and I want nothing more

// 标题与文案逐条进场：起步延迟 + 每行递增的错峰，配合 .rise-in 使用。
const RISE_START_MS = 80
const RISE_STEP_MS = 80

function rise(order: number): CSSProperties {
  return { animationDelay: `${RISE_START_MS + order * RISE_STEP_MS}ms` }
}

export function DashboardHero(props: DashboardHeroProps) {
  const isFixture = props.source.mode === 'fixture'
  // age 的首帧用服务端快照算（SSR/hydration 一致），挂载后按 fetchedAt 与本机
  // 时钟每秒重算；刷新一次（ISR 再生成或 router.refresh）会按新的 fetchedAt 重置。
  // cache 状态只是“生成那一刻”的快照，不适合直接当实时标签。
  const ageSeconds = useLiveAge(
    props.source.fetchedAt,
    secondsBetween(props.generatedAt, props.source.fetchedAt),
  )
  const ageLabel = formatAge(ageSeconds)
  const cacheLabel = CACHE_LABELS[props.source.cache]
  // hit/miss 是生成时的诊断信息，放进 title；只有 fixture / 上游失败需要常驻提示。
  const showCacheState =
    props.source.cache === 'fixture' || props.source.cache === 'stale'

  return (
    <header className="relative mx-auto max-w-3xl text-center">
      <h1
        className="rise-in mt-6 font-serif text-3xl leading-[1.35] font-semibold tracking-tight text-balance sm:text-5xl sm:leading-[1.3]"
        style={rise(0)}
      >
        今晚也来找忧忧玩嘛？
      </h1>

      <div className="mx-auto mt-8 max-w-2xl text-left sm:mt-10">
        <p
          className="rise-in font-serif text-lg leading-relaxed text-foreground/90 sm:text-xl"
          style={rise(1)}
        >
          欢迎来到忧忧的小窝。
        </p>

        <div className="text-muted-foreground mt-5 space-y-4 text-sm leading-7 sm:text-[15px] sm:leading-8">
          <p className="rise-in" style={rise(2)}>
            模型和算力都准备好啦，想要什么就进来挑吧。
          </p>
          <p className="rise-in" style={rise(3)}>
            诶嘿，不用这么拘谨嘛，忧忧又不会吃掉你……大概？
          </p>
        </div>

        <p
          className="rise-in border-primary/25 bg-primary/[0.06] mt-7 rounded-2xl border px-4 py-3.5 text-center text-sm font-semibold tracking-wide sm:text-[15px]"
          style={rise(4)}
        >
          乖，过来一点。让我看看你想要什么？
        </p>

        <p
          className="rise-in text-muted-foreground mt-4 text-center text-sm"
          style={rise(5)}
        >
          契约已备好，就等你啦。
        </p>

        <div className="rise-in mt-5 flex justify-center" style={rise(6)}>
          {/* 面板嵌在 new-api 的 iframe 里，target="_top" 让宿主整页跳到控制台。 */}
          <a
            href={props.dashboardHref}
            target="_top"
            data-hero-cta=""
            className={cn(
              buttonVariants({ size: 'lg' }),
              'h-10 px-5 text-[15px]',
            )}
          >
            唔……就决定是你啦！
            <ArrowUpRight className="size-4" aria-hidden="true" />
          </a>
        </div>
      </div>

      <div className="text-muted-foreground mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-2 text-xs">
        <Badge variant={isFixture ? 'warning' : 'success'} className="gap-1.5">
          <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
          {isFixture ? '示例数据' : '实时数据'}
        </Badge>
        {showCacheState ? (
          <span className="inline-flex items-center gap-1.5">
            <Database className="size-3.5" aria-hidden="true" />
            {cacheLabel}
          </span>
        ) : null}
        <span className="bg-border h-3 w-px" aria-hidden="true" />
        {/* 生成时写死的 cache 状态会被 ISR 缓存页一直展示，于是“已重新拉取”
            看起来永远不变；改成每秒重算的数据年龄，刷新后归零，用户能直接看出
            页面到底有没有更新。cache 原文保留在 title 里供排查。 */}
        <span
          className="inline-flex items-center gap-1.5"
          title={`${cacheLabel} · 数据读取于 ${formatDateTime(props.source.fetchedAt)} · 页面生成于 ${formatDateTime(props.generatedAt)}`}
        >
          <Clock3 className="size-3.5" aria-hidden="true" />
          {ageLabel}
        </span>
        <span className="bg-border h-3 w-px" aria-hidden="true" />
        <span
          className="inline-flex items-center gap-1.5"
          title={`页面生成于 ${formatDateTime(props.generatedAt)}`}
        >
          读取于 {formatDateTime(props.source.fetchedAt)}
        </span>
      </div>

      {props.source.warning ? (
        <div
          role="note"
          className="border-warning/40 bg-warning/10 mx-auto mt-6 flex w-full max-w-2xl items-start gap-3 rounded-xl border px-4 py-3 text-left"
        >
          <TriangleAlert
            className="text-warning mt-0.5 size-4 shrink-0"
            aria-hidden="true"
          />
          <div className="min-w-0">
            <p className="text-sm font-medium">数据源提示</p>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              {props.source.warning}
            </p>
          </div>
        </div>
      ) : null}
    </header>
  )
}

function Segmented<T extends string>(props: SegmentedProps<T>) {
  return (
    <div
      role="group"
      aria-label={props.label}
      className="border-border/70 bg-muted/60 inline-flex items-center gap-0.5 rounded-full border p-0.5"
    >
      {props.options.map((option) => {
        const active = option.value === props.value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => props.onChange(option.value)}
            className={cn(
              'h-7 rounded-full px-2.5 text-xs font-medium whitespace-nowrap transition-colors',
              active
                ? 'bg-background text-foreground ring-border/70 shadow-sm ring-1'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function ViewToggle(props: ViewToggleProps) {
  // 顺序跟默认值对齐：列表是默认视图，所以排在最左（分段控件的第一个即默认）。
  const options = [
    { value: 'list', label: '列表视图', icon: List },
    { value: 'grid', label: '网格视图', icon: LayoutGrid },
  ] as const

  return (
    <div
      role="group"
      aria-label="布局方式"
      className="border-border/70 bg-muted/60 inline-flex items-center gap-0.5 rounded-full border p-0.5"
    >
      {options.map((option) => {
        const active = option.value === props.value
        const Icon = option.icon
        return (
          <button
            key={option.value}
            type="button"
            aria-label={option.label}
            aria-pressed={active}
            title={option.label}
            onClick={() => props.onChange(option.value)}
            className={cn(
              'inline-flex size-7 items-center justify-center rounded-full transition-colors',
              active
                ? 'bg-background text-foreground ring-border/70 shadow-sm ring-1'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon className="size-3.5" aria-hidden="true" />
          </button>
        )
      })}
    </div>
  )
}

/**
 * 手动刷新：让服务端强制重读上游并清掉 ISR 条目，然后原地重跑 loader。
 * 这样长开的 iframe 不用整页刷新就能越过 60 秒的 ISR 缓存。
 */
function RefreshButton(props: RefreshButtonProps) {
  let label = '刷新'
  if (props.refreshing) label = '刷新中'
  else if (props.failed) label = '重试刷新'

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn('h-8 gap-1.5', props.failed && 'text-destructive')}
      onClick={props.onRefresh}
      disabled={props.refreshing}
      aria-busy={props.refreshing}
      title={
        props.failed
          ? '上次刷新失败，点击重试（仍保留当前数据）'
          : '立即刷新数据（跳过 60 秒缓存）'
      }
    >
      <RefreshCw
        className={cn('size-3.5', props.refreshing && 'animate-spin')}
        aria-hidden="true"
      />
      {label}
    </Button>
  )
}

export function DashboardToolbar(props: DashboardToolbarProps) {
  return (
    <section aria-label="筛选账户">
      <div className="border-border/70 flex flex-col gap-3 border-b p-3 sm:p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <form
            role="search"
            action="/"
            method="get"
            data-server-search=""
            className="w-full lg:max-w-sm"
            onSubmit={(event) => {
              // 有 JS 时列表已经随输入筛好，提交只是禁用 JS 时的 GET 回退。
              event.preventDefault()
            }}
          >
            <input type="hidden" name="status" value={props.status} />
            <input type="hidden" name="sort" value={props.sort} />
            <input type="hidden" name="view" value={props.view} />
            <label htmlFor="dashboard-search" className="sr-only">
              搜索账户
            </label>
            <div className="relative">
              <Search
                className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2"
                aria-hidden="true"
              />
              <Input
                id="dashboard-search"
                name="q"
                type="search"
                value={props.query}
                maxLength={64}
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="search"
                placeholder="搜索账户、提供方或套餐"
                className="h-9 pr-16 pl-8"
                onChange={(event) => props.onQueryChange(event.target.value)}
              />
              <button
                type="submit"
                className="text-muted-foreground hover:text-foreground absolute top-1/2 right-2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-[11px] transition-colors"
              >
                搜索
              </button>
            </div>
          </form>

          <div className="flex flex-wrap items-center gap-2 lg:ml-auto">
            {/* 状态/排序/视图都是纯展示筛选：数据来自“全部”的那一份 payload，
                切换只改本地状态，绝不重新请求路由数据。 */}
            <Segmented
              label="账户状态"
              value={props.status}
              options={STATUS_OPTIONS}
              onChange={(status) => props.onFilterChange({ status })}
            />
            {/* Radix Select 由空闲/意图预取加载，首屏渲染的是同款按钮。 */}
            <LazySortSelect
              value={props.sort}
              onValueChange={(sort) => props.onFilterChange({ sort })}
            />
            <span className="bg-border hidden h-5 w-px sm:block" aria-hidden="true" />
            <ViewToggle
              value={props.view}
              onChange={(view) => props.onFilterChange({ view })}
            />
            <span className="bg-border hidden h-5 w-px sm:block" aria-hidden="true" />
            <RefreshButton
              failed={props.refreshFailed}
              onRefresh={props.onRefresh}
              refreshing={props.refreshing}
            />
          </div>
        </div>
      </div>
    </section>
  )
}

export function SummaryStats(props: SummaryStatsProps) {
  const summary = props.summary
  const resetSeconds = useLiveCountdown(
    secondsBetween(summary.nextResetAt, props.generatedAt),
  )

  let resetHint = '暂无即将重置的窗口'
  if (summary.nextResetAt) {
    resetHint =
      resetSeconds !== null && resetSeconds > 0
        ? `剩余 ${formatCountdown(resetSeconds)}`
        : '即将重置'
  }

  const tiles: Array<StatTile> = [
    {
      key: 'accounts',
      icon: Users,
      label: '魔力',
      value: formatNumber(summary.accountCount),
      valueTitle: `${summary.accountCount} 个账户`,
      valueClassName: 'text-xl sm:text-2xl',
      hint:
        summary.errorCount > 0
          ? `${summary.providerCount} 个提供方 · ${summary.errorCount} 个读取异常`
          : `${summary.providerCount} 个提供方`,
      hintClassName: summary.errorCount > 0 ? 'text-destructive' : undefined,
    },
    {
      key: 'windows',
      icon: Layers,
      label: '额度窗口',
      value: formatNumber(summary.windowCount),
      valueTitle: `${summary.windowCount} 个额度窗口`,
      valueClassName: 'text-xl sm:text-2xl',
      hint:
        summary.warningCount > 0
          ? `${summary.warningCount} 个账户用量偏高`
          : '所有账户用量处于健康区间',
      iconClassName:
        summary.warningCount > 0 ? 'bg-warning/10 text-warning' : undefined,
    },
    {
      key: 'reset',
      icon: CalendarClock,
      label: '最近重置',
      value: summary.nextResetAt ? formatDateTime(summary.nextResetAt) : '—',
      valueTitle: summary.nextResetAt
        ? formatDateTime(summary.nextResetAt)
        : '暂无重置时间',
      valueClassName: 'text-base leading-snug sm:text-lg',
      hint: resetHint,
    },
  ]

  return (
    <div
      className={cn(
        'grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3',
        props.className,
      )}
    >
      {tiles.map((tile) => {
        const Icon = tile.icon
        return (
          <Card key={tile.key} className="gap-0 py-0">
            <CardContent className="flex h-full flex-col gap-3 px-4 py-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground text-[11px] font-medium tracking-wide">
                  {tile.label}
                </span>
                <span
                  className={cn(
                    'bg-primary/10 text-primary flex size-7 items-center justify-center rounded-lg',
                    tile.iconClassName,
                  )}
                >
                  <Icon className="size-3.5" aria-hidden="true" />
                </span>
              </div>
              <p
                className={cn(
                  'tabular font-semibold tracking-tight',
                  tile.valueClassName,
                )}
                title={tile.valueTitle}
              >
                {tile.value}
              </p>
              <p
                className={cn(
                  'text-muted-foreground text-[11px] leading-snug',
                  tile.hintClassName,
                )}
              >
                {tile.hint}
              </p>
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}

/**
 * Grid variant: identity, quota windows and balance metadata.
 *
 * 卡片高度由同一行的最高卡片决定（grid + h-full），所以元信息紧跟在额度窗口
 * 后面、不留 `mt-auto`：短账户（只有 1 个窗口、没有余额）的空白落在卡片底部，
 * 而不是在“窗口”和“余额”之间挖一个洞，看起来像少渲染了一段。
 */
export function AccountCard(props: AccountCardProps) {
  const account = props.account

  return (
    <div
      data-account-card=""
      data-account-item=""
      data-reveal-item=""
      className="bg-card ring-border/70 hover:ring-foreground/25 flex h-full flex-col gap-0 overflow-hidden rounded-xl py-0 ring-1 transition-shadow hover:shadow-sm"
    >
      <CardHeader className="px-4 pt-4 pb-0">
        <AccountIdentity account={account} />
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-3 px-4 pt-3.5 pb-4">
        {/* 所有额度窗口都要显示：被折叠掉的那一个往往正是剩余最多的 token 额度。 */}
        <AccountWindows account={account} />
        <AccountBalanceMeta account={account} />
      </CardContent>
    </div>
  )
}

function StatusBadge(props: { status: AccountView['status'] }) {
  const ok = props.status === 'ok'
  return (
    <Badge variant={ok ? 'success' : 'destructive'} className="shrink-0">
      {ok ? '正常' : '异常'}
    </Badge>
  )
}

/** Name, plan, user/kind metadata and the read status of an account. */
export function AccountIdentity(props: AccountIdentityProps) {
  const account = props.account
  // The identifier line is fully redacted (equal-length asterisks); no kind,
  // prefix or suffix remains. 星号统一交给高斯模糊，看起来只是“这里有名字”。
  const meta = account.user ?? kindLabel(account.kind)
  const maskedUser = account.user !== null && /^\*+$/.test(account.user)

  return (
    <div className={cn('min-w-0 flex-1', props.className)}>
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <p className="truncate text-sm font-semibold" title={account.name}>
              {account.name}
            </p>
            {account.plan ? (
              <Badge variant="secondary" className="shrink-0">
                {account.plan}
              </Badge>
            ) : null}
          </div>
          <p
            className={cn(
              'text-muted-foreground mt-0.5 truncate text-xs',
              maskedUser && 'blur-[2.5px] select-none',
            )}
            title={maskedUser ? undefined : meta}
          >
            {meta}
          </p>
          {account.readAt ? (
            <p className="text-muted-foreground mt-1 flex items-center gap-1 text-[11px]">
              <Clock3 className="size-3 shrink-0" aria-hidden="true" />
              数据更新于
              <time
                dateTime={account.readAt}
                className="tabular text-foreground/80"
              >
                {formatDateTime(account.readAt)}
              </time>
            </p>
          ) : null}
        </div>
        <StatusBadge status={account.status} />
      </div>
      {account.error ? (
        <p
          role="alert"
          className="border-destructive/25 bg-destructive/5 text-destructive mt-2.5 rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed"
        >
          {account.error}
        </p>
      ) : null}
    </div>
  )
}

/** Balance / valid-until / renewal metadata, only when the API reports it. */
export function AccountBalanceMeta(props: AccountBalanceMetaProps) {
  const entries = [
    // 只有余额的账户把余额显示在窗口位置（见 AccountWindows），这里不重复。
    props.account.balance && !props.account.balanceOnly
      ? { label: '余额', value: props.account.balance }
      : null,
    props.account.until
      ? { label: '有效期至', value: formatDateTime(props.account.until) }
      : null,
    props.account.renew
      ? { label: '续费', value: renewLabel(props.account.renew) }
      : null,
  ].filter((entry): entry is { label: string; value: string } => entry !== null)

  if (entries.length === 0) return null

  if (props.layout === 'inline') {
    return (
      <dl className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
        {entries.map((entry) => (
          <div key={entry.label} className="flex items-baseline gap-1">
            <dt>{entry.label}</dt>
            <dd className="tabular text-foreground/80">{entry.value}</dd>
          </div>
        ))}
      </dl>
    )
  }

  return (
    <dl
      className={cn(
        'border-border/70 grid grid-cols-2 gap-x-3 gap-y-2 border-t pt-3 text-xs',
        props.className,
      )}
    >
      {entries.map((entry) => (
        <div key={entry.label} className="min-w-0">
          <dt className="text-muted-foreground text-[11px]">{entry.label}</dt>
          <dd className="tabular mt-0.5 truncate" title={entry.value}>
            {entry.value}
          </dd>
        </div>
      ))}
    </dl>
  )
}

/** Compact list variant for scanning many accounts at once. */
export function AccountRow(props: AccountRowProps) {
  const account = props.account
  const hasMeta = Boolean(
    (account.balance !== null && !account.balanceOnly) ||
      account.until ||
      account.renew,
  )

  return (
    <div
      data-account-row=""
      data-account-item=""
      data-reveal-item=""
      className="hover:bg-muted/40 transition-colors"
    >
      <div className="flex flex-col gap-4 px-4 py-4 lg:flex-row lg:items-center lg:gap-6">
        <div className="min-w-0 lg:w-80 lg:shrink-0">
          <AccountIdentity account={account} />
          {hasMeta ? (
            <div className="mt-2">
              <AccountBalanceMeta account={account} layout="inline" />
            </div>
          ) : null}
        </div>

        <div className="border-border/70 min-w-0 flex-1 lg:border-l lg:pl-6">
          <AccountWindows account={account} compact />
        </div>
      </div>
    </div>
  )
}

function resetTextFor(window: WindowView, countdown: number | null): string {
  if (countdown === null) return '无重置时间'
  if (countdown <= 0) return window.resetKind === 'expires' ? '已到期' : '等待重置'
  const verb = resetLabel(window.resetKind)
  return `${formatCountdown(countdown)}后${verb}`
}

function WindowRow(props: { window: WindowView }) {
  const window = props.window
  const countdown = useLiveCountdown(window.resetInSeconds)
  const percent = window.percent
  const label = windowLabel(window.name)
  // 只有 share 窗口有“已用 / 总量”；钱包、纯文字与无限额度都不画进度条，
  // 与上游额度卡片的 quotaNoShare 一致。
  const share = window.mode === 'share' && percent !== null
  // 钱包的“本期已用”只有上游真的给了 spent 时才出现，不拿 0 补一行。
  const spentText =
    window.mode === 'balance' && window.spent !== null
      ? `本期已用 ${formatQuotaNumber(window.spent)}${window.unit ? ` ${window.unit}` : ''}`
      : null

  return (
    <li className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-3">
        <span
          className="text-muted-foreground min-w-0 truncate text-xs"
          title={props.window.name}
        >
          {label}
        </span>
        <span
          className="tabular shrink-0 text-xs font-medium"
          title={window.display}
        >
          {window.display}
        </span>
      </div>
      {share ? (
        <Progress
          value={percent}
          label={`${label} 已用 ${formatPercent(percent)}`}
        />
      ) : null}
      {share ? (
        <div className="text-muted-foreground flex items-center justify-between gap-3 text-[11px]">
          <span className="tabular min-w-0 truncate">
            已用 {formatPercent(percent)}
            {window.remaining !== null && window.remaining > 0 ? (
              // 单位已经在上一行的“已用 / 总量”里出现过一次，这里不重复，
              // 否则一行会挤成“剩 1,286 credits”这种半截换行。
              <span className="text-muted-foreground/70">
                {' '}
                · 剩 {formatQuotaNumber(window.remaining)}
              </span>
            ) : null}
          </span>
          <span
            className={cn(
              'tabular shrink-0',
              countdown !== null && countdown <= 3600 && 'text-destructive',
            )}
          >
            {resetTextFor(window, countdown)}
          </span>
        </div>
      ) : spentText !== null || countdown !== null ? (
        <div className="text-muted-foreground flex items-center justify-between gap-3 text-[11px]">
          <span className="tabular min-w-0 truncate">{spentText}</span>
          {countdown !== null ? (
            <span
              className={cn(
                'tabular shrink-0',
                countdown <= 3600 && 'text-destructive',
              )}
            >
              {resetTextFor(window, countdown)}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

/** Quota windows for one account, capped at `max` with a count of the rest. */
export function AccountWindows(props: AccountWindowsProps) {
  const account = props.account

  if (account.windows.length === 0) {
    // 中转站这类账户只有一条钱包余额（上游的 kind: balance 卡片）：
    // 余额就是这张卡的主读数，不能再说“暂未返回额度窗口”。
    if (account.balanceOnly) {
      return (
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-muted-foreground text-xs">可用余额</span>
          <span
            className="tabular text-sm font-medium"
            title={account.balance ?? undefined}
          >
            {account.balance}
          </span>
        </div>
      )
    }
    return <p className="text-muted-foreground text-xs">该账户暂未返回额度窗口。</p>
  }

  const visible =
    props.max === undefined ? account.windows : account.windows.slice(0, props.max)
  const hidden = account.windows.length - visible.length

  return (
    <div>
      <ul
        className={cn(
          // 列表视图把窗口排成两列；不加竖分隔线——换行后的第二行会在第一列
          // 也画出一条线，看起来像多了一个空列。
          props.compact ? 'grid gap-3 sm:grid-cols-2 sm:gap-x-8' : 'space-y-3',
        )}
      >
        {visible.map((window, index) => (
          <WindowRow key={`${window.name}-${index}`} window={window} />
        ))}
      </ul>
      {hidden > 0 ? (
        <p className="text-muted-foreground mt-2 text-[11px]">
          另有 {hidden} 个额度窗口未显示。
        </p>
      ) : null}
    </div>
  )
}

/**
 * 复制文本：先试 `navigator.clipboard`，失败再退回 `execCommand('copy')`。
 *
 * 页面在 new-api 的 sandbox iframe 里是 opaque origin，`clipboard-write` 权限可能
 * 直接被拒；退路要把文本塞进一个临时 textarea 再选中，这是沙箱里唯一稳定的写法。
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 继续走 execCommand 的退路。
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    document.body.removeChild(area)
    return copied
  } catch {
    return false
  }
}

/**
 * 页面最下方的临时图床：选图 → 选档位（3 / 12 / 24 / 68 小时）→ 上传 → 可复制 URL。
 *
 * 过期由服务端每 3 小时一轮的清理任务负责，这里只展示服务端返回的 `expiresAt`；
 * 上传动作本身是 `useTempImageUpload` 里的一次 `POST /feed/upload`。
 */
export function TempImageUploader() {
  const controller = useTempImageUpload()
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (copyState === 'idle') return
    const timer = window.setTimeout(() => setCopyState('idle'), 2_000)
    return () => window.clearTimeout(timer)
  }, [copyState])

  const copyUrl = () => {
    if (!controller.result) return
    void copyText(controller.result.url).then((copied) => {
      setCopyState(copied ? 'copied' : 'failed')
    })
  }

  const result = controller.result

  return (
    <section className="mt-12" aria-labelledby="temp-upload-heading" data-temp-uploader="">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2
            id="temp-upload-heading"
            className="text-base font-semibold tracking-tight"
          >
            临时图床
          </h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            上传一张图片，拿到一个到点自动失效的直链。
          </p>
        </div>
        <Badge variant="secondary">≤ {UPLOAD_MAX_BYTES / 1024 / 1024} MB</Badge>
      </div>

      <Card className="mt-4">
        <CardContent className="space-y-4 pt-4">
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={inputRef}
              id="temp-image-file"
              type="file"
              accept={UPLOAD_ACCEPT}
              className="sr-only"
              disabled={controller.uploading}
              onChange={(event) => {
                controller.selectFile(event.currentTarget.files?.[0] ?? null)
                // 允许重复选择同一个文件（否则换回同一张图不会触发 change）。
                event.currentTarget.value = ''
              }}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => inputRef.current?.click()}
              disabled={controller.uploading}
            >
              <ImageUp className="size-3.5" aria-hidden="true" />
              选择图片
            </Button>
            <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
              {controller.file
                ? `${controller.file.name} · ${formatUploadBytes(controller.file.size)}`
                : 'JPG / PNG / WebP / GIF / AVIF'}
            </span>
          </div>

          <div
            role="group"
            aria-label="有效期"
            className="flex flex-wrap items-center gap-1.5"
          >
            {UPLOAD_TTL_OPTIONS.map((option) => {
              const selected = controller.ttlHours === option.hours
              return (
                <button
                  key={option.hours}
                  type="button"
                  aria-pressed={selected}
                  disabled={controller.uploading}
                  onClick={() => controller.selectTtl(option.hours)}
                  className={cn(
                    'h-7 rounded-md border px-2.5 text-[0.8rem] transition-colors disabled:opacity-50',
                    selected
                      ? 'border-primary/40 bg-primary/10 text-foreground font-medium'
                      : 'border-border text-muted-foreground hover:bg-muted',
                  )}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              onClick={controller.upload}
              disabled={!controller.file || controller.uploading}
            >
              {controller.uploading ? '上传中…' : '上传'}
            </Button>
            {controller.uploading && controller.progress !== null ? (
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Progress
                  value={controller.progress}
                  label="上传进度"
                  className="max-w-48"
                />
                <span className="tabular text-muted-foreground text-[11px]">
                  {controller.progress}%
                </span>
              </div>
            ) : null}
          </div>

          {controller.error ? (
            <p
              role="alert"
              className="border-destructive/25 bg-destructive/5 text-destructive rounded-lg border px-2.5 py-1.5 text-xs leading-relaxed"
            >
              {controller.error}
            </p>
          ) : null}

          {result ? (
            <div
              data-temp-upload-result=""
              className="border-border/70 bg-muted/30 rounded-xl border p-3"
            >
              <p className="text-muted-foreground text-[11px]">
                {formatDateTime(result.expiresAt)} 过期 · {result.width}×
                {result.height} · {formatUploadBytes(result.size)}
                {result.deduped ? ' · 同一张图已存在' : ''}
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Input
                  readOnly
                  value={result.url}
                  aria-label="图片下载地址"
                  className="font-mono text-xs"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button type="button" variant="outline" onClick={copyUrl}>
                  {copyState === 'copied' ? (
                    <>
                      <Check className="size-3.5" aria-hidden="true" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy className="size-3.5" aria-hidden="true" />
                      复制
                    </>
                  )}
                </Button>
              </div>
              {copyState === 'failed' ? (
                <p role="alert" className="text-muted-foreground mt-1.5 text-[11px]">
                  复制被浏览器拦下了，请手动选中上面的地址。
                </p>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </section>
  )
}

/** 文档里的字段说明：接口只有两个字段，写全比写“见代码”有用。 */
const UPLOAD_API_FIELDS: ReadonlyArray<{ name: string; type: string; required: string; desc: string }> = [
  { name: 'file', type: 'File', required: '必填', desc: '图片文件（JPG / PNG / WebP / GIF / AVIF），≤ 20 MB' },
  { name: 'ttl', type: 'string', required: '必填', desc: '有效期档位：3 / 12 / 24 / 68（小时）' },
]

const UPLOAD_API_RESPONSE = (publicBase: string): string => `{
  "ok": true,
  "url": "${publicBase}/2026/12/01/<hash>.png",
  "key": "2026/12/01/<hash>.png",
  "hash": "<32 位十六进制内容哈希>",
  "format": "png",
  "size": 184320,
  "width": 1024,
  "height": 768,
  "ttlHours": 24,
  "createdAt": "2026-12-01T08:24:19.000Z",
  "expiresAt": "2026-12-02T08:24:19.000Z",
  "deduped": false
}`

/**
 * API 文档：一段能直接抄的 curl + 字段表 + 失败状态码，不做多语言/分组。
 *
 * 示例 URL 里的 host 来自 `TEMP_IMAGE_PUBLIC_BASE`（loader 读环境变量后传进来），
 * 换外链域名时文档跟着变，不需要改代码；curl 的请求地址来自 `SITE_PUBLIC_BASE`，
 * 没配就用占位符，不写死任何域名。
 */
export function UploadApiDocs(props: { publicBase: string; siteBase: string }) {
  // 没配 host 时上传接口本身是 503，这里用占位符而不是任何写死的域名。
  const publicBase = props.publicBase || 'https://<外链 host>'
  const siteBase = props.siteBase || 'https://<本站域名>'
  return (
    <section className="mt-12" aria-labelledby="upload-api-heading" data-upload-api-docs="">
      <div>
        <h2
          id="upload-api-heading"
          className="text-base font-semibold tracking-tight"
        >
          上传 API
        </h2>
        <p className="text-muted-foreground mt-0.5 text-xs">
          一个 multipart 接口，成功即返回直链；
        </p>
      </div>

      <Card className="mt-4">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="success">POST</Badge>
            <code className="font-mono text-sm">/feed/upload</code>
            <span className="text-muted-foreground text-xs">Content-Type: multipart/form-data</span>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <dl className="divide-border/70 border-border/70 divide-y overflow-hidden rounded-xl border">
            {UPLOAD_API_FIELDS.map((field) => (
              <div
                key={field.name}
                className="grid gap-1 px-3 py-2 sm:grid-cols-[8rem_10rem_1fr] sm:items-baseline sm:gap-3"
              >
                <dt className="font-mono text-xs">{field.name}</dt>
                <dd className="text-muted-foreground text-[11px]">
                  {field.type} · {field.required}
                </dd>
                <dd className="text-muted-foreground text-xs">{field.desc}</dd>
              </div>
            ))}
          </dl>

          <div>
            <p className="text-muted-foreground mb-1.5 text-[11px]">请求示例</p>
            <pre className="bg-muted/40 overflow-x-auto rounded-xl p-3 text-[11px] leading-relaxed">
              <code>{`curl -F "file=@cat.png" -F "ttl=24" \\
  ${siteBase}/feed/upload`}</code>
            </pre>
          </div>

          <div>
            <p className="text-muted-foreground mb-1.5 text-[11px]">响应示例</p>
            <pre className="bg-muted/40 overflow-x-auto rounded-xl p-3 text-[11px] leading-relaxed">
              <code>{UPLOAD_API_RESPONSE(publicBase)}</code>
            </pre>
          </div>

          <div className="text-muted-foreground space-y-1 text-[11px]">
            <p>
              失败时返回 <code className="font-mono">{'{ "ok": false, "error": "…" }'}</code>
              ：400 参数或图片损坏、413 超过 20 MB、415 格式不支持
            </p>
            <p>
              同一张图（同哈希）重复上传会返回同一 URL，<code className="font-mono">deduped</code>
              为 true，过期时间只延长、不缩短；
            </p>
          </div>
        </CardContent>
      </Card>
    </section>
  )
}
