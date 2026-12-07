import { describe, expect, it } from 'vitest'
import {
  applyDashboardFilters,
  buildDashboard,
  filterByStatus,
  searchAccounts,
  sortAccounts,
  toAccountView,
  toWindowView,
} from '../derive'
import {
  formatAge,
  formatDuration,
  formatPercent,
  formatQuotaNumber,
  formatQuotaPair,
  maskAccountIdentifier,
  parseDisplayNumbers,
} from '../format'
import { relayAuthorizationHeader } from '../auth'
import { balancesResponseSchema } from '../schema'
import type { BalanceSnapshot } from '../derive'
import type { BalanceAccount } from '../types'

const NOW = Date.parse('2026-10-23T04:00:00Z')

const accounts: Array<BalanceAccount> = [
  {
    provider: 'workbuddy',
    name: 'WorkBuddy',
    plan: 'Free',
    user: '130****0136',
    windows: [],
    error: 'Unauthorized',
    pluginError: true,
    kind: 'subscription',
  },
  {
    provider: 'workbuddy-ai',
    name: 'WorkBuddy AI',
    plan: 'Free',
    user: 'lityouyou',
    windows: [
      {
        name: 'Credits',
        used: 0,
        display: '0 / 350',
        limit: 350,
        unit: 'credits',
        runsOutAt: '2026-11-03T07:22:58Z',
        runsOut: 250,
      },
    ],
    readAt: '2026-10-23T04:52:59.034666952Z',
    kind: 'subscription',
  },
  {
    provider: 'opendesign',
    name: 'Open Design',
    plan: 'Design Plan Go',
    user: 'xiao.youyou@outlook.com',
    windows: [
      {
        name: '5 hours',
        used: 0.5,
        resetsAt: '2026-10-23T05:02:05.042Z',
        display: '257 / 50k credits',
      },
      {
        name: '7 days',
        used: 9,
        resetsAt: '2026-10-27T12:02:05.042Z',
        display: '13.5k / 150k credits',
      },
    ],
    balance: '$1.00',
    until: '2026-11-12T10:45:44Z',
    renew: 'auto',
    readAt: '2026-10-23T04:52:58.246664423Z',
    kind: 'subscription',
  },
]

const snapshot: BalanceSnapshot = {
  accounts,
  source: {
    mode: 'fixture',
    fetchedAt: new Date(NOW).toISOString(),
    ttlSeconds: 30,
    cache: 'fixture',
    warning: null,
    revealed: false,
  },
}

describe('relay station authentication', () => {
  it('defaults to the Bearer scheme for a raw relay API key', () => {
    expect(relayAuthorizationHeader('sk-relay-123')).toBe(
      'Bearer sk-relay-123',
    )
  })

  it('does not double-prefix an already Bearer-prefixed key', () => {
    expect(relayAuthorizationHeader('Bearer sk-relay-123')).toBe(
      'Bearer sk-relay-123',
    )
  })
})

describe('account identifier masking', () => {
  it('masks emails, usernames and phone numbers', () => {
    // 等字数：星号数量等于原文长度（固定三字只用于极短字符串）。
    expect(maskAccountIdentifier('abc')).toBe('***')
    const sample = accounts[2]!.user ?? ''
    expect(maskAccountIdentifier(sample)).toHaveLength(sample.length)
    expect(maskAccountIdentifier('myxiaoyouyou@gmail.com')).toMatch(/^\*+$/)
    expect(maskAccountIdentifier('xiao.youyou@outlook.com')).toMatch(/^\*+$/)
    expect(maskAccountIdentifier('lityouyou')).toMatch(/^\*+$/)
    expect(maskAccountIdentifier('130****0136')).toMatch(/^\*+$/)
    expect(maskAccountIdentifier('')).toBeNull()
  })

  it('never exposes the raw user in the account view', () => {
    const view = toAccountView(accounts[1]!, NOW)
    expect(view.user).toMatch(/^\*+$/)
    expect(view.user).not.toContain('lityouyou')
    expect(view.id).not.toContain('lityouyou')
    expect(view.name).toBe('WorkBuddy AI')
  })

  it('only reveals the raw user when the debug switch asks for it', () => {
    const account = accounts[2]!
    const raw = account.user ?? ''
    // 生产路径（默认）永远打码。
    expect(toAccountView(account, NOW).user).toMatch(/^\*+$/)
    // 本机调试：保留原始身份，但账户 id 仍然只是 provider::hash。
    const revealed = toAccountView(account, NOW, { reveal: true })
    expect(revealed.user).toBe(raw)
    expect(revealed.id).not.toContain(raw)
  })
})

describe('formatNumber helpers', () => {
  it('parses display strings with unit suffixes', () => {
    expect(parseDisplayNumbers('0 / 350')).toEqual([0, 350])
    expect(parseDisplayNumbers('257 / 50k credits')).toEqual([257, 50_000])
    expect(parseDisplayNumbers('13.5k / 150k credits')).toEqual([13_500, 150_000])
    expect(parseDisplayNumbers('no numbers')).toBeNull()
  })

  it('formats durations for countdown labels', () => {
    expect(formatDuration(90_061)).toBe('1 天 1 小时')
    expect(formatDuration(3_600)).toBe('1 小时 0 分')
    expect(formatDuration(0)).toBe('已到重置时间')
  })

  it('formats data ages for the live freshness label', () => {
    expect(formatAge(0)).toBe('刚刚更新')
    expect(formatAge(4)).toBe('刚刚更新')
    expect(formatAge(12)).toBe('12 秒前更新')
    expect(formatAge(90)).toBe('1 分钟前更新')
    expect(formatAge(7_200)).toBe('2 小时前更新')
    expect(formatAge(null)).toBe('—')
  })
})

describe('account derivation', () => {
  it('derives percentages from the canonical display string', () => {
    const view = toWindowView(accounts[2]!.windows[0]!, NOW)
    expect(view.percent).toBeCloseTo(0.514, 2)
    expect(view.remaining).toBe(49_743)
  })

  it('marks accounts with API errors and keeps an empty window list', () => {
    const view = toAccountView(accounts[0]!, NOW)
    expect(view.status).toBe('error')
    expect(view.error).toBe('Unauthorized')
    expect(view.windows).toHaveLength(0)
    expect(view.usagePercent).toBeNull()
  })

  it('computes reset countdowns in seconds', () => {
    const view = toAccountView(accounts[1]!, NOW)
    expect(view.usagePercent).toBe(0)
    expect(view.remainingPercent).toBe(100)
    expect(view.nextResetInSeconds).toBeGreaterThan(0)
  })

  it('filters and sorts accounts in the browser', () => {
    const views = accounts.map((account) => toAccountView(account, NOW))

    // Status is a plain string filter over the payload the server returned.
    const errors = filterByStatus(views, 'error')
    expect(errors.map((account) => account.name)).toEqual(['WorkBuddy'])
    expect(filterByStatus(views, 'all')).toHaveLength(3)

    // Search and sorting never touch the network either.
    expect(searchAccounts(views, 'open').map((account) => account.name)).toEqual([
      'Open Design',
    ])
    const byUsage = [...views].sort(
      (a, b) => (b.usagePercent ?? -1) - (a.usagePercent ?? -1),
    )
    expect(byUsage[0]!.name).toBe('Open Design')

    const filtered = applyDashboardFilters(views, {
      q: '',
      status: 'error',
      sort: 'name',
      view: 'grid',
    })
    expect(filtered.map((account) => account.name)).toEqual(['WorkBuddy'])
    // 搜索也在本地：输入 q 只会缩小这一份数组，不会换 payload 或发请求。
    const searched = applyDashboardFilters(views, {
      q: 'open',
      status: 'all',
      sort: 'name',
      view: 'list',
    })
    expect(searched.map((account) => account.name)).toEqual(['Open Design'])
    // Presentation toggles return new arrays and never mutate the payload.
    expect(views).toHaveLength(3)
  })

  it('sorts by name by default and by read time on demand', () => {
    const views = accounts.map((account) => toAccountView(account, NOW))
    const names = (list: Array<{ name: string }>) => list.map((account) => account.name)

    // 名称：默认排序，未知排序值也走这条分支。
    expect(names(sortAccounts(views, 'name'))).toEqual([
      'Open Design',
      'WorkBuddy',
      'WorkBuddy AI',
    ])
    // 最近读取：按 readAt 倒序，没有 readAt 的账户排在最后。
    expect(names(sortAccounts(views, 'recent'))).toEqual([
      'WorkBuddy AI',
      'Open Design',
      'WorkBuddy',
    ])
    expect(views.map((account) => account.name)).toEqual([
      'WorkBuddy',
      'WorkBuddy AI',
      'Open Design',
    ])
  })
})

describe('quota window normalisation', () => {
  it('reads a remaining-style display as remaining, not as used', () => {
    // DeepAI 返回 “剩 193 / 193 theos” + text:true：这里一个额度都没用掉，
    // 卡片却曾经因为按字面求商而画出 100% 的红条。
    const untouched = toWindowView(
      {
        name: '今日 Theos',
        used: 0,
        limit: 193,
        unit: 'theos',
        display: '剩 193 / 193 theos',
        text: true,
      },
      NOW,
    )
    expect(untouched.percent).toBe(0)
    expect(untouched.remaining).toBe(193)
    expect(untouched.display).toBe('0 / 193 theos')

    const usedSome = toWindowView(
      { name: '今日 Theos', limit: 193, display: '剩 45 / 193 theos', text: true },
      NOW,
    )
    expect(usedSome.percent).toBeCloseTo(76.68, 2)
    expect(usedSome.remaining).toBe(45)
  })

  it('uses the absolute amount when the display string is missing', () => {
    // `used` 是百分比、`amount` 才是绝对量：拿 used 去除 limit 会算出 1.5%。
    const view = toWindowView(
      { name: 'Extra credits', used: 73.4805114, amount: 3563.07, limit: 4849 },
      NOW,
    )
    expect(view.percent).toBeCloseTo(73.48, 2)
    expect(view.used).toBeCloseTo(3563.07, 2)
    expect(view.display).toBe('3,563 / 4,849')
  })

  it('treats a display-less `used` as an already-computed percentage', () => {
    const view = toWindowView({ name: 'Credits', used: 73.48, limit: 4849 }, NOW)
    expect(view.percent).toBeCloseTo(73.48, 2)
    expect(view.used).toBeCloseTo(3563.07, 1)
  })

  it('distinguishes a periodic reset from the quota expiring', () => {
    const expiring = toWindowView(
      { name: 'Extra credits', limit: 100, display: '0 / 100', runsOutAt: '2026-10-24T04:00:00Z' },
      NOW,
    )
    expect(expiring.resetKind).toBe('expires')
    expect(expiring.resetAt).toBe('2026-10-24T04:00:00Z')
    expect(expiring.resetInSeconds).toBe(86_400)

    const resetting = toWindowView(
      { name: 'Credits', limit: 100, display: '0 / 100', resetsAt: '2026-10-23T05:00:00Z' },
      NOW,
    )
    expect(resetting.resetKind).toBe('reset')
  })

  it('fills in the unit the upstream string or window name implies', () => {
    // display 末尾的 “credits” 是唯一单位来源（opendesign 的窗口没有 unit 字段）。
    expect(
      toWindowView({ name: '5 hours', display: '0 / 50k credits' }, NOW).unit,
    ).toBe('credits')
    // token 窗口没有 unit，只在名字里写了 tokens。
    expect(
      toWindowView(
        { name: 'deepseek-v4.1-flash tokens (est.)', limit: 200_000_000 },
        NOW,
      ).unit,
    ).toBe('tokens')
    expect(
      toWindowView({ name: '今日 Theos', display: '剩 1 / 193 theos', text: true }, NOW)
        .unit,
    ).toBe('theos')
  })

  it('never returns an empty display string', () => {
    expect(toWindowView({ name: 'mystery' }, NOW).display).toBe('未提供额度')
  })

  it('keeps a currency window in dollars and reads "left of" as remaining', () => {
    // OpenKodo 的 Go 计划：金额带 $、"Month" 写成 "$98.67 left of $100.00"。
    // 丢了符号只剩 0.73 / 25 看不出是钱；把 left of 当已用会把 1.3% 画成 98.7%。
    const fiveHours = toWindowView(
      { name: '5 hours', used: 0.73, limit: 25, display: '$0.73 / $25.00' },
      NOW,
    )
    expect(fiveHours.unit).toBe('$')
    expect(fiveHours.display).toBe('$0.73 / $25')
    expect(fiveHours.percent).toBeCloseTo(2.92, 2)
    expect(fiveHours.remaining).toBeCloseTo(24.27, 2)

    const month = toWindowView(
      {
        name: 'Month',
        used: 1.3299999999999983,
        limit: 100,
        display: '$98.67 left of $100.00',
      },
      NOW,
    )
    expect(month.used).toBeCloseTo(1.33, 2)
    expect(month.remaining).toBeCloseTo(98.67, 2)
    expect(month.percent).toBeCloseTo(1.33, 2)
    expect(month.display).toBe('$1.33 / $100')
  })

  it('reads a unit word between the remaining amount and "left of"', () => {
    // OpenKodo 实测的 Month 窗口：剩余量和 "left of" 之间还夹着单位 "credits"。
    // 只认 "$98.67 left of" 时这个窗口落到已用口径：59.72 被当已用，
    // 进度条从 40% 翻到 60%，等于凭空宣布账户快用光了。
    const month = toWindowView(
      {
        name: 'Month',
        used: 40.28,
        display: '59.72 credits left of 100.00',
        amount: 40.28,
        limit: 100,
        unit: 'credits',
      },
      NOW,
    )
    expect(month.used).toBeCloseTo(40.28, 2)
    expect(month.remaining).toBeCloseTo(59.72, 2)
    expect(month.percent).toBeCloseTo(40.28, 2)
    expect(month.display).toBe('40.28 / 100 credits')
  })

  it('keeps a used-first pair used-first when it only ends with "left"', () => {
    // 另一个 OpenKodo 窗口：末尾的 "~28,299 left" 只是旁注，没有 "of"。
    // 把它误判成剩余，0.03 / 25 会翻成 99.88%——账户被冤枉成几乎耗尽。
    const view = toWindowView(
      {
        name: 'Credits',
        used: 0.03,
        limit: 25,
        unit: 'credits',
        display: '0.03 / 25.00 credits · ~28,299 left',
      },
      NOW,
    )
    expect(view.used).toBeCloseTo(0.03, 2)
    expect(view.percent).toBeCloseTo(0.12, 2)
    expect(view.percent).not.toBeCloseTo(99.88, 2)
    expect(view.display).toBe('0.03 / 25 credits')
  })

  it('keeps the k/M scale and the "remaining of" wording working', () => {
    // 单位词是可选的额外一段，不能吃掉数字后面的 k/M 缩放：
    // "1.5k credits left of 50k" 仍要读成剩 1,500 / 总共 50,000。
    const scaled = toWindowView(
      { name: 'Credits', display: '1.5k credits left of 50k' },
      NOW,
    )
    expect(scaled.used).toBe(48_500)
    expect(scaled.percent).toBeCloseTo(97, 2)

    // "remaining of" 是同一口径的另一种写法，改 "left of" 时别把它弄丢。
    const remainingOf = toWindowView(
      { name: 'Month', display: '59.72 credits remaining of 100.00' },
      NOW,
    )
    expect(remainingOf.used).toBeCloseTo(40.28, 2)
    expect(remainingOf.remaining).toBeCloseTo(59.72, 2)
  })
})

describe('wallet and balance-only cards', () => {
  it('reads a wallet window as a balance left, not as 0% used', () => {
    // 上游的钱包窗口只有 balance（还剩多少），没有总量：按 used=0 画条会
    // 让“还有 12.5 美元”看起来像“一点没用”。
    const view = toWindowView(
      {
        name: 'Balance',
        balance: 12.5,
        unit: 'USD',
        spent: 3.25,
        spentSince: '2026-10-01T00:00:00Z',
      },
      NOW,
    )
    expect(view.mode).toBe('balance')
    expect(view.display).toBe('剩 12.5 USD')
    expect(view.percent).toBeNull()
    expect(view.remaining).toBeNull()
    expect(view.balance).toBe(12.5)
    expect(view.spent).toBe(3.25)
    expect(view.spentSince).toBe('2026-10-01T00:00:00Z')
  })

  it('keeps a zero wallet balance a reading rather than an empty window', () => {
    const view = toWindowView(
      { name: 'Balance', balance: 0, unit: 'credits' },
      NOW,
    )
    expect(view.mode).toBe('balance')
    expect(view.display).toBe('剩 0 credits')
  })

  it('shows an unlimited window without inventing a percentage', () => {
    const view = toWindowView({ name: 'Credits', unlimited: true }, NOW)
    expect(view.mode).toBe('unlimited')
    expect(view.display).toBe('无限')
    expect(view.percent).toBeNull()
  })

  it('keeps a text-only window as its text, with no bar', () => {
    const view = toWindowView(
      { name: 'Check-in', text: true, display: '今日已签到' },
      NOW,
    )
    expect(view.mode).toBe('text')
    expect(view.display).toBe('今日已签到')
    expect(view.percent).toBeNull()
  })

  it('still reads a display pair as a share window', () => {
    const view = toWindowView({ name: 'Credits', display: '0 / 350' }, NOW)
    expect(view.mode).toBe('share')
    expect(view.percent).toBe(0)
  })

  it('marks a relay card with a balance and no windows as balance-only', () => {
    // OpenKodo 这类中转站只有一条 key 余额，没有额度窗口：余额是主读数，
    // 卡片不该显示“暂未返回额度窗口”。
    const account: BalanceAccount = {
      provider: 'openkodo',
      name: 'OpenKodo',
      kind: 'balance',
      user: 'sk-relay-123',
      windows: [],
      balance: '$12.34',
      readAt: '2026-10-23T04:52:59Z',
    }
    const view = toAccountView(account, NOW)
    expect(view.balanceOnly).toBe(true)
    expect(view.balance).toBe('$12.34')
    expect(view.kind).toBe('balance')
    expect(view.windows).toHaveLength(0)
    expect(view.usagePercent).toBeNull()
    expect(view.user).toMatch(/^\*+$/)
  })

  it('does not call a card with windows balance-only', () => {
    expect(toAccountView(accounts[2]!, NOW).balanceOnly).toBe(false)
  })
})

describe('balance payload schema', () => {
  it('tolerates a null windows list and keeps wallet fields', () => {
    // Go 的卡片里 windows 没有 omitempty，旧卡片的窗口列表可能是 null；
    // 一个字段为 null 不该让整份响应退回 fixture。
    const parsed = balancesResponseSchema.parse({
      data: [
        {
          provider: 'openkodo',
          name: 'OpenKodo',
          kind: 'balance',
          balance: '$12.34',
          windows: null,
        },
        {
          provider: 'wallet',
          name: 'Wallet',
          windows: [{ name: 'Balance', balance: 5, unit: 'USD' }],
        },
      ],
    })
    expect(parsed.data[0]?.windows).toEqual([])
    expect(parsed.data[1]?.windows[0]?.balance).toBe(5)
  })
})

describe('quota number formatting', () => {
  it('scales large quota values and keeps small ones exact', () => {
    expect(formatQuotaNumber(0)).toBe('0')
    expect(formatQuotaNumber(193)).toBe('193')
    expect(formatQuotaNumber(1234)).toBe('1,234')
    expect(formatQuotaNumber(3563.07)).toBe('3,563')
    expect(formatQuotaNumber(50_000)).toBe('50k')
    expect(formatQuotaNumber(150_000)).toBe('150k')
    expect(formatQuotaNumber(1_078_254)).toBe('1.1M')
    expect(formatQuotaNumber(200_000_000)).toBe('200M')
    expect(formatQuotaNumber(Number.NaN)).toBe('—')
  })

  it('builds a "used / limit unit" pair and skips it when unknown', () => {
    expect(formatQuotaPair(0, 50_000, 'credits')).toBe('0 / 50k credits')
    expect(formatQuotaPair(1_078_254, 200_000_000, 'tokens')).toBe(
      '1.1M / 200M tokens',
    )
    expect(formatQuotaPair(null, 50_000, 'credits')).toBeNull()
    expect(formatQuotaPair(1, null, 'credits')).toBeNull()
  })

  it('puts a currency symbol before each amount', () => {
    expect(formatQuotaPair(0.73, 25, '$')).toBe('$0.73 / $25')
    expect(formatQuotaPair(1.33, 100, '$')).toBe('$1.33 / $100')
  })

  it('rounds percentages to one decimal so cards stay comparable', () => {
    expect(formatPercent(30.938)).toBe('30.9%')
    expect(formatPercent(100)).toBe('100%')
    expect(formatPercent(0)).toBe('0%')
    expect(formatPercent(null)).toBe('—')
  })
})

describe('payload builders', () => {
  it('builds a dashboard payload with every account for local search', () => {
    const payload = buildDashboard(snapshot, NOW)
    expect(payload.summary.accountCount).toBe(3)
    expect(payload.summary.providerCount).toBe(3)
    expect(payload.summary.errorCount).toBe(1)
    expect(payload.summary.windowCount).toBe(3)
    // 列表始终是全量账户：搜索在浏览器里做，清空搜索就能回到完整列表。
    expect(payload.accounts.map((account) => account.name)).toEqual([
      'WorkBuddy',
      'WorkBuddy AI',
      'Open Design',
    ])
    expect(payload.totalAccounts).toBe(3)
  })
})
