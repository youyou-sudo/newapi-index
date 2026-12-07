/**
 * 请求路径舞台的纯布局：所有数值都是 stage 本地像素，不碰 DOM、不碰 React。
 *
 * 本模块只回答一个问题——节点该摆在哪儿：三列（智能体 / 网关 / 候选卡片）的坐标，
 * 外加「同渠道卡片」的分组框。连线、光点、缩放全部交给 @xyflow/react，所以这里
 * 不再描任何路径、也不做弧长采样，返回的东西全是可序列化的数字。
 *
 * 版面沿用上游页面的样子：智能体列在左、网关居中、候选卡片列在右；卡片按渠道相邻
 * 成组，分组框只是「首卡到末卡」的外扩矩形，让同一条渠道先被眼睛看见。
 */
// I have nothing but my burger and I want nothing more

export interface Point {
  x: number
  y: number
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

/** 网关（hub）方块的边长，单位 px（宽屏；窄屏见 stageMetrics）。 */
export const HUB_SIZE = 96

/**
 * 分组框相对卡片外扩的边：四边各 6px。
 *
 * 虚框贴着卡片边缘时会看起来像卡片的第二道描边，留一道缝才读得出来「这几张卡是
 * 同一条渠道」。所以 rowGap（12 / 16）必须不小于 2 * GROUP_PAD，否则相邻两组的
 * 框会在竖向粘成一整块。
 */
export const GROUP_PAD = 6

/** 一套尺寸：宽屏 / 窄屏各一份，组件和几何共用，避免两边各写一份数字。 */
export interface StageMetrics {
  agentWidth: number
  /** 候选卡片宽度上限。 */
  seatWidth: number
  /** 候选卡片宽度下限：窄到这个程度就该整体缩放，而不是继续压字。 */
  seatMinWidth: number
  hubSize: number
  /** 舞台左右留白：节点不贴容器边缘。 */
  padX: number
  nodeHeight: number
  /** 智能体节点自己的高度：窄屏上它只有两行字，不必和候选卡片一样高。 */
  agentHeight?: number
  rowGap: number
  /** 列与网关之间的横向空隙（连线从这里穿过）。 */
  wireGap: number
  /** 三列排开后的最小宽度（低于它才等比缩放）。 */
  minWidth: number
}

const FULL_METRICS: StageMetrics = {
  agentWidth: 132,
  seatWidth: 268,
  seatMinWidth: 268,
  hubSize: 96,
  padX: 20,
  nodeHeight: 80,
  rowGap: 12,
  wireGap: 16,
  // 网关居中：两侧各要 留白 + 卡片 + 半个网关 + 空隙。
  minWidth: 2 * (20 + 268 + 48 + 16),
}

/**
 * 窄屏（手机）尺寸：智能体列与网关都收到最窄，宽度几乎全给候选卡片。
 *
 * 手机上真正要读的是卡片里的三行字（身份 / 模型 / 额度），所以这里反过来做：
 * 卡片宽度按容器现算（见 layoutStage），最多到 seatWidth；两侧列只留够放节点的
 * 最小宽度。网关不再固定居中，而是落在「智能体列右边」与「卡片列左边」之间的
 * 空隙里——手机上是紧贴智能体列，宽一点的屏幕上自动居中。
 */
const COMPACT_METRICS: StageMetrics = {
  agentWidth: 60,
  /** 卡片宽度上限：容器再宽也不会把一张卡拉成一整行。 */
  seatWidth: 288,
  /** 卡片再窄就开始裁字了：360 宽的手机上还留得住「已用 47% · 4 天后重置」。 */
  seatMinWidth: 172,
  hubSize: 46,
  padX: 8,
  /** 卡片放三行文字（12/10/10px）需要的高度。 */
  nodeHeight: 78,
  /** 智能体卡片只有“圆点 + 打码名 + 模型”两行，留 78 会空出半张卡。 */
  agentHeight: 56,
  /** 分组框上下各留 6px，两个分组之间还要留出空隙，别让虚框粘在一起。 */
  rowGap: 16,
  wireGap: 9,
  // 三列排开的下限（留白 + 智能体列 + 网关 + 两次空隙 + 最窄卡片）：
  // 比它更窄的容器（320 宽的手机）整体等比缩小，而不是把卡片压到看不清。
  minWidth: 8 * 2 + 60 + 46 + 9 * 2 + 172,
}

export function stageMetrics(compact: boolean): StageMetrics {
  return compact ? COMPACT_METRICS : FULL_METRICS
}

export interface StageInput {
  width: number
  height: number
  agentCount: number
  /** 每一列候选卡片的渠道名（顺序即列顺序）：相邻同渠道的卡片归成一个分组。 */
  seatProviders: ReadonlyArray<string>
  /** 窄屏（手机）用紧凑尺寸：卡片更窄、网关更小，三列能塞进 360px 左右。 */
  compact?: boolean
}

export interface SeatGroup {
  provider: string
  /** 闭区间，索引到 layoutStage().seats。 */
  from: number
  to: number
  box: Box
}

export interface StageLayout {
  width: number
  height: number
  agents: Array<Box>
  hub: Box
  seats: Array<Box>
  groups: Array<SeatGroup>
}

const PAD_Y = 16

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

/**
 * 舞台尺寸来自 DOM 测量，首帧可能是 0、NaN（还没布局）或负数（某些浏览器在
 * display:none 时给 -1）；任何一种漏进坐标都会让整张图变成 NaN 而彻底消失。
 */
function clampSize(value: number): number {
  return Math.max(0, finite(value, 0))
}

function clampCount(value: number): number {
  return Math.max(0, Math.floor(finite(value, 0)))
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

interface Column {
  top: number
  step: number
  nodeHeight: number
}

/**
 * 一列节点的竖排：整列在舞台里垂直居中，行距先按 rowGap 给；
 * 高度不够时 gap 与节点高度一起按比例收敛（所以永远是堆得进去的，且 gap 不会变负），
 * 上下各留 PAD_Y，避免节点顶到舞台边缘。
 */
function stackColumn(
  count: number,
  height: number,
  metrics: StageMetrics,
  limit: number = metrics.nodeHeight,
): Column {
  if (count === 0) return { top: 0, step: 0, nodeHeight: 0 }
  const available = Math.max(0, height - PAD_Y * 2)
  const gap = count > 1 ? Math.min(metrics.rowGap, available / (count * 4)) : 0
  const nodeHeight = Math.min(limit, Math.max(0, (available - gap * (count - 1)) / count))
  const total = nodeHeight * count + gap * (count - 1)
  const top = Math.min(height, Math.max(0, PAD_Y, (height - total) / 2))
  return { top, step: nodeHeight + gap, nodeHeight }
}

function stackBoxes(
  count: number,
  height: number,
  x: number,
  width: number,
  metrics: StageMetrics,
  limit?: number,
): Array<Box> {
  const column = stackColumn(count, height, metrics, limit)
  const boxes: Array<Box> = []
  for (let index = 0; index < count; index += 1) {
    boxes.push({ x, y: column.top + column.step * index, width, height: column.nodeHeight })
  }
  return boxes
}

/** Eases a 0..1 progress in and out with a half cosine, the upstream motion curve. */
export function easeInOut(k: number): number {
  return (1 - Math.cos(Math.PI * clamp01(k))) / 2
}

/**
 * 分组框 = 首卡与末卡的共同外扩框：横向只按卡片宽度（一列卡片同宽），
 * 纵向从首卡顶部一直画到末卡底部，所以中间的卡片天然被包含在内。
 */
function groupBox(first: Box, last: Box): Box {
  return {
    x: first.x - GROUP_PAD,
    y: first.y - GROUP_PAD,
    width: first.width + GROUP_PAD * 2,
    height: last.y + last.height - first.y + GROUP_PAD * 2,
  }
}

/**
 * 按 seatProviders 的**相邻同值**切段：只有连续的同一渠道才归一组，
 * 中间夹了别的渠道就另起一组——否则「A / B / A」会被画成一个跨过 B 的大框，
 * 反而看不出请求在渠道之间来回跳。
 */
function collectGroups(providers: ReadonlyArray<string>, seats: ReadonlyArray<Box>): Array<SeatGroup> {
  const groups: Array<SeatGroup> = []
  for (let index = 0; index < seats.length; index += 1) {
    const provider = providers[index] ?? ''
    const current = groups[groups.length - 1]
    const first = current === undefined ? undefined : seats[current.from]
    if (current !== undefined && first !== undefined && current.provider === provider) {
      current.to = index
      const last = seats[index]
      if (last !== undefined) current.box = groupBox(first, last)
      continue
    }
    const seat = seats[index]
    if (seat === undefined) continue
    groups.push({ provider, from: index, to: index, box: groupBox(seat, seat) })
  }
  return groups
}

/**
 * 三列布局 + 渠道分组框，全部是纯坐标，不做任何测量。
 *
 * 没有候选卡片（seatProviders 为空）意味着这一轮没有可路由的请求：三列整体收起，
 * 只留一个居中、且被舞台尺寸钳制过的小网关，版面不会因为列数从有到无而跳一下。
 */
export function layoutStage(input: StageInput): StageLayout {
  const compact = input.compact === true
  const metrics = stageMetrics(compact)
  const width = clampSize(input.width)
  const height = clampSize(input.height)
  const agentCount = clampCount(input.agentCount)
  const providers: ReadonlyArray<string> = Array.isArray(input.seatProviders)
    ? input.seatProviders
    : []

  const hubWidth = Math.min(metrics.hubSize, width)
  const hubHeight = Math.min(metrics.hubSize, height)
  const hubY = Math.max(0, (height - hubHeight) / 2)

  if (providers.length === 0) {
    return {
      width,
      height,
      agents: [],
      hub: { x: Math.max(0, (width - hubWidth) / 2), y: hubY, width: hubWidth, height: hubHeight },
      seats: [],
      groups: [],
    }
  }

  const agentWidth = Math.min(metrics.agentWidth, width)
  // 窄屏：候选卡片吃掉两侧列之外的宽度（读得清优先），宽屏用固定卡宽。
  const seatWidth = compact
    ? Math.min(
        metrics.seatWidth,
        Math.max(
          Math.min(metrics.seatMinWidth, width),
          width - metrics.padX * 2 - agentWidth - hubWidth - metrics.wireGap * 2,
        ),
      )
    : Math.min(metrics.seatWidth, width)
  const seatX = Math.max(metrics.padX, width - metrics.padX - seatWidth)
  const agentRight = metrics.padX + agentWidth
  // 宽屏网关居中；窄屏落在智能体列与卡片列之间的空隙里（手机上是紧贴智能体列）。
  const hubX = compact
    ? Math.min(
        Math.max(0, seatX - hubWidth),
        agentRight + Math.max(metrics.wireGap, (seatX - agentRight - hubWidth) / 2),
      )
    : Math.max(0, (width - hubWidth) / 2)
  const hub: Box = { x: hubX, y: hubY, width: hubWidth, height: hubHeight }

  // 左右各留 padX：节点不贴容器边缘，也给「渠道分组框」留出画框的余地。
  const agents = stackBoxes(
    agentCount,
    height,
    metrics.padX,
    agentWidth,
    metrics,
    metrics.agentHeight ?? metrics.nodeHeight,
  )
  const seats = stackBoxes(providers.length, height, seatX, seatWidth, metrics)

  return { width, height, agents, hub, seats, groups: collectGroups(providers, seats) }
}
