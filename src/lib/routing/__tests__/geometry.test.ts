import { describe, expect, it } from 'vitest'

import {
  GROUP_PAD,
  HUB_SIZE,
  easeInOut,
  layoutStage,
  stageMetrics,
  type Box,
  type Point,
  type SeatGroup,
  type StageLayout,
} from '../geometry'

// 宽屏舞台：三列都放得下且不受挤压，用来锁定基础版面。
const WIDE: StageLayout = layoutStage({
  width: 1_200,
  height: 600,
  agentCount: 3,
  seatProviders: ['a', 'a', 'b', 'b'],
})

function box(boxes: ReadonlyArray<Box>, index: number): Box {
  const found = boxes[index]
  if (found === undefined) throw new Error(`missing box at ${index}`)
  return found
}

function group(groups: ReadonlyArray<SeatGroup>, index: number): SeatGroup {
  const found = groups[index]
  if (found === undefined) throw new Error(`missing group at ${index}`)
  return found
}

function centre(target: Box): Point {
  return { x: target.x + target.width / 2, y: target.y + target.height / 2 }
}

function numbers(target: Box): Array<number> {
  return [target.x, target.y, target.width, target.height]
}

/** 任何 NaN / Infinity 漏进坐标，React Flow 会把整张图画没，且现场没有任何报错。 */
function expectFiniteBox(target: Box): void {
  for (const value of numbers(target)) expect(Number.isFinite(value)).toBe(true)
}

/** 节点必须落在舞台坐标系的第一象限：负坐标在 React Flow 里就是画布外的鬼影。 */
function expectOnStage(target: Box): void {
  expectFiniteBox(target)
  expect(target.x).toBeGreaterThanOrEqual(0)
  expect(target.y).toBeGreaterThanOrEqual(0)
  expect(target.width).toBeGreaterThanOrEqual(0)
  expect(target.height).toBeGreaterThanOrEqual(0)
}

describe('layoutStage 三列', () => {
  it('把网关放在舞台正中，尺寸就是 HUB_SIZE', () => {
    expect(HUB_SIZE).toBe(96)
    expect(WIDE.width).toBe(1_200)
    expect(WIDE.height).toBe(600)
    expect(WIDE.hub.width).toBe(HUB_SIZE)
    expect(WIDE.hub.height).toBe(HUB_SIZE)
    expect(WIDE.hub.x).toBeCloseTo((1_200 - HUB_SIZE) / 2, 6)
    expect(WIDE.hub.y).toBeCloseTo((600 - HUB_SIZE) / 2, 6)
    expect(centre(WIDE.hub).x).toBeCloseTo(600, 6)
    expect(centre(WIDE.hub).y).toBeCloseTo(300, 6)
  })

  it('智能体列在网关左边、候选卡片列在网关右边，三列不互相压线', () => {
    expect(WIDE.agents).toHaveLength(3)
    expect(WIDE.seats).toHaveLength(4)
    for (const agent of WIDE.agents) {
      expect(agent.x + agent.width).toBeLessThanOrEqual(WIDE.hub.x)
    }
    for (const seat of WIDE.seats) {
      expect(seat.x).toBeGreaterThanOrEqual(WIDE.hub.x + WIDE.hub.width)
    }
  })

  it('两列各自垂直居中：首末节点的中点就是舞台高度的一半', () => {
    for (const column of [WIDE.agents, WIDE.seats]) {
      const first = box(column, 0)
      const last = box(column, column.length - 1)
      // 首末节点关于舞台中线对称：整列在舞台里垂直居中。
      expect((centre(first).y + centre(last).y) / 2).toBeCloseTo(300, 6)
      expect((first.y + last.y + last.height) / 2).toBeCloseTo(300, 6)
    }
  })

  it('列内行距为正：节点按顺序往下排，既不重叠也不跳跃', () => {
    for (const column of [WIDE.agents, WIDE.seats]) {
      for (let index = 1; index < column.length; index += 1) {
        const previous = box(column, index - 1)
        const current = box(column, index)
        expect(current.y).toBeGreaterThanOrEqual(previous.y + previous.height)
      }
    }
    // 上下留白：第一个节点不贴顶。
    expect(box(WIDE.agents, 0).y).toBeGreaterThanOrEqual(16)
    expect(box(WIDE.seats, 0).y).toBeGreaterThanOrEqual(0)
  })

  it('宽屏用固定卡宽：卡片宽度与智能体宽度都取自 stageMetrics(false)', () => {
    const metrics = stageMetrics(false)
    for (const seat of WIDE.seats) expect(seat.width).toBeCloseTo(metrics.seatWidth, 6)
    for (const agent of WIDE.agents) {
      expect(agent.width).toBeCloseTo(metrics.agentWidth, 6)
      expect(agent.height).toBeLessThanOrEqual(metrics.nodeHeight)
    }
    // 卡片列右缘守住 padX，给渠道分组框留出画框的余地。
    expect(box(WIDE.seats, 0).x + box(WIDE.seats, 0).width).toBeCloseTo(1_200 - metrics.padX, 6)
  })
})

describe('layoutStage 渠道分组', () => {
  const STAGE = layoutStage({
    width: 1_200,
    height: 600,
    agentCount: 2,
    seatProviders: ['a', 'a', 'b'],
  })

  it('把相邻同渠道的卡片切成一组：a a b -> [0,1] 与 [2,2]', () => {
    expect(STAGE.groups).toHaveLength(2)
    expect(group(STAGE.groups, 0).provider).toBe('a')
    expect(group(STAGE.groups, 0).from).toBe(0)
    expect(group(STAGE.groups, 0).to).toBe(1)
    expect(group(STAGE.groups, 1).provider).toBe('b')
    expect(group(STAGE.groups, 1).from).toBe(2)
    expect(group(STAGE.groups, 1).to).toBe(2)
  })

  it('组框是首卡与末卡的外扩框，四边各让出 GROUP_PAD', () => {
    const first = box(STAGE.seats, 0)
    const last = box(STAGE.seats, 1)
    const owner = group(STAGE.groups, 0)
    expect(owner.box.x).toBeCloseTo(first.x - GROUP_PAD, 6)
    expect(owner.box.y).toBeCloseTo(first.y - GROUP_PAD, 6)
    expect(owner.box.width).toBeCloseTo(first.width + GROUP_PAD * 2, 6)
    expect(owner.box.height).toBeCloseTo(last.y + last.height - first.y + GROUP_PAD * 2, 6)
  })

  it('组内每一张卡片都落在框里，而不只是首末两张', () => {
    const wide = WIDE
    for (const owner of wide.groups) {
      for (let index = owner.from; index <= owner.to; index += 1) {
        const seat = box(wide.seats, index)
        expect(seat.x).toBeGreaterThanOrEqual(owner.box.x)
        expect(seat.x + seat.width).toBeLessThanOrEqual(owner.box.x + owner.box.width)
        expect(seat.y).toBeGreaterThanOrEqual(owner.box.y)
        expect(seat.y + seat.height).toBeLessThanOrEqual(owner.box.y + owner.box.height)
      }
    }
  })

  it('相邻两组在竖向只相接、不重叠', () => {
    for (let index = 1; index < WIDE.groups.length; index += 1) {
      const previous = group(WIDE.groups, index - 1)
      const current = group(WIDE.groups, index)
      expect(previous.box.y + previous.box.height).toBeLessThanOrEqual(current.box.y)
    }
  })

  it('只有相邻才算同组：a b a 是三个组，整列同渠道才是一个组', () => {
    const alternating = layoutStage({ width: 1_200, height: 600, agentCount: 2, seatProviders: ['a', 'b', 'a'] })
    expect(alternating.groups).toHaveLength(3)
    expect(alternating.groups.map((owner) => owner.provider)).toEqual(['a', 'b', 'a'])

    const single = layoutStage({ width: 1_200, height: 600, agentCount: 2, seatProviders: ['x', 'x', 'x', 'x'] })
    expect(single.groups).toHaveLength(1)
    expect(group(single.groups, 0).from).toBe(0)
    expect(group(single.groups, 0).to).toBe(3)
  })

  it('组的闭区间不重不漏地覆盖整列卡片，并跟着卡片列对齐', () => {
    let expected = 0
    for (const owner of WIDE.groups) {
      expect(owner.from).toBe(expected)
      expect(owner.to).toBeGreaterThanOrEqual(owner.from)
      expected = owner.to + 1
      const seat = box(WIDE.seats, owner.from)
      expect(owner.box.width).toBeCloseTo(seat.width + GROUP_PAD * 2, 6)
    }
    expect(expected).toBe(WIDE.seats.length)
  })
})

describe('layoutStage 窄屏（compact）', () => {
  // 390 宽的手机：容器量到 358px（首页左右各 16px 内边距）。
  const MOBILE = layoutStage({
    width: 358,
    height: 700,
    agentCount: 2,
    seatProviders: ['a', 'a', 'b', 'b', 'c', 'c'],
    compact: true,
  })
  const NARROW = layoutStage({
    width: 320,
    height: 700,
    agentCount: 2,
    seatProviders: ['a', 'a', 'b', 'b', 'c', 'c'],
    compact: true,
  })
  const metrics = stageMetrics(true)

  it('358 宽时卡片吃掉整列，但守住可读下限和右侧留白', () => {
    const seat = box(MOBILE.seats, 0)
    const agent = box(MOBILE.agents, 0)
    expect(seat.width).toBeGreaterThan(200)
    expect(seat.width).toBeGreaterThanOrEqual(metrics.seatMinWidth)
    expect(seat.width).toBeLessThanOrEqual(metrics.seatWidth)
    expect(seat.width).toBeGreaterThan(agent.width * 3)
    expect(seat.x + seat.width).toBeCloseTo(358 - metrics.padX, 6)
  })

  it('320 宽的窄手机也不会把卡片压到 seatMinWidth 以下', () => {
    for (const stage of [MOBILE, NARROW]) {
      expect(stage.seats.length).toBe(6)
      for (const seat of stage.seats) {
        expect(seat.width).toBeGreaterThanOrEqual(metrics.seatMinWidth)
      }
    }
  })

  it('minWidth 就是三列排得下的门槛：等于它时卡片仍不小于 seatMinWidth', () => {
    // minWidth 是组件等比缩放的分界：低于它整体缩小，而不是继续压字。
    expect(metrics.minWidth).toBeGreaterThanOrEqual(
      metrics.padX * 2 + metrics.agentWidth + metrics.hubSize + metrics.wireGap * 2 + metrics.seatMinWidth,
    )
    const stage = layoutStage({
      width: metrics.minWidth,
      height: 700,
      agentCount: 2,
      seatProviders: ['a', 'b', 'c', 'd', 'e', 'f'],
      compact: true,
    })
    for (const seat of stage.seats) expect(seat.width).toBeGreaterThanOrEqual(metrics.seatMinWidth)
    expect(Math.min(...stage.seats.map((seat) => seat.x))).toBeGreaterThanOrEqual(
      stage.hub.x + stage.hub.width,
    )
    expect(stage.hub.x).toBeGreaterThanOrEqual(
      Math.max(...stage.agents.map((agent) => agent.x + agent.width)),
    )
  })

  it('窄屏网关缩在智能体列与卡片列之间的缝里，而不是舞台正中', () => {
    const agentRight = Math.max(...MOBILE.agents.map((agent) => agent.x + agent.width))
    const seatLeft = Math.min(...MOBILE.seats.map((seat) => seat.x))
    expect(MOBILE.hub.width).toBe(metrics.hubSize)
    expect(MOBILE.hub.x).toBeGreaterThanOrEqual(agentRight)
    expect(MOBILE.hub.x + MOBILE.hub.width).toBeLessThanOrEqual(seatLeft)
    expect(centre(MOBILE.hub).x).toBeLessThan(358 / 2)
  })

  it('窄屏的智能体节点比卡片矮（只有两行字），卡片高度不超过 nodeHeight', () => {
    const agent = box(MOBILE.agents, 0)
    const seat = box(MOBILE.seats, 0)
    expect(agent.height).toBeLessThanOrEqual(metrics.agentHeight ?? metrics.nodeHeight)
    expect(agent.height).toBeLessThan(seat.height)
    expect(seat.height).toBeLessThanOrEqual(metrics.nodeHeight)
  })

  it('窄屏三列在 358 / 320 下都不压线', () => {
    for (const stage of [MOBILE, NARROW]) {
      const agentRight = Math.max(...stage.agents.map((agent) => agent.x + agent.width))
      const seatLeft = Math.min(...stage.seats.map((seat) => seat.x))
      expect(agentRight).toBeLessThanOrEqual(stage.hub.x)
      expect(stage.hub.x + stage.hub.width).toBeLessThanOrEqual(seatLeft)
    }
  })
})

describe('layoutStage 边界防护', () => {
  it('width/height 为 0、NaN、负数时坐标仍是有限数且不为负', () => {
    const inputs = [
      { width: 0, height: 0, agentCount: 2, seatProviders: ['a', 'b', 'c'] },
      { width: -40, height: -10, agentCount: 1, seatProviders: ['a'] },
      { width: Number.NaN, height: 200, agentCount: 2, seatProviders: ['a', 'b'] },
      { width: 120, height: Number.NaN, agentCount: 8, seatProviders: ['a', 'a', 'b'] },
    ]

    for (const input of inputs) {
      const stage = layoutStage(input)
      expect(Number.isFinite(stage.width)).toBe(true)
      expect(Number.isFinite(stage.height)).toBe(true)
      expect(stage.width).toBeGreaterThanOrEqual(0)
      expect(stage.height).toBeGreaterThanOrEqual(0)
      expectOnStage(stage.hub)
      for (const agent of stage.agents) expectOnStage(agent)
      for (const seat of stage.seats) expectOnStage(seat)
      for (const owner of stage.groups) expectFiniteBox(owner.box)
    }
  })

  it('舞台再矮也只把节点压扁，不会把它们挤出舞台', () => {
    const stage = layoutStage({
      width: 320,
      height: 20,
      agentCount: 4,
      seatProviders: ['a', 'b', 'c', 'd'],
    })
    for (const node of [...stage.agents, ...stage.seats]) {
      expectOnStage(node)
      expect(node.y + node.height).toBeLessThanOrEqual(20 + 1e-6)
    }
  })

  it('没有候选卡片时三列整体收起，网关仍然居中', () => {
    const stage = layoutStage({ width: 1_200, height: 600, agentCount: 3, seatProviders: [] })
    expect(stage.agents).toEqual([])
    expect(stage.seats).toEqual([])
    expect(stage.groups).toEqual([])
    expect(stage.hub.width).toBe(HUB_SIZE)
    expect(stage.hub.height).toBe(HUB_SIZE)
    expect(centre(stage.hub)).toEqual({ x: 600, y: 300 })
  })

  it('没有卡片且舞台退化时，网关尺寸被 width/height 钳制而不是溢出', () => {
    for (const input of [
      { width: 0, height: 0 },
      { width: Number.NaN, height: Number.NaN },
      { width: -40, height: -10 },
    ]) {
      const stage = layoutStage({ ...input, agentCount: 2, seatProviders: [] })
      expectOnStage(stage.hub)
      expect(stage.hub.width).toBeLessThanOrEqual(Math.max(0, Number.isFinite(input.width) ? input.width : 0))
      expect(stage.hub.height).toBeLessThanOrEqual(Math.max(0, Number.isFinite(input.height) ? input.height : 0))
    }
  })

  it('agentCount 为 NaN 或负数时只是没有智能体列，其余照常', () => {
    for (const agentCount of [Number.NaN, -3, 2.7]) {
      const stage = layoutStage({ width: 1_200, height: 600, agentCount, seatProviders: ['a', 'b'] })
      expectOnStage(stage.hub)
      expect(stage.seats).toHaveLength(2)
      expect(stage.groups).toHaveLength(2)
      for (const seat of stage.seats) expectOnStage(seat)
      expect(stage.agents.length).toBe(agentCount === 2.7 ? 2 : 0)
      for (const agent of stage.agents) expectOnStage(agent)
    }
  })

  it('高度为 0 时分组框仍精确外扩 GROUP_PAD，不会跑成 NaN', () => {
    const stage = layoutStage({
      width: 358,
      height: 0,
      agentCount: 2,
      seatProviders: ['a', 'a', 'b'],
      compact: true,
    })
    expect(stage.groups).toHaveLength(2)
    const first = box(stage.seats, 0)
    const owner = group(stage.groups, 0)
    expectFiniteBox(owner.box)
    expect(owner.box.y).toBeCloseTo(first.y - GROUP_PAD, 6)
    expect(owner.box.x).toBeCloseTo(first.x - GROUP_PAD, 6)
    expect(owner.box.width).toBeCloseTo(first.width + GROUP_PAD * 2, 6)
  })
})

describe('easeInOut', () => {
  it('从 0 缓到 1，途中不回头，并把输入夹在 0..1', () => {
    expect(easeInOut(0)).toBe(0)
    expect(easeInOut(0.5)).toBeCloseTo(0.5, 6)
    expect(easeInOut(1)).toBe(1)
    expect(easeInOut(-3)).toBe(0)
    expect(easeInOut(9)).toBe(1)
    expect(easeInOut(Number.NaN)).toBe(0)
    expect(easeInOut(0.25)).toBeLessThan(easeInOut(0.5))
    expect(easeInOut(0.75)).toBeGreaterThan(easeInOut(0.5))
  })
})
