import type {
  AccountCycleEntry,
  AccountCycleGroup,
  AccountCyclesResponse,
  HeatmapMetric,
  PluginConfig,
} from '../protocol.ts'
import { fmtCompact, fmtCost, fmtExact } from './format.ts'
import { ICONS, svgIcon } from './icons.ts'

export type CyclesViewMode = 'absolute' | 'pct'
export type CyclesRange = '8w' | '24w' | 'all'

export interface CyclesCardOptions {
  data: AccountCyclesResponse | null
  isOpen: boolean
  onlyPast: boolean
  metric: HeatmapMetric
  viewMode: CyclesViewMode
  range: CyclesRange
  focusedAccount: string
  config: PluginConfig
  onToggleOpen: () => void
  onChangeOnlyPast: (onlyPast: boolean) => void
  onChangeMetric: (metric: HeatmapMetric) => void
  onChangeViewMode: (mode: CyclesViewMode) => void
  onChangeRange: (range: CyclesRange) => void
  onFocusAccount: (email: string) => void
  onPickCycle: (entry: AccountCycleEntry) => void
}

export interface MaxQuotaEstimate {
  /** Representative full-cycle value (primary projection). */
  value: number
  /** Lower bound of floating full-cycle capacity across observed cache rates. */
  min: number
  /** Upper bound of floating full-cycle capacity across observed cache rates. */
  max: number
  /** How the baseline budget was calibrated. */
  basis: 'ratio' | 'peak' | 'rough'
  /** Calibrated full-cycle weighted-token units (in×1 + out×6 + cache×0.1) for cache-adjusted projection. */
  budgetWeighted: number
  /** Calibrated full-cycle USD budget used for the cost metric. */
  budgetUsd: number
  /** Highest observed completed-cycle value (when available). */
  peakCompleted: number
  /** Direct ratio projection from the highest-confidence `usedPercent` cycle (when available). */
  ratioProjected: number
  /** The `usedPercent` used for `ratioProjected` (0..100). */
  ratioPct: number
  /** Weighted average cache hit rate (0..1) across this account's cycles. */
  avgCacheHit: number | null
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const HALF_WEEK_MS = 3.5 * 86_400_000
const MIN_RELIABLE_PCT = 10

const CYCLE_SERIES_VARS = [
  'var(--cy-series-1)',
  'var(--cy-series-2)',
  'var(--cy-series-3)',
  'var(--cy-series-4)',
  'var(--cy-series-5)',
  'var(--cy-series-6)',
] as const

const CYCLE_METRICS: readonly [HeatmapMetric, string][] = [
  ['tokens', 'Tokens'],
  ['cost', '花费'],
  ['calls', '请求'],
]

const CYCLE_RANGES: readonly [CyclesRange, string][] = [
  ['8w', '近8周'],
  ['24w', '近24周'],
  ['all', '全部'],
]

const HELP_TOOLTIP = [
  '上轨：实线为实际用量，同色细虚线为随缓存率浮动的满额上限；可切换「占比%」直接对比满额饱和度。',
  '下轨：各账号缓存命中率趋势（与上轨 X 轴严格对齐，便于对照缓存率对满额的影响）。',
  '进行中周期：末端线段为虚线 + 空心圆点，避免未满周造成暴跌错觉。',
  '交互：悬停任意账号或点击底部账号聚焦并显示余量阴影带；点击图表任意周期筛选明细。',
].join('\n')

let cycleSvgSeq = 0

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v))
  }
  return node
}

function fmtMonthDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${String(d.getDate()).padStart(2, '0')}`
}

function fmtDateTimeShort(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

function shortAccountLabel(email: string): string {
  const at = email.indexOf('@')
  return at > 0 ? email.slice(0, at) : email
}

function metricVal(c: AccountCycleEntry, metric: HeatmapMetric): number {
  if (metric === 'cost') return c.cost
  if (metric === 'calls') return c.calls
  return c.tokens
}

function fmtMetricVal(v: number, metric: HeatmapMetric, cfg: PluginConfig): string {
  if (metric === 'cost') return fmtCost(v, cfg, true)
  if (metric === 'calls') return `${fmtCompact(v)}次`
  return fmtCompact(v)
}

function fmtAxisVal(v: number, metric: HeatmapMetric, cfg: PluginConfig): string {
  if (metric === 'cost') return fmtCost(v, cfg, true)
  return fmtCompact(v)
}

/** Returns cache hit rate (0..1) for a single cycle entry, or null when no prompt tokens exist. */
export function cycleCacheHitRate(c: Pick<AccountCycleEntry, 'input' | 'cache'>): number | null {
  const prompt = c.input + c.cache
  if (prompt <= 0) return null
  return Math.max(0, Math.min(1, c.cache / prompt))
}

/**
 * Weighted compute-equivalent token units matching Gemini Pro's 1 : 6 : 0.1 billing ratio
 * (`uncached input × 1 + output × 6 + cached × 0.1`). Immune to unpriced model entries!
 */
export function weightedTokenUnits(c: Pick<AccountCycleEntry, 'input' | 'output' | 'cache'>): number {
  return c.input + c.output * 6 + c.cache * 0.1
}

/**
 * Computes a cycle-specific floating full-cycle capacity for `c` given an account's calibrated
 * full-cycle weighted-token budget (or USD budget for `cost`):
 * - If `c` has reliable `usedPercent >= 10%`, directly uses `metricVal(c) / (usedPercent / 100)`.
 * - Otherwise projects via `budgetWeighted / (weightedTokenUnits(c) / metricVal(c))`, which
 *   naturally rises in high-cache-hit cycles and dips in low-cache-hit cycles.
 */
export function projectCycleFloatingMax(
  c: AccountCycleEntry,
  metric: HeatmapMetric,
  budgetWeighted: number,
  budgetUsd: number,
  fallbackValue: number,
): number {
  const v = metricVal(c, metric)
  if (typeof c.usedPercent === 'number' && c.usedPercent >= MIN_RELIABLE_PCT && v > 0) {
    return v / (c.usedPercent / 100)
  }
  if (metric === 'cost') {
    return budgetUsd > 0 ? budgetUsd : fallbackValue
  }
  const w = weightedTokenUnits(c)
  if (budgetWeighted > 0 && w > 0 && v > 0) {
    const raw = (budgetWeighted / w) * v
    if (fallbackValue > 0 && c.calls < 10) {
      return Math.max(fallbackValue * 0.65, Math.min(fallbackValue * 1.45, raw))
    }
    return raw
  }
  return fallbackValue
}

/**
 * Estimates an account's floating 100% 7-day cycle capacity range for a given metric.
 */
export function estimateAccountMaxQuota(
  group: AccountCycleGroup,
  metric: HeatmapMetric,
  peerBudgetWeighted = 0,
): MaxQuotaEstimate | null {
  let peakCompleted = 0
  let peakCompletedCost = 0
  let peakCompletedWeighted = 0
  let bestRatioCycle: { val: number; cost: number; weighted: number; pct: number } | null = null
  let roughRatioCycle: { val: number; cost: number; weighted: number; pct: number } | null = null
  let sumCache = 0
  let sumPrompt = 0

  for (const c of group.cycles) {
    sumCache += c.cache
    sumPrompt += c.input + c.cache
    const v = metricVal(c, metric)
    if (v <= 0) continue
    const w = weightedTokenUnits(c)
    if (!c.current && v > peakCompleted) peakCompleted = v
    if (!c.current && c.cost > peakCompletedCost) peakCompletedCost = c.cost
    if (!c.current && w > peakCompletedWeighted) peakCompletedWeighted = w

    const pct = c.usedPercent
    if (typeof pct === 'number' && pct >= MIN_RELIABLE_PCT) {
      if (!bestRatioCycle || pct > bestRatioCycle.pct) {
        bestRatioCycle = { val: v, cost: c.cost, weighted: w, pct }
      }
    } else if (typeof pct === 'number' && pct > 0) {
      if (!roughRatioCycle || pct > roughRatioCycle.pct) {
        roughRatioCycle = { val: v, cost: c.cost, weighted: w, pct }
      }
    }
  }

  const avgCacheHit = sumPrompt > 0 ? sumCache / sumPrompt : null
  let basis: 'ratio' | 'peak' | 'rough'
  let primary = 0
  let budgetUsd = 0
  let budgetWeighted = 0
  let ratioProjected = 0
  let ratioPct = 0

  if (bestRatioCycle) {
    basis = 'ratio'
    ratioProjected = bestRatioCycle.val / (bestRatioCycle.pct / 100)
    ratioPct = bestRatioCycle.pct
    primary = ratioProjected
    budgetUsd = bestRatioCycle.cost > 0 ? bestRatioCycle.cost / (bestRatioCycle.pct / 100) : peakCompletedCost
    budgetWeighted =
      bestRatioCycle.weighted > 0 ? bestRatioCycle.weighted / (bestRatioCycle.pct / 100) : peakCompletedWeighted
  } else if (peakCompleted > 0) {
    basis = 'peak'
    primary = peakCompleted
    budgetUsd = peakCompletedCost
    budgetWeighted = peerBudgetWeighted > 0 ? Math.max(peerBudgetWeighted, peakCompletedWeighted) : peakCompletedWeighted
  } else if (roughRatioCycle) {
    basis = 'rough'
    ratioProjected = roughRatioCycle.val / (roughRatioCycle.pct / 100)
    ratioPct = roughRatioCycle.pct
    primary = ratioProjected
    budgetUsd = roughRatioCycle.cost > 0 ? roughRatioCycle.cost / (roughRatioCycle.pct / 100) : 0
    budgetWeighted = roughRatioCycle.weighted > 0 ? roughRatioCycle.weighted / (roughRatioCycle.pct / 100) : 0
  } else {
    return null
  }

  const projectedVals: number[] = []
  for (const c of group.cycles) {
    if (c.calls < 10 && (!c.usedPercent || c.usedPercent < MIN_RELIABLE_PCT)) continue
    const p = projectCycleFloatingMax(c, metric, budgetWeighted, budgetUsd, primary)
    if (p > 0) projectedVals.push(p)
  }
  if (!projectedVals.length) projectedVals.push(primary)
  if (peakCompleted > 0) projectedVals.push(peakCompleted)

  return {
    value: primary,
    min: Math.min(...projectedVals),
    max: Math.max(...projectedVals),
    basis,
    budgetWeighted,
    budgetUsd,
    peakCompleted,
    ratioProjected,
    ratioPct,
    avgCacheHit,
  }
}

function formatRangeText(min: number, max: number, metric: HeatmapMetric, cfg: PluginConfig): string {
  const lo = fmtAxisVal(min, metric, cfg)
  const hi = fmtAxisVal(max, metric, cfg)
  if (lo === hi || max - min <= max * 0.03) return `≈${hi}`
  return `${lo}–${hi}`
}

function formatEstimateDetail(est: MaxQuotaEstimate, metric: HeatmapMetric, cfg: PluginConfig): string {
  const parts: string[] = []
  if (est.basis === 'ratio') {
    parts.push(`实测锚点：按已用 ${est.ratioPct}% 推算 ≈ ${fmtMetricVal(est.ratioProjected, metric, cfg)}`)
  } else if (est.basis === 'peak') {
    parts.push(`峰值基准：历史满周峰值 ≈ ${fmtMetricVal(est.peakCompleted, metric, cfg)}`)
  } else {
    parts.push(`粗略锚点：按已用 ${est.ratioPct}% 推算 ≈ ${fmtMetricVal(est.ratioProjected, metric, cfg)}`)
  }
  if (est.max > est.min * 1.03) {
    parts.push(`随缓存率浮动区间：${fmtMetricVal(est.min, metric, cfg)} ～ ${fmtMetricVal(est.max, metric, cfg)}`)
  }
  if (est.avgCacheHit !== null) {
    parts.push(`平均缓存命中率：${(est.avgCacheHit * 100).toFixed(1)}%`)
  }
  return parts.join('\n')
}

interface CycleSlot {
  anchorStart: number
  anchorEnd: number
  label: string
  entries: Map<string, AccountCycleEntry>
}

function buildChronologicalSlots(
  groups: readonly AccountCycleGroup[],
  onlyPast: boolean,
  range: CyclesRange,
): CycleSlot[] {
  const flat: AccountCycleEntry[] = []
  for (const g of groups) {
    for (const c of g.cycles) {
      if (onlyPast && c.current) continue
      flat.push(c)
    }
  }
  if (!flat.length) return []

  flat.sort((a, b) => a.startAt - b.startAt)

  const slots: CycleSlot[] = []
  for (const c of flat) {
    let target: CycleSlot | null = null
    let bestDist = Infinity
    for (const s of slots) {
      if (s.entries.has(c.email)) continue
      const dist = Math.abs(s.anchorStart - c.startAt)
      if (dist <= HALF_WEEK_MS && dist < bestDist) {
        bestDist = dist
        target = s
      }
    }
    if (!target) {
      target = {
        anchorStart: c.startAt,
        anchorEnd: c.endAt,
        label: fmtMonthDay(c.startAt),
        entries: new Map(),
      }
      slots.push(target)
    }
    target.entries.set(c.email, c)
  }

  slots.sort((a, b) => a.anchorStart - b.anchorStart)
  const cap = range === '8w' ? 8 : range === '24w' ? 24 : slots.length
  return slots.length > cap ? slots.slice(slots.length - cap) : slots
}

interface Point2D {
  x: number
  y: number
  sIdx: number
  current: boolean
}

function pointsAttr(pts: readonly { x: number; y: number }[]): string {
  return pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
}

/**
 * Builds a closed SVG path tracing `topLine` left→right and `botLine` right→left,
 * used for the focused account's remaining-headroom area band.
 */
function areaBandPath(topPts: readonly { x: number; y: number }[], botPts: readonly { x: number; y: number }[]): string {
  if (topPts.length < 2 || topPts.length !== botPts.length) return ''
  const fwd = topPts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const rev = [...botPts]
    .reverse()
    .map((p) => `L${p.x.toFixed(1)},${p.y.toFixed(1)}`)
    .join(' ')
  return `${fwd} ${rev} Z`
}

interface SlotAccountDatum {
  email: string
  color: string
  entry: AccountCycleEntry
  actualVal: number
  floatMax: number
  pctUsed: number | null
  cachePct: number | null
}

function fillUnifiedTooltip(
  tip: HTMLElement,
  slot: CycleSlot,
  items: readonly SlotAccountDatum[],
  metric: HeatmapMetric,
  cfg: PluginConfig,
): void {
  const anyCurrent = items.some((it) => it.entry.current)
  const head = el('div', 'cy-tip-head')
  const titleSpan = el('b', 'num', `${fmtMonthDay(slot.anchorStart)} – ${fmtMonthDay(slot.anchorEnd)}`)
  head.append(titleSpan)
  if (anyCurrent) {
    head.append(el('span', 'cy-tip-badge current', '本周期进行中'))
  }

  const grid = el('div', 'cy-tip-rows')
  for (const it of items) {
    const row = el('div', 'cy-tip-acct')
    const nameRow = el('div', 'cy-tip-acct-name')
    const dot = el('i', 'cy-tip-dot')
    dot.style.background = it.color
    nameRow.append(dot, el('span', '', shortAccountLabel(it.email)))
    if (it.entry.current) {
      nameRow.append(el('span', 'cy-tip-mini-tag', '进行中'))
    } else if (it.entry.usedPercent !== undefined) {
      nameRow.append(el('span', 'cy-tip-mini-tag num', `实测 ${it.entry.usedPercent}%`))
    }

    const metrics = el('div', 'cy-tip-metrics num')
    const cell = (k: string, v: string, hi = false) => {
      const box = el('div', 'cy-tip-cell')
      box.append(el('span', 'cy-tip-k', k), el('span', `cy-tip-v${hi ? ' hi' : ''}`, v))
      return box
    }
    metrics.append(
      cell('实耗', fmtAxisVal(it.actualVal, metric, cfg), true),
      cell('满额', it.floatMax > 0 ? `≈${fmtAxisVal(it.floatMax, metric, cfg)}` : '—'),
      cell('占比', it.pctUsed !== null ? `${Math.round(it.pctUsed)}%` : '—'),
      cell('缓存', it.cachePct !== null ? `${it.cachePct.toFixed(1)}%` : '—'),
    )

    const exactLine = el(
      'div',
      'cy-tip-sub num',
      `${fmtDateTimeShort(it.entry.startAt)}～${fmtDateTimeShort(it.entry.endAt)} · ${fmtExact(it.entry.calls)} 次`,
    )

    row.append(nameRow, metrics, exactLine)
    grid.append(row)
  }

  tip.replaceChildren(head, grid)
}

export function buildCyclesCard(opts: CyclesCardOptions): HTMLElement {
  const card = el('div', 'section-card cycles-card')
  const accounts = opts.data?.accounts || []
  const totalCycles = accounts.reduce(
    (sum, g) => sum + (opts.onlyPast ? g.cycles.filter((c) => !c.current).length : g.cycles.length),
    0,
  )

  // --- Row 1: Section Header (Title + `?` Help + Metric Segs + ViewMode Segs) ---
  const head = el('div', `section-head${opts.isOpen ? '' : ' collapsed'}`)
  const headLeft = el('div', 'cycles-head-left')

  const toggle = el('button', 'collapse-btn')
  toggle.type = 'button'
  toggle.setAttribute('aria-expanded', String(opts.isOpen))
  toggle.append(svgIcon(opts.isOpen ? ICONS.chevDown : ICONS.chevRight, 13, 2))
  toggle.append(el('span', '', '过往周期统计'))
  toggle.onclick = opts.onToggleOpen
  headLeft.append(toggle)

  if (opts.isOpen) {
    const helpBtn = el('span', 'cy-help-ico')
    helpBtn.title = HELP_TOOLTIP
    helpBtn.setAttribute('aria-label', '图表说明')
    helpBtn.append(svgIcon(ICONS.help, 12, 1.75))
    headLeft.append(helpBtn)
  }

  const right = el('div', 'cycles-head-right')
  if (!opts.isOpen) {
    right.append(el('span', 'faint num', `${accounts.length} 账号 · ${totalCycles} 周期`))
    head.append(headLeft, right)
    card.append(head)
    return card
  }

  const metricSeg = el('div', 'segs cy-segs')
  for (const [id, label] of CYCLE_METRICS) {
    const b = el('button', opts.metric === id ? 'on' : '', label)
    b.type = 'button'
    b.onclick = () => {
      if (opts.metric === id) return
      opts.onChangeMetric(id)
    }
    metricSeg.append(b)
  }

  const viewSeg = el('div', 'segs cy-segs')
  for (const [id, label] of [
    ['absolute', '绝对'],
    ['pct', '占比%'],
  ] as const) {
    const b = el('button', opts.viewMode === id ? 'on' : '', label)
    b.type = 'button'
    b.title = id === 'absolute' ? '展示实际用量与动态满额上限' : '按 实际用量 ÷ 动态满额 归一化对比饱和度'
    b.onclick = () => {
      if (opts.viewMode === id) return
      opts.onChangeViewMode(id)
    }
    viewSeg.append(b)
  }

  right.append(metricSeg, viewSeg)
  head.append(headLeft, right)
  card.append(head)

  const body = el('div', 'section-body cycles-body')

  if (!accounts.length) {
    const empty = el('div', 'empty-box analytics-empty')
    empty.append(
      el('strong', '', '暂无分账号周期记录'),
      el('span', '', '检测到带账号归属的 Antigravity 日志或额度重置时间后，将自动绘制双轨周期趋势图。'),
    )
    body.append(empty)
    card.append(body)
    return card
  }

  // --- Row 2: Compact Subbar (Track Line Key + Range Switcher + Past-only Toggle) ---
  const subBar = el('div', 'cycles-subbar')
  const lineKey = el('div', 'cy-line-key')
  if (opts.viewMode === 'absolute') {
    lineKey.append(
      el('span', 'cy-key-item', '实线 用量'),
      el('span', 'cy-key-sep', '·'),
      el('span', 'cy-key-item dashed', '虚线 动态满额'),
    )
  } else {
    lineKey.append(
      el('span', 'cy-key-item', '饱和度 = 用量 ÷ 动态满额'),
      el('span', 'cy-key-sep', '·'),
      el('span', 'cy-key-item dashed', '100% 满额线'),
    )
  }

  const subRight = el('div', 'cycles-subbar-right')
  const rangeSeg = el('div', 'segs cy-segs')
  for (const [id, label] of CYCLE_RANGES) {
    const b = el('button', opts.range === id ? 'on' : '', label)
    b.type = 'button'
    b.onclick = () => {
      if (opts.range === id) return
      opts.onChangeRange(id)
    }
    rangeSeg.append(b)
  }

  const pastBtn = el('button', `cy-past-btn${opts.onlyPast ? ' on' : ''}`, '仅过往')
  pastBtn.type = 'button'
  pastBtn.title = '隐藏当前进行中的周期，仅对比已完结周期'
  pastBtn.onclick = () => opts.onChangeOnlyPast(!opts.onlyPast)

  subRight.append(rangeSeg, pastBtn)
  subBar.append(lineKey, subRight)
  body.append(subBar)

  // --- Calibrate per-account floating budgets (preserved business logic) ---
  const colorByEmail = new Map<string, string>()
  const estByEmail = new Map<string, MaxQuotaEstimate>()
  const calibratedWeighted: number[] = []
  const calibratedUsd: number[] = []

  accounts.forEach((g, idx) => {
    colorByEmail.set(g.email, CYCLE_SERIES_VARS[idx % CYCLE_SERIES_VARS.length])
    const est = estimateAccountMaxQuota(g, opts.metric)
    if (est) {
      estByEmail.set(g.email, est)
      if (est.basis === 'ratio') {
        if (est.budgetWeighted > 0) calibratedWeighted.push(est.budgetWeighted)
        if (est.budgetUsd > 0) calibratedUsd.push(est.budgetUsd)
      }
    }
  })

  const peerBudgetWeighted =
    calibratedWeighted.length > 0 ? calibratedWeighted.reduce((a, b) => a + b, 0) / calibratedWeighted.length : 0
  const peerBudgetUsd =
    calibratedUsd.length > 0 ? calibratedUsd.reduce((a, b) => a + b, 0) / calibratedUsd.length : 0

  if (peerBudgetWeighted > 0) {
    for (const g of accounts) {
      const prev = estByEmail.get(g.email)
      if (prev && prev.basis !== 'ratio') {
        const refined = estimateAccountMaxQuota(g, opts.metric, peerBudgetWeighted)
        if (refined) estByEmail.set(g.email, refined)
      }
    }
  }

  const slots = buildChronologicalSlots(accounts, opts.onlyPast, opts.range)
  if (!slots.length) {
    const empty = el('div', 'empty-box analytics-empty')
    empty.append(
      el('strong', '', '暂无已结束的过往周期'),
      el('span', '', '取消勾选「仅过往」即可查看当前进行中的周期。'),
    )
    body.append(empty)
    card.append(body)
    return card
  }

  // --- Prepare per-slot data & axis scales ---
  const slotData: SlotAccountDatum[][] = []
  let maxTopAbs = 0
  let maxTopPct = 100
  let minCachePct = 100
  let maxCachePct = 0

  for (const slot of slots) {
    const list: SlotAccountDatum[] = []
    for (const g of accounts) {
      const entry = slot.entries.get(g.email)
      if (!entry) continue
      const actualVal = metricVal(entry, opts.metric)
      const est = estByEmail.get(g.email)
      const budgetW = est?.budgetWeighted || peerBudgetWeighted
      const budgetU = est?.basis === 'ratio' ? est.budgetUsd : peerBudgetUsd || est?.budgetUsd || 0
      const floatMax = projectCycleFloatingMax(entry, opts.metric, budgetW, budgetU, est?.value || 0)
      const pctUsed =
        typeof entry.usedPercent === 'number' && entry.usedPercent >= MIN_RELIABLE_PCT
          ? entry.usedPercent
          : floatMax > 0
            ? (actualVal / floatMax) * 100
            : null
      const hit = cycleCacheHitRate(entry)
      const cachePct = hit !== null ? hit * 100 : null

      if (actualVal > maxTopAbs) maxTopAbs = actualVal
      if (floatMax > maxTopAbs) maxTopAbs = floatMax
      if (pctUsed !== null && pctUsed > maxTopPct) maxTopPct = pctUsed
      if (cachePct !== null) {
        if (cachePct < minCachePct) minCachePct = cachePct
        if (cachePct > maxCachePct) maxCachePct = cachePct
      }

      list.push({
        email: g.email,
        color: colorByEmail.get(g.email) || CYCLE_SERIES_VARS[0],
        entry,
        actualVal,
        floatMax,
        pctUsed,
        cachePct,
      })
    }
    slotData.push(list)
  }

  const topMax =
    opts.viewMode === 'pct'
      ? Math.max(105, Math.ceil(maxTopPct / 10) * 10)
      : maxTopAbs > 0
        ? maxTopAbs * 1.12
        : 1

  // Tighten lower track Y-axis strictly to [min - 2%, 100%]
  const hasCacheData = maxCachePct > 0
  const cacheMin = hasCacheData ? Math.max(0, Math.floor(minCachePct - 2)) : 80
  const cacheMax = 100
  const cacheSpan = Math.max(4, cacheMax - cacheMin)

  // --- Shared Dual-Track SVG Geometry (Fixed Height, Responsive Native Width) ---
  const H = 242
  const padL = 44
  const padR = 14
  const xInset = 10

  const topY0 = 14
  const topH = 122 // ~68.5% of combined plot height (122 / 178)
  const topY1 = topY0 + topH // 136
  const sepY = 148
  const botY0 = 164
  const botH = 56 // ~31.5% of combined plot height (56 / 178)
  const botY1 = botY0 + botH // 220

  const yTopOf = (v: number) => topY1 - (Math.max(0, v) / topMax) * topH
  const yBotOf = (pct: number) =>
    botY1 - (Math.max(0, Math.min(cacheSpan, pct - cacheMin)) / cacheSpan) * botH

  const chartBox = el('div', 'cy-chart-box')
  const tip = el('div', 'cy-tip')
  tip.hidden = true

  const svg = svgEl('svg', {
    class: 'cy-svg',
    role: 'img',
    'aria-label': '分账号过往周期上下双轨联动折线图',
  })

  let lockedFocus =
    opts.focusedAccount && accounts.some((a) => a.email === opts.focusedAccount) ? opts.focusedAccount : ''
  let previewFocus = ''
  let seriesGroups = new Map<string, SVGGElement>()

  const applyFocusVisuals = () => {
    const active = previewFocus || lockedFocus
    svg.classList.toggle('has-focus', Boolean(active))
    for (const [email, sg] of seriesGroups.entries()) {
      sg.classList.toggle('is-focused', Boolean(active && email === active))
    }
  }

  let renderedW = 0

  const renderSvg = (rawW: number) => {
    const W = Math.max(280, Math.round(rawW))
    if (W === renderedW) return
    renderedW = W

    const plotLeft = padL + xInset
    const plotRight = W - padR - xInset
    const plotSpan = Math.max(1, plotRight - plotLeft)
    const xOf = (sIdx: number) =>
      slots.length === 1 ? (plotLeft + plotRight) / 2 : plotLeft + (sIdx / (slots.length - 1)) * plotSpan

    svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
    svg.setAttribute('preserveAspectRatio', 'none')
    svg.replaceChildren()
    seriesGroups = new Map<string, SVGGElement>()

    const defs = svgEl('defs')
    svg.append(defs)

    // --- Upper Track Grid & Y-Axis ---
    const topTicks = opts.viewMode === 'pct' ? [0, 50, 100] : [0, topMax / 2, topMax]
    for (const tv of topTicks) {
      const y = yTopOf(tv)
      const is100 = opts.viewMode === 'pct' && tv === 100
      svg.append(
        svgEl('line', {
          x1: padL,
          x2: W - padR,
          y1: y.toFixed(1),
          y2: y.toFixed(1),
          class: tv === 0 ? 'cy-axis-base' : is100 ? 'cy-pct-ceil' : 'cy-grid',
        }),
      )
      const lbl = svgEl('text', {
        x: padL - 6,
        y: (y + 3).toFixed(1),
        'text-anchor': 'end',
        class: `cy-axis-text${is100 ? ' hi' : ''}`,
      })
      lbl.textContent =
        opts.viewMode === 'pct'
          ? `${tv}%`
          : tv === 0
            ? '0'
            : fmtAxisVal(tv, opts.metric, opts.config)
      svg.append(lbl)
    }

    // Subtle track divider & lower-track label (generous separation from upper track 0)
    svg.append(
      svgEl('line', {
        x1: padL,
        x2: W - padR,
        y1: sepY,
        y2: sepY,
        class: 'cy-track-sep',
      }),
    )
    const botTag = svgEl('text', {
      x: padL,
      y: sepY + 11,
      'text-anchor': 'start',
      class: 'cy-track-lbl',
    })
    botTag.textContent = '缓存率'
    svg.append(botTag)

    // --- Lower Track Grid & Y-Axis (Cache Hit Rate %) ---
    for (const pv of [cacheMin, cacheMax]) {
      const y = yBotOf(pv)
      svg.append(
        svgEl('line', {
          x1: padL,
          x2: W - padR,
          y1: y.toFixed(1),
          y2: y.toFixed(1),
          class: pv === cacheMin ? 'cy-axis-base' : 'cy-grid',
        }),
      )
      const lbl = svgEl('text', {
        x: padL - 6,
        y: (y + 3).toFixed(1),
        'text-anchor': 'end',
        class: 'cy-axis-text',
      })
      lbl.textContent = `${pv}%`
      svg.append(lbl)
    }

    // --- Shared X-Axis Date Labels (Responsive Sparse Sampling to Prevent Overlap) ---
    const maxXLabels = W >= 560 ? 8 : 5
    const xStep = Math.max(1, Math.ceil((slots.length - 1) / Math.max(1, Math.min(slots.length, maxXLabels) - 1)))
    for (let i = 0; i < slots.length; i++) {
      const isLast = i === slots.length - 1
      const show = i === 0 || isLast || (i % xStep === 0 && slots.length - 1 - i >= Math.ceil(xStep * 0.6))
      if (!show) continue
      const xLbl = svgEl('text', {
        x: xOf(i).toFixed(1),
        y: H - 6,
        'text-anchor': i === 0 && slots.length > 3 ? 'start' : isLast && slots.length > 3 ? 'end' : 'middle',
        class: 'cy-axis-text',
      })
      xLbl.textContent = slots[i].label
      svg.append(xLbl)
    }

    // --- Build Per-Account Curve Groups (Both Tracks + Focus Headroom Area Band) ---
    for (const g of accounts) {
      const color = colorByEmail.get(g.email) || CYCLE_SERIES_VARS[0]
      const sg = svgEl('g', { class: 'cy-series', 'data-email': g.email })
      sg.style.setProperty('--s-col', color)

      const actualPts: Point2D[] = []
      const maxPts: Point2D[] = []
      const cachePts: Point2D[] = []

      slotData.forEach((items, sIdx) => {
        const it = items.find((d) => d.email === g.email)
        if (!it) return
        const x = xOf(sIdx)
        if (opts.viewMode === 'pct') {
          if (it.pctUsed !== null) {
            actualPts.push({ x, y: yTopOf(it.pctUsed), sIdx, current: it.entry.current })
            maxPts.push({ x, y: yTopOf(100), sIdx, current: it.entry.current })
          }
        } else {
          actualPts.push({ x, y: yTopOf(it.actualVal), sIdx, current: it.entry.current })
          if (it.floatMax > 0) {
            maxPts.push({ x, y: yTopOf(it.floatMax), sIdx, current: it.entry.current })
          }
        }
        if (it.cachePct !== null) {
          cachePts.push({ x, y: yBotOf(it.cachePct), sIdx, current: it.entry.current })
        }
      })

      // 1. Focus-only Headroom Area Band (between Dynamic Max/100% and Actual Usage)
      if (actualPts.length >= 2 && maxPts.length === actualPts.length) {
        const gradId = `cy-band-${++cycleSvgSeq}`
        const grad = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' })
        grad.append(svgEl('stop', { offset: '0%', 'stop-color': color, 'stop-opacity': '0.9' }))
        grad.append(svgEl('stop', { offset: '100%', 'stop-color': color, 'stop-opacity': '0.18' }))
        defs.append(grad)

        const d = areaBandPath(maxPts, actualPts)
        if (d) {
          sg.append(svgEl('path', { d, fill: `url(#${gradId})`, class: 'cy-headroom-band' }))
        }
      }

      // 2. Upper Track: Dynamic Floating Max Line (1px dashed, muted opacity, only in Absolute mode)
      if (opts.viewMode === 'absolute' && maxPts.length >= 2) {
        sg.append(
          svgEl('polyline', {
            points: pointsAttr(maxPts),
            class: 'cy-line-max',
          }),
        )
      } else if (opts.viewMode === 'absolute' && maxPts.length === 1) {
        const p = maxPts[0]
        sg.append(
          svgEl('line', {
            x1: (p.x - 14).toFixed(1),
            x2: (p.x + 14).toFixed(1),
            y1: p.y.toFixed(1),
            y2: p.y.toFixed(1),
            class: 'cy-line-max',
          }),
        )
      }

      // Helper: draw completed solid prefix + dashed tail segment & hollow dot for in-progress cycle
      const appendTrendPath = (pts: readonly Point2D[], solidCls: string, tailCls: string) => {
        if (!pts.length) return
        const last = pts[pts.length - 1]
        const hasCurrentTail = last.current

        if (pts.length === 1) {
          sg.append(
            svgEl('circle', {
              cx: last.x.toFixed(1),
              cy: last.y.toFixed(1),
              r: hasCurrentTail ? 3.2 : 2.8,
              class: hasCurrentTail ? 'cy-node-hollow' : 'cy-node-single',
            }),
          )
          return
        }

        if (hasCurrentTail) {
          const completed = pts.slice(0, pts.length - 1)
          if (completed.length >= 2) {
            sg.append(svgEl('polyline', { points: pointsAttr(completed), class: solidCls }))
          }
          const prev = pts[pts.length - 2]
          sg.append(
            svgEl('line', {
              x1: prev.x.toFixed(1),
              y1: prev.y.toFixed(1),
              x2: last.x.toFixed(1),
              y2: last.y.toFixed(1),
              class: tailCls,
            }),
          )
          sg.append(
            svgEl('circle', {
              cx: last.x.toFixed(1),
              cy: last.y.toFixed(1),
              r: 3.1,
              class: 'cy-node-hollow',
            }),
          )
        } else {
          sg.append(svgEl('polyline', { points: pointsAttr(pts), class: solidCls }))
        }
      }

      // 3. Upper Track: Actual Usage / Saturation Line (2px solid + dashed tail for current)
      appendTrendPath(actualPts, 'cy-line-actual', 'cy-line-actual-tail')

      // 4. Lower Track: Cache Hit Rate Line (1.75px solid + dashed tail for current)
      appendTrendPath(cachePts, 'cy-line-cache', 'cy-line-cache-tail')

      svg.append(sg)
      seriesGroups.set(g.email, sg)
    }

    // --- Hover Crosshair & Active Highlight Nodes Layer (Spans Both Tracks) ---
    const hoverLayer = svgEl('g', { class: 'cy-hover-layer' })
    const crosshair = svgEl('line', {
      x1: 0,
      x2: 0,
      y1: topY0,
      y2: botY1,
      class: 'cy-crosshair',
    })
    crosshair.style.display = 'none'
    hoverLayer.append(crosshair)
    const hoverDotsLayer = svgEl('g', { class: 'cy-hover-dots' })
    hoverLayer.append(hoverDotsLayer)
    svg.append(hoverLayer)

    const showSlotHover = (sIdx: number) => {
      const items = slotData[sIdx]
      if (!items || !items.length) return
      const active = previewFocus || lockedFocus
      const shownItems = active ? items.filter((it) => it.email === active) : items
      const tipItems = shownItems.length ? shownItems : items

      const x = xOf(sIdx)
      crosshair.setAttribute('x1', x.toFixed(1))
      crosshair.setAttribute('x2', x.toFixed(1))
      crosshair.style.display = ''

      hoverDotsLayer.replaceChildren()
      for (const it of tipItems) {
        const topY =
          opts.viewMode === 'pct'
            ? it.pctUsed !== null
              ? yTopOf(it.pctUsed)
              : null
            : yTopOf(it.actualVal)
        if (topY !== null) {
          const dTop = svgEl('circle', {
            cx: x.toFixed(1),
            cy: topY.toFixed(1),
            r: 3.8,
            class: it.entry.current ? 'cy-hover-dot hollow' : 'cy-hover-dot',
          })
          dTop.style.setProperty('--s-col', it.color)
          hoverDotsLayer.append(dTop)
        }
        if (it.cachePct !== null) {
          const dBot = svgEl('circle', {
            cx: x.toFixed(1),
            cy: yBotOf(it.cachePct).toFixed(1),
            r: 3.3,
            class: it.entry.current ? 'cy-hover-dot hollow' : 'cy-hover-dot',
          })
          dBot.style.setProperty('--s-col', it.color)
          hoverDotsLayer.append(dBot)
        }
      }

      fillUnifiedTooltip(tip, slots[sIdx], tipItems, opts.metric, opts.config)
      tip.hidden = false

      const boxRect = chartBox.getBoundingClientRect()
      const svgRect = svg.getBoundingClientRect()
      const pxX = (x / W) * svgRect.width + (svgRect.left - boxRect.left)
      const tw = tip.offsetWidth
      const th = tip.offsetHeight

      let left = pxX + 12
      if (left + tw > boxRect.width - 4) {
        left = pxX - tw - 12
      }
      left = Math.max(4, Math.min(boxRect.width - tw - 4, left))
      const top = Math.max(4, Math.min(boxRect.height - th - 4, 8))
      tip.style.left = `${Math.round(left)}px`
      tip.style.top = `${Math.round(top)}px`
    }

    const hideSlotHover = () => {
      crosshair.style.display = 'none'
      hoverDotsLayer.replaceChildren()
      tip.hidden = true
    }

    // Hit bands covering the entire dual-track width smoothly
    for (let sIdx = 0; sIdx < slots.length; sIdx++) {
      const cx = xOf(sIdx)
      const leftEdge = sIdx === 0 ? padL : (xOf(sIdx - 1) + cx) / 2
      const rightEdge = sIdx === slots.length - 1 ? W - padR : (cx + xOf(sIdx + 1)) / 2
      const hit = svgEl('rect', {
        x: leftEdge.toFixed(1),
        y: topY0,
        width: Math.max(4, rightEdge - leftEdge).toFixed(1),
        height: botY1 - topY0,
        fill: 'transparent',
        class: 'cy-hit-col',
        tabindex: 0,
        role: 'button',
        'aria-label': `周期 ${slots[sIdx].label}`,
      })
      hit.addEventListener('pointerenter', () => showSlotHover(sIdx))
      hit.addEventListener('focus', () => showSlotHover(sIdx))
      hit.addEventListener('blur', hideSlotHover)
      hit.addEventListener('click', () => {
        const items = slotData[sIdx]
        if (!items.length) return
        const preferred = (lockedFocus && items.find((it) => it.email === lockedFocus)) || items[0]
        hideSlotHover()
        opts.onPickCycle(preferred.entry)
      })
      hit.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          const items = slotData[sIdx]
          if (!items.length) return
          const preferred = (lockedFocus && items.find((it) => it.email === lockedFocus)) || items[0]
          hideSlotHover()
          opts.onPickCycle(preferred.entry)
        }
      })
      svg.append(hit)
    }

    svg.onpointerleave = hideSlotHover
    applyFocusVisuals()
  }

  const initialW =
    typeof document !== 'undefined' && document.documentElement?.clientWidth > 0
      ? Math.max(280, document.documentElement.clientWidth - 44)
      : 420
  renderSvg(initialW)

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver((entries) => {
      if (!chartBox.isConnected) {
        ro.disconnect()
        return
      }
      const cw = entries[0]?.contentRect?.width
      if (cw && cw > 100) renderSvg(cw)
    })
    ro.observe(chartBox)
  }

  chartBox.append(svg, tip)
  body.append(chartBox)

  // --- Slim Interactive Bottom Account Legend (Dual-purpose: Summary + Focus Filter) ---
  const legend = el('div', 'cy-legend')
  for (const g of accounts) {
    const rows = opts.onlyPast ? g.cycles.filter((c) => !c.current) : g.cycles
    if (!rows.length) continue
    const sumVal = rows.reduce((a, c) => a + metricVal(c, opts.metric), 0)
    const est = estByEmail.get(g.email)
    const isLocked = lockedFocus === g.email
    const isDimmed = Boolean(lockedFocus && lockedFocus !== g.email)

    const item = el('button', `cy-leg-item${isLocked ? ' is-focused' : ''}${isDimmed ? ' is-dimmed' : ''}`)
    item.type = 'button'
    item.title = est
      ? `${g.email}\n${formatEstimateDetail(est, opts.metric, opts.config)}\n点击聚焦并显示余量阴影带（再次点击恢复全部）`
      : `${g.email}（点击聚焦单账号）`

    item.addEventListener('pointerenter', () => {
      if (lockedFocus) return
      previewFocus = g.email
      applyFocusVisuals()
    })
    item.addEventListener('pointerleave', () => {
      if (!previewFocus) return
      previewFocus = ''
      applyFocusVisuals()
    })
    item.onclick = () => {
      previewFocus = ''
      lockedFocus = lockedFocus === g.email ? '' : g.email
      opts.onFocusAccount(lockedFocus)
    }

    const leftPart = el('span', 'cy-leg-left')
    const dot = el('i', 'cy-leg-dot')
    dot.style.background = colorByEmail.get(g.email) || CYCLE_SERIES_VARS[0]
    leftPart.append(dot, el('span', 'cy-leg-email', shortAccountLabel(g.email)))

    const cols = el('span', 'cy-leg-cols num')
    cols.append(
      el('span', 'cy-leg-total', fmtAxisVal(sumVal, opts.metric, opts.config)),
      el('span', 'cy-leg-cache', est?.avgCacheHit != null ? `${(est.avgCacheHit * 100).toFixed(1)}%` : '—'),
      el(
        'span',
        'cy-leg-max',
        est ? `满额 ${formatRangeText(est.min, est.max, opts.metric, opts.config)}` : '—',
      ),
    )

    item.append(leftPart, cols)
    legend.append(item)
  }

  body.append(legend)
  card.append(body)
  return card
}
