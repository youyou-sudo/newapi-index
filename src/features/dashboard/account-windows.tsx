import { Progress } from '~/components/ui/progress'
import { formatCountdown, formatPercent, formatQuotaNumber } from '~/lib/balance/format'
import type { AccountView, WindowView } from '~/lib/balance/types'
import { cn } from '~/lib/utils'
import { useLiveCountdown } from './use-live-countdown'
import { resetLabel, windowLabel } from './labels'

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

interface AccountWindowsProps {
  account: AccountView
  /**
   * 可见窗口上限。默认全部显示：额度窗口就是这个页面的全部信息，
   * 折成“另有 N 个未显示”只会把最重要的剩余额度藏起来。
   */
  max?: number
  compact?: boolean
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
