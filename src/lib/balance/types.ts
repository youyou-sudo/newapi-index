/**
 * Wire format returned by the intranet balance API.
 * The API is intranet-only, so these types are shared for display and tests
 * but data is only ever fetched on the server.
 */
export interface BalanceWindow {
  name: string
  /**
   * 已用百分比（0–100），不是绝对用量。多数来源只给这个数，绝对用量在 `amount`；
   * 少数来源会反过来给绝对数，`toWindowView()` 会按 `limit` 反推。
   */
  used?: number
  display?: string
  /** 绝对已用量（与 `display` 的第一个数字同源）。 */
  amount?: number
  limit?: number
  unit?: string
  runsOutAt?: string
  runsOut?: number
  resetsAt?: string
  /** true 表示 `display` 是“剩余量 / 总量”的口径（例如“剩 193 / 193 theos”）。 */
  text?: boolean
}

export interface BalanceAccount {
  provider: string
  name: string
  icon?: string
  plan?: string
  user?: string
  windows: Array<BalanceWindow>
  error?: string
  pluginError?: boolean
  balance?: string
  until?: string
  renew?: string
  readAt?: string
  kind?: string
}

export interface BalanceBalancesResponse {
  data: Array<BalanceAccount>
  object?: string
}

export type BalanceSourceMode = 'live' | 'fixture'

export interface SourceInfo {
  mode: BalanceSourceMode
  fetchedAt: string
  ttlSeconds: number
  cache: 'hit' | 'miss' | 'fixture' | 'stale'
  warning: string | null
  /**
   * 这份账号数据里的 user 字段是否已经解除了打码（本机调试）。
   *
   * 生产构建里恒为 false：账号身份在服务端就抹成 ***，浏览器里没有原始值。
   */
  revealed: boolean
}

export interface WindowView {
  name: string
  display: string
  /** 绝对已用量（能算出来时）。 */
  used: number | null
  limit: number | null
  unit: string | null
  ratio: number | null
  percent: number | null
  remaining: number | null
  resetAt: string | null
  /**
   * reset = `resetsAt` 的周期重置；expires = 只有 `runsOutAt`（额度到期/失效），
   * 两者文案不同，不能都说成“重置”。
   */
  resetKind: 'reset' | 'expires' | null
  resetInSeconds: number | null
}

export interface AccountView {
  id: string
  provider: string
  name: string
  icon: string | null
  plan: string | null
  user: string | null
  kind: string
  status: 'ok' | 'error'
  error: string | null
  pluginError: boolean
  balance: string | null
  until: string | null
  renew: string | null
  readAt: string | null
  windows: Array<WindowView>
  usagePercent: number | null
  remainingPercent: number | null
  nextResetAt: string | null
  nextResetInSeconds: number | null
}

export interface DashboardSummary {
  accountCount: number
  providerCount: number
  errorCount: number
  warningCount: number
  windowCount: number
  nextResetAt: string | null
}

export interface DashboardPayload {
  generatedAt: string
  source: SourceInfo
  summary: DashboardSummary
  /** Every account the data source returned; the browser applies the text query. */
  accounts: Array<AccountView>
  /** Total account count, before the browser-side text query. */
  totalAccounts: number
}
