import type { HeatmapDay, HeatmapMetric, HeatmapRange, HeatmapResponse, PluginConfig } from '../protocol.ts'
import { fmtCompact, fmtCost, fmtExact } from './format.ts'
import { ICONS, svgIcon } from './icons.ts'

const HEAT_METRICS: readonly [HeatmapMetric, string][] = [
  ['tokens', 'Tokens'],
  ['calls', '请求'],
  ['cost', '花费'],
]

const HEAT_RANGES: readonly { id: HeatmapRange; short: string; label: string; weeks: number; title: string }[] = [
  { id: '3m', short: '近3月', label: '近 3 月', weeks: 13, title: '优先显示近 3 个月（13 周）' },
  { id: '6m', short: '半年', label: '近半年', weeks: 26, title: '显示近半年（26 周）' },
  { id: '1y', short: '1年', label: '近 1 年', weeks: 53, title: '显示近 1 年（53 周）' },
]

const WEEKDAY_LABELS = ['一', '', '三', '', '五', '', '日'] as const

let activeHeatResizeObs: ResizeObserver | null = null

interface CalendarDay extends HeatmapDay {
  day: Date
}

export interface HeatmapCardOptions {
  heatmap: HeatmapResponse | null
  metric: HeatmapMetric
  range: HeatmapRange
  isOpen: boolean
  selectedDay: string
  config: PluginConfig
  onToggleOpen: () => void
  onChangeMetric: (m: HeatmapMetric) => void
  onChangeRange: (r: HeatmapRange) => void
  onPickDay: (day: string) => void
}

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

function parseIsoDay(s: string): Date {
  const [y, m, d] = s.split('-').map(Number)
  return new Date(y, (m || 1) - 1, d || 1)
}

function formatIsoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * Slices a Monday-aligned day sequence to the trailing `range` window while
 * preserving Monday alignment (index 0 is always a Monday).
 */
export function sliceHeatmapDays<T>(allDays: readonly T[], range: HeatmapRange): T[] {
  const meta = HEAT_RANGES.find((r) => r.id === range)
  if (!meta || range === '1y') return allDays.slice()
  const totalWeeks = Math.ceil(allDays.length / 7)
  if (totalWeeks <= meta.weeks) return allDays.slice()
  const startIdx = (totalWeeks - meta.weeks) * 7
  return allDays.slice(startIdx)
}

/**
 * Exact Magpie quantile level grading (#1921):
 * - 0 for zero/negative values
 * - <8 active days: proportional to busiest day (avoids sparse quartile distortion)
 * - >=8 active days: 25% / 50% / 75% / max quartiles
 */
export function heatLevels(values: readonly number[]): (v: number) => 0 | 1 | 2 | 3 | 4 {
  const nz = values.filter((v) => v > 0).sort((a, b) => a - b)
  if (!nz.length) return () => 0
  if (nz.length < 8) {
    const most = nz[nz.length - 1]
    return (v) => (v <= 0 ? 0 : (Math.min(4, Math.max(1, Math.ceil((4 * v) / most - 1e-9))) as 1 | 2 | 3 | 4))
  }
  const q = (p: number) => nz[Math.min(nz.length - 1, Math.floor(p * nz.length))]
  const a = q(0.25)
  const b = q(0.5)
  const c = q(0.75)
  const top = nz[nz.length - 1]
  return (v) => (v <= 0 ? 0 : v >= top ? 4 : v <= a ? 1 : v <= b ? 2 : v <= c ? 3 : 4)
}

function metricVal(d: HeatmapDay, metric: HeatmapMetric): number {
  if (metric === 'cost') return d.cost
  if (metric === 'calls') return d.calls
  return d.tokens
}

function computeStreak(days: readonly CalendarDay[]): number {
  // Count consecutive active days ending today (or yesterday if today has no calls yet)
  let end = days.length - 1
  if (end >= 0 && days[end].calls === 0) end -= 1
  let streak = 0
  for (let i = end; i >= 0; i--) {
    if (days[i].calls > 0) streak++
    else break
  }
  return streak
}

function buildLegend(): HTMLElement {
  const wrap = el('span', 'heat-legend')
  wrap.append(el('span', '', '少'))
  for (let lv = 0; lv <= 4; lv++) {
    wrap.append(el('i', `l${lv}`))
  }
  wrap.append(el('span', '', '多'))
  return wrap
}

function fillTooltip(
  tip: HTMLElement,
  x: CalendarDay,
  isToday: boolean,
  metric: HeatmapMetric,
  cfg: PluginConfig,
): void {
  const dateText = x.day.toLocaleDateString('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    weekday: 'short',
  })
  const b = el('b', '', isToday ? `${dateText} · 今天` : dateText)
  if (!x.calls) {
    tip.replaceChildren(b, el('span', '', '无请求'))
    return
  }

  const parts: string[] = [`${fmtCompact(x.tokens)} tokens`, `${fmtExact(x.calls)} 次请求`]
  if (x.cost > 0) {
    parts.push(fmtCost(x.cost, cfg, true))
  }
  const idx = metric === 'tokens' ? 0 : metric === 'calls' ? 1 : 2
  if (idx > 0 && parts[idx]) {
    const [picked] = parts.splice(idx, 1)
    parts.unshift(picked)
  }
  tip.replaceChildren(b, el('span', '', parts.join(' · ')))
}

export function buildHeatmapCard(opts: HeatmapCardOptions): HTMLElement | null {
  if (activeHeatResizeObs) {
    activeHeatResizeObs.disconnect()
    activeHeatResizeObs = null
  }

  const h = opts.heatmap
  if (!h || !h.from || !h.to) return null

  const byDate = new Map<string, HeatmapDay>(h.days.map((d) => [d.date, d]))
  const totalActiveCount = h.days.filter((d) => d.calls > 0).length
  if (totalActiveCount === 0) return null

  // Expand calendar days from Monday `h.from` through `h.to`
  const first = parseIsoDay(h.from)
  const last = parseIsoDay(h.to)
  const allDays: CalendarDay[] = []
  for (const d = new Date(first); d <= last; d.setDate(d.getDate() + 1)) {
    const iso = formatIsoDay(d)
    const hit = byDate.get(iso)
    allDays.push({
      date: iso,
      calls: hit?.calls || 0,
      tokens: hit?.tokens || 0,
      cost: hit?.cost || 0,
      unpriced: hit?.unpriced,
      day: new Date(d),
    })
  }

  const rangeMeta = HEAT_RANGES.find((r) => r.id === opts.range) || HEAT_RANGES[0]
  const days = sliceHeatmapDays(allDays, rangeMeta.id)
  const activeCount = days.filter((d) => d.calls > 0).length

  const card = el('div', `section-card heat-card heat-m-${opts.metric} heat-r-${rangeMeta.id}`)

  const head = el('div', `section-head${opts.isOpen ? '' : ' collapsed'}`)
  const toggle = el('button', 'collapse-btn')
  toggle.type = 'button'
  toggle.setAttribute('aria-expanded', String(opts.isOpen))
  toggle.append(svgIcon(opts.isOpen ? ICONS.chevDown : ICONS.chevRight, 13, 2))
  toggle.append(el('span', '', '活跃热力图'))
  toggle.onclick = opts.onToggleOpen

  const right = el('div', 'heat-head-right')

  if (!opts.isOpen) {
    right.append(el('span', 'faint num', `${rangeMeta.label} · ${activeCount} 天活跃`))
    head.append(toggle, right)
    card.append(head)
    return card
  }

  const rangeSeg = el('div', 'segs heat-range-segs')
  for (const r of HEAT_RANGES) {
    const b = el('button', r.id === rangeMeta.id ? 'on' : '', r.short)
    b.type = 'button'
    b.title = r.title
    b.onclick = () => {
      if (r.id === rangeMeta.id) return
      opts.onChangeRange(r.id)
    }
    rangeSeg.append(b)
  }

  const metricSeg = el('div', 'segs')
  for (const [id, label] of HEAT_METRICS) {
    const b = el('button', id === opts.metric ? 'on' : '', label)
    b.type = 'button'
    b.onclick = () => {
      if (id === opts.metric) return
      opts.onChangeMetric(id)
    }
    metricSeg.append(b)
  }

  right.append(rangeSeg, metricSeg)
  head.append(toggle, right)
  card.append(head)

  const levelOf = heatLevels(days.map((d) => metricVal(d, opts.metric)))
  const weeks = Math.ceil(days.length / 7)

  const body = el('div', 'section-body heat-body')
  const scroll = el('div', 'heat-scroll')
  const grid = el('div', 'heat-grid')
  grid.setAttribute('role', 'img')
  grid.setAttribute('aria-label', `${rangeMeta.label} AI 用量活跃热力图`)
  grid.style.setProperty('--wk', String(weeks))

  // Left sticky weekday axis (Monday on top, every other row labeled)
  for (let i = 0; i < 7; i++) {
    const wd = el('span', 'wd', WEEKDAY_LABELS[i])
    wd.style.gridArea = `${i + 2} / 1`
    grid.append(wd)
  }

  // Month labels: anchor each month on the exact week containing its 1st day
  // so the current month label (e.g. 12月) is always visible even early in the month.
  const monthLabels: { el: HTMLElement; w: number }[] = []
  const minMonthGap = weeks <= 16 ? 2 : 3
  const maxLabelWeek = weeks <= 16 ? weeks - 1 : weeks - 2
  const weekStartsMonth = new Map<number, number>()
  for (let idx = 0; idx < days.length; idx++) {
    if (days[idx].day.getDate() === 1) {
      weekStartsMonth.set(Math.floor(idx / 7), days[idx].day.getMonth())
    }
  }

  // Add starting month at week 0 when it covers at least ~2 weeks before the next month label
  if (days.length > 0 && !weekStartsMonth.has(0) && !weekStartsMonth.has(1) && days[0].day.getDate() <= 16) {
    const mEl = el('span', 'mo', `${days[0].day.getMonth() + 1}月`)
    monthLabels.push({ el: mEl, w: 0 })
    grid.append(mEl)
  }

  for (let w = 0; w < weeks; w++) {
    const m = weekStartsMonth.get(w)
    if (m === undefined) continue
    const lastLabel = monthLabels[monthLabels.length - 1]
    if (w <= maxLabelWeek && (!lastLabel || w - lastLabel.w >= minMonthGap)) {
      const mEl = el('span', 'mo', `${m + 1}月`)
      monthLabels.push({ el: mEl, w })
      grid.append(mEl)
    }
  }

  let peakDay: CalendarDay | null = null
  let peakVal = 0

  days.forEach((x, idx) => {
    const w = Math.floor(idx / 7)
    const wd = idx % 7
    const val = metricVal(x, opts.metric)
    if (val > peakVal) {
      peakVal = val
      peakDay = x
    }

    const lv = levelOf(val)
    const isToday = x.date === h.to
    const cls = `l${lv}${x.calls > 0 ? ' has' : ''}${isToday ? ' today' : ''}${opts.selectedDay === x.date ? ' picked' : ''}`
    const cell = el('i', cls)
    cell.dataset.date = x.date
    cell.style.gridArea = `${wd + 2} / ${w + 2}`
    ;(cell as HTMLElement & { _day?: CalendarDay })._day = x
    grid.append(cell)
  })

  monthLabels.forEach((item, i) => {
    const nextW = monthLabels[i + 1]?.w ?? weeks
    item.el.style.gridArea = `1 / ${item.w + 2} / 2 / ${nextW + 2}`
  })

  // Floating tooltip (Magpie style)
  const tip = el('div', 'heat-tip')
  tip.hidden = true

  const showTip = (cell: HTMLElement) => {
    const data = (cell as HTMLElement & { _day?: CalendarDay })._day
    if (!data) return
    fillTooltip(tip, data, data.date === h.to, opts.metric, opts.config)
    tip.hidden = false
    const cb = card.getBoundingClientRect()
    const r = cell.getBoundingClientRect()
    const tw = tip.offsetWidth
    const th = tip.offsetHeight
    const left = Math.max(6, Math.min(cb.width - tw - 6, r.left - cb.left + r.width / 2 - tw / 2))
    let top = r.top - cb.top - th - 6
    if (top < 4) top = r.bottom - cb.top + 6
    tip.style.left = `${Math.round(left)}px`
    tip.style.top = `${Math.round(top)}px`
  }

  grid.addEventListener('pointerover', (e) => {
    const target = e.target as HTMLElement | null
    if (target && target.dataset?.date) showTip(target)
  })
  grid.addEventListener('pointerleave', () => {
    tip.hidden = true
  })
  grid.addEventListener('click', (e) => {
    const target = e.target as HTMLElement | null
    const data = target ? (target as HTMLElement & { _day?: CalendarDay })._day : undefined
    if (!data || data.calls <= 0) return
    tip.hidden = true
    opts.onPickDay(data.date)
  })
  scroll.addEventListener('scroll', () => {
    tip.hidden = true
  })

  scroll.append(grid)
  body.append(scroll)

  // Footer: summary stats + Magpie Less..More legend
  const foot = el('div', 'heat-foot')
  const streak = computeStreak(allDays)
  const statParts: string[] = []
  if (activeCount === 0) {
    statParts.push(`${rangeMeta.label}无记录`)
  } else {
    statParts.push(`${activeCount} 天活跃`)
    if (streak > 0) statParts.push(`连续 ${streak} 天`)
    if (peakDay && peakVal > 0) {
      const peakFmt =
        opts.metric === 'cost'
          ? fmtCost(peakVal, opts.config, true)
          : opts.metric === 'calls'
            ? `${fmtExact(peakVal)} 次`
            : fmtCompact(peakVal)
      statParts.push(`峰值 ${peakFmt}`)
    }
  }
  foot.append(el('span', 'heat-stats num', statParts.join(' · ')), buildLegend())
  body.append(foot)

  card.append(body, tip)

  // Always keep the newest (current) week in view on mount and panel resize
  // until the user explicitly scrolls back into older history.
  let userScrolled = false
  const markUserScroll = () => {
    userScrolled = true
  }
  scroll.addEventListener('wheel', markUserScroll, { passive: true })
  scroll.addEventListener('pointerdown', markUserScroll, { passive: true })
  scroll.addEventListener('touchstart', markUserScroll, { passive: true })

  const snapToNewest = () => {
    if (!scroll.isConnected || userScrolled) return
    if (scroll.scrollWidth > scroll.clientWidth) {
      scroll.scrollLeft = scroll.scrollWidth
    }
  }
  requestAnimationFrame(() => {
    snapToNewest()
    requestAnimationFrame(snapToNewest)
  })
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (!scroll.isConnected) {
        ro.disconnect()
        return
      }
      snapToNewest()
    })
    ro.observe(scroll)
    activeHeatResizeObs = ro
  }

  return card
}
