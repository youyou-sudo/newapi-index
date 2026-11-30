/**
 * Wire format returned by the intranet balance API.
 * The API is intranet-only, so these types are shared for display and tests
 * but data is only ever fetched on the server.
 */
export interface BalanceWindow {
  name: string
  /**
   * 已用百分比（0–100），不是绝对用量。多数来源只给这个数，绝对用量在 `amount`；
   * 少数来源会反过来给绝对数（OpenKodo 的美元/请求窗口），`display` 优先，
   * 所以两种口径都以它为准，没有 `display` 时才按百分比理解。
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
  /** 额度本身没有上限（上游的 unlimited）：没有比例可画。 */
  unlimited?: boolean
  /**
   * 钱包余额（上游的 balance）：只有“还剩多少”、没有总量，所以 used 不是
   * 已用比例，进度条也没有意义；单位在 unit。
   */
  balance?: number
  /** 本期已花掉的钱包余额（上游的 spent）。 */
  spent?: number
  /** spent 的起算时间。 */
  spentSince?: string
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
  /**
   * 这个窗口能画什么。share 有“已用 / 总量”和进度条；balance 是钱包余额，
   * 只显示剩多少；text 只有上游给的一行字；unlimited 没有上限。与上游额度
   * 卡片的 quotaNoShare 一致：余额、纯文字、没有 used 的窗口都不画进度条。
   */
  mode: 'share' | 'balance' | 'text' | 'unlimited'
  /** 钱包余额（mode 为 balance 时）。 */
  balance: number | null
  /** 本期已花掉的钱包余额（有就显示）。 */
  spent: number | null
  spentSince: string | null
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
  /**
   * 没有额度窗口、只有一条账户级余额（上游的 kind: balance 卡片，例如
   * 中转站 OpenKodo）：余额就是这张卡的主读数，不能显示“暂无额度窗口”。
   */
  balanceOnly: boolean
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
