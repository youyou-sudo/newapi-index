/**
 * 把「一条请求 + 当前时刻」换算成动画描述：阶段、阶段内进度、以及点该停在哪。
 *
 * 纯函数，不碰 DOM 也不碰 rAF；组件每帧拿 nowMs 调一次即可。
 * 所有分支按时间先后排列，因此点只会在一段动作结束时换段，不会来回跳。
 */

import type { AttemptView, TripView } from './types'

/** 请求从智能体飞到网关中心的时长。 */
export const BOARD_MS = 800
/** 网关飞向候选卡片的时长（只算看得见的那一段，见 `src/features/routing/routing.tsx` 的 legArcs）。 */
export const OUT_MS = 900
/** 失败后从卡片退回网关的时长。 */
export const BACK_MS = 700
/** 从卡片回到智能体的时长。 */
export const HOME_MS = 1_000
/** 到达卡片至少要等尝试开始这么久，避免点比数据先到。 */
export const ARRIVE_MIN_LAG_MS = 200
/** 再快的尝试，点也要飞这么久：一瞬间闪过去看不清。 */
export const MIN_FLIGHT_MS = 600

export type TripPhase = 'boarding' | 'atHub' | 'outbound' | 'held' | 'back' | 'home' | 'done'

/**
 * 这一次尝试的飞行时长（毫秒）。
 *
 * 进行中用 OUT_MS（慢一点、匀速看得清）；结束之后按这次尝试本身的长度收，
 * 但不短于 MIN_FLIGHT_MS，也不超过 OUT_MS。
 *
 * 注意：这个值会随 `attempt.done` 从 OUT_MS 变短，所以调用方必须把起飞时刻
 * 与这份时长一起钉住（见 `frameForTrip` 的起飞记忆），否则结束那一刻进度
 * 会凭空跳一截——点表现为“在网关右边跳了一下”。
 */
function flightMs(attempt: AttemptView): number {
  if (!attempt.done || attempt.endedAt === null) return OUT_MS
  const span = attempt.endedAt - attempt.startedAt
  return Math.min(OUT_MS, Math.max(MIN_FLIGHT_MS, span))
}

/**
 * 钉住一次尝试实际用的起飞时刻与飞行时长：飞行时长会随数据结束而变短，
 * 起飞时刻和时长都必须钉住第一次算出的那一份，否则同一帧的进度会跳。
 *
 * 只钉起飞时刻、让时长中途变短也不行：进度 = (now - depart) / flight，
 * flight 一变短进度立刻往前跳一截（脱离网关右边时就是那一下跳动）。
 * 短尝试想提前到，就在登记那刻按当时已知的结束时间算时长；已经在飞的
 * 尝试不追认——它起飞时只知道“还在作答”，就按 OUT_MS 飞完。
 *
 * `frameForTrip` 是纯函数、没有地方存状态，所以这份记忆放在模块级，
 * 以尝试的身份（请求序号 + 尝试序号 + 落点 + 开始时刻）为键。
 * 尝试从未出现过时返回 null，由调用方按当时算出的起飞登记。
 */
interface DepartPin {
  departAt: number
  flightMs: number
  /**
   * 登记那一刻尝试的结束时刻（还在作答时为 null）。
   *
   * 用来识别“同一编号、不同数据”的两份尝试（测试/回放里 routeId 会复用）：
   * 登记时已经结束的尝试若换了一份结束时间，旧钉住作废；登记时还没结束、
   * 之后才结束的（真实播放）照常命中。
   */
  endedAt: number | null
}

const departMemo = new Map<string, DepartPin>()

/** 一次尝试的起飞记忆至多留这么多行，防着只增不减。 */
const DEPART_MEMO_LIMIT = 64

function departKey(trip: TripView, index: number, attempt: AttemptView): string {
  // 带上尝试开始时刻：同一条请求在测试/回放里换一份数据时不串记忆，
  // 真实播放里 attempt.startedAt 由 motion 钉在“第一次看到它”的那一帧，不会变。
  return `${trip.routeId}:${index}:${attempt.seatIndex}:${attempt.startedAt}`
}

function rememberedDepart(key: string): DepartPin | null {
  return departMemo.get(key) ?? null
}

function rememberDepart(key: string, pin: DepartPin): void {
  if (departMemo.size >= DEPART_MEMO_LIMIT) {
    const oldest = departMemo.keys().next().value
    if (oldest !== undefined) departMemo.delete(oldest)
  }
  departMemo.set(key, pin)
}

export interface TripFrame {
  /** 当前阶段。 */
  phase: TripPhase
  /** 正在移动的阶段里的 0..1 进度；停住的阶段恒为 0。 */
  progress: number
  /** 这段动画对应的尝试序号，路由还没挑出候选时为 -1。 */
  attemptIndex: number
  /** 这段动画落脚的座位序号，还没落座时为 null。 */
  seatIndex: number | null
  /** 点此刻是否应该画出来。 */
  visible: boolean
}

function clampRatio(nowMs: number, fromMs: number, spanMs: number): number {
  if (!(spanMs > 0)) return nowMs >= fromMs ? 1 : 0
  return Math.min(1, Math.max(0, (nowMs - fromMs) / spanMs))
}

function frame(
  phase: TripPhase,
  progress: number,
  attemptIndex: number,
  seatIndex: number | null,
  visible: boolean,
): TripFrame {
  return { phase, progress, attemptIndex, seatIndex, visible }
}

/** Describes what a trip is doing at nowMs: phase, progress and the seat it targets. */
export function frameForTrip(trip: TripView, nowMs: number): TripFrame {
  const startedAt = Number.isFinite(trip.startedAt) ? trip.startedAt : 0
  const now = Number.isFinite(nowMs) ? nowMs : startedAt
  const hubAt = startedAt + BOARD_MS
  const attempts = trip.attempts
  const upcoming = attempts.length > 0 ? 0 : -1

  if (now < startedAt) return frame('boarding', 0, upcoming, null, false)
  if (now < hubAt) {
    return frame('boarding', clampRatio(now, startedAt, BOARD_MS), upcoming, null, true)
  }

  if (attempts.length === 0) {
    // 路由还没挑出候选：点在网关中心等着；请求结束后从这里直接返程。
    if (!trip.done) return frame('atHub', 0, -1, null, true)
    if (now < hubAt + HOME_MS) {
      return frame('home', clampRatio(now, hubAt, HOME_MS), -1, null, true)
    }
    return frame('done', 0, -1, null, false)
  }

  // 落点没进舞台的尝试不画：点在网关等着，别为一次看不见的“外出”空等 OUT_MS。
  if (!attempts.some((attempt) => attempt.seatIndex >= 0)) {
    if (!trip.done) return frame('atHub', 0, -1, null, true)
    if (now < hubAt + HOME_MS) {
      return frame('home', clampRatio(now, hubAt, HOME_MS), -1, null, true)
    }
    return frame('done', 0, -1, null, false)
  }

  let freeAt = hubAt

  for (let index = 0; index < attempts.length; index += 1) {
    const attempt = attempts[index]
    if (attempt === undefined) break
    if (attempt.seatIndex < 0) continue
    const previous = attempts[index - 1]
    const previousEnd = previous === undefined ? hubAt : (previous.endedAt ?? attempt.startedAt)
    const flight = flightMs(attempt)
    const desiredArrival = Math.max(previousEnd + flight, attempt.startedAt + ARRIVE_MIN_LAG_MS)
    // 上一段失败时点要先飞回网关，所以起飞只能推迟，不能提前。
    const naturalDepart = Math.max(desiredArrival - flight, freeAt)
    // 起飞时刻与飞行时长一起钉住：数据结束会让 flight 变短，只钉 departAt
    // 仍会让进度往前跳一截。登记之后的每一帧都用钉住的那一份窗口算进度，
    // 窗口外的查询（拿任意时刻倒推整条时间轴）按自然值走，不登记，
    // 免得假的那一次起飞把真实播放卡住。
    const key = departKey(trip, index, attempt)
    let remembered = rememberedDepart(key)
    // 登记时已经结束、后来却换了一份结束时间：是另一份数据（回放/复用编号），旧钉住作废。
    if (
      remembered !== null &&
      remembered.endedAt !== null &&
      attempt.endedAt !== null &&
      remembered.endedAt !== attempt.endedAt
    ) {
      departMemo.delete(key)
      remembered = null
    }
    const flyingNow = now >= naturalDepart && now < naturalDepart + flight
    const pin = remembered
    const inPinnedWindow =
      pin !== null && now >= pin.departAt && now < pin.departAt + pin.flightMs
    const departAt = inPinnedWindow && pin !== null ? pin.departAt : naturalDepart
    const legFlight = inPinnedWindow && pin !== null ? pin.flightMs : flight
    if (remembered === null && flyingNow) {
      rememberDepart(key, {
        departAt: naturalDepart,
        flightMs: flight,
        endedAt: attempt.done ? attempt.endedAt : null,
      })
    }
    const arriveAt = departAt + legFlight
    const last = index === attempts.length - 1

    if (now < departAt) return frame('atHub', 0, index, null, true)
    if (now < arriveAt) {
      return frame('outbound', clampRatio(now, departAt, legFlight), index, attempt.seatIndex, true)
    }

    const settled = attempt.done && attempt.endedAt !== null
    // 数据打架（整条请求已结束、最后一次尝试还没标记完成）时按到达即收尾，别把点钉死。
    const staleFinished = !settled && last && trip.done
    if (!settled && !staleFinished) {
      return frame('held', 0, index, attempt.seatIndex, true)
    }

    const leaveAt =
      settled && attempt.endedAt !== null ? Math.max(attempt.endedAt, arriveAt) : arriveAt
    if (now < leaveAt) return frame('held', 0, index, attempt.seatIndex, true)

    const next = attempts[index + 1]
    if (!attempt.ok && next !== undefined) {
      const backAt = leaveAt + BACK_MS
      if (now < backAt) {
        return frame('back', clampRatio(now, leaveAt, BACK_MS), index, attempt.seatIndex, true)
      }
      freeAt = backAt
      continue
    }

    const homeAt = leaveAt + HOME_MS
    if (now < homeAt) {
      return frame('home', clampRatio(now, leaveAt, HOME_MS), index, attempt.seatIndex, true)
    }
    return frame('done', 0, index, attempt.seatIndex, false)
  }

  const tail = attempts[attempts.length - 1]
  return frame('done', 0, attempts.length - 1, tail?.seatIndex ?? null, false)
}
