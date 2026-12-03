import type {
  ChartMetric,
  LedgerResponse,
  PluginConfig,
  SeriesCell,
  SeriesPoint,
  ShareItem,
  SplitDimension,
} from '../protocol.ts'
import { fmtCompact, fmtCost, fmtDuration, fmtExact, fmtSpeed } from './format.ts'
import { SERIES_COLORS } from './icons.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'

function sv<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v))
  }
  return el
}

function isMeanMetric(m: ChartMetric): boolean {
  return m === 'speed' || m === 'ttft'
}

function pointMetricVal(p: SeriesPoint, metric: ChartMetric): number {
  switch (metric) {
    case 'tokens':
      return p.input + p.output + p.cache_read + p.cache_write
    case 'cost':
      return p.cost
    case 'calls':
      return p.calls
    case 'speed':
      return p.tps
    case 'ttft':
      return p.timed > 0 ? p.ttft_ms / p.timed : 0
  }
}

function cellMetricVal(c: SeriesCell | undefined, metric: ChartMetric): number {
  if (!c) return 0
  switch (metric) {
    case 'tokens':
      return c.tokens
    case 'cost':
      return c.cost
    case 'calls':
      return c.calls
    case 'speed':
      return c.tps
    case 'ttft':
      return c.timed > 0 ? c.ttft_ms / c.timed : 0
  }
}

function shareMetricVal(s: ShareItem, metric: ChartMetric): number {
  switch (metric) {
    case 'tokens':
      return s.tokens
    case 'cost':
      return s.cost
    case 'calls':
      return s.calls
    case 'speed':
      return s.tps
    case 'ttft':
      return s.timed > 0 ? s.ttft_ms / s.timed : 0
  }
}

function formatMetricVal(v: number, metric: ChartMetric, cfg: PluginConfig): string {
  switch (metric) {
    case 'tokens':
      return fmtCompact(v)
    case 'cost':
      return fmtCost(v, cfg, true)
    case 'calls':
      return fmtExact(v)
    case 'speed':
      return fmtSpeed(v)
    case 'ttft':
      return fmtDuration(v)
  }
}

/**
 * Fritsch–Carlson monotone cubic spline path (exact port of Magpie's `ledCurve`).
 */
function monotonePath(pts: [number, number][], startCmd = 'M'): string {
  const n = pts.length
  if (!n) return ''
  const f = (v: number) => v.toFixed(1)
  let d = `${startCmd}${f(pts[0][0])} ${f(pts[0][1])}`
  if (n === 1) return d

  const s: number[] = []
  const m: number[] = new Array(n).fill(0)
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0]
    s.push(dx === 0 ? 0 : (pts[i + 1][1] - pts[i][1]) / dx)
  }
  for (let i = 1; i < n - 1; i++) {
    const h0 = pts[i][0] - pts[i - 1][0]
    const h1 = pts[i + 1][0] - pts[i][0]
    const p = (s[i - 1] * h1 + s[i] * h0) / (h0 + h1)
    m[i] =
      s[i - 1] * s[i] <= 0
        ? 0
        : (Math.sign(s[i - 1]) + Math.sign(s[i])) * Math.min(Math.abs(s[i - 1]), Math.abs(s[i]), Math.abs(p) / 2)
  }
  m[0] = n > 2 ? (3 * s[0] - m[1]) / 2 : s[0]
  m[n - 1] = n > 2 ? (3 * s[n - 2] - m[n - 2]) / 2 : s[0]

  for (let i = 0; i < n - 1; i++) {
    const [xa, ya] = pts[i]
    const [xb, yb] = pts[i + 1]
    const dx = (xb - xa) / 3
    d += `C${f(xa + dx)} ${f(ya + dx * m[i])} ${f(xb - dx)} ${f(yb - dx * m[i + 1])} ${f(xb)} ${f(yb)}`
  }
  return d
}

interface ChartCategory {
  id: string
  name: string
  color: string
  value: number
}

function buildCategories(
  shares: readonly ShareItem[],
  metric: ChartMetric,
): { top: ChartCategory[]; colorOf: Map<string, string> } {
  const sorted = [...shares]
    .map((s) => ({ id: s.id, name: s.name, value: shareMetricVal(s, metric) }))
    .filter((s) => s.value > 0)
    .sort((a, b) => b.value - a.value)

  const top: ChartCategory[] = sorted.slice(0, SERIES_COLORS.length).map((s, idx) => ({
    ...s,
    color: SERIES_COLORS[idx],
  }))
  const colorOf = new Map<string, string>()
  for (const c of top) colorOf.set(c.id, c.color)
  return { top, colorOf }
}

let tooltipEl: HTMLDivElement | null = null

function getTooltip(): HTMLDivElement {
  if (!tooltipEl || !tooltipEl.isConnected) {
    tooltipEl = document.createElement('div')
    tooltipEl.className = 'chart-tooltip'
    tooltipEl.hidden = true
    document.body.append(tooltipEl)
  }
  return tooltipEl
}

export function hideChartTooltip(): void {
  if (tooltipEl) tooltipEl.hidden = true
}

function positionTooltip(el: HTMLDivElement, clientX: number, clientY: number): void {
  el.hidden = false
  const rect = el.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  let x = clientX + 12
  let y = clientY - rect.height - 10
  if (x + rect.width > vw - 8) x = Math.max(8, clientX - rect.width - 12)
  if (y < 8) y = Math.min(vh - rect.height - 8, clientY + 14)
  el.style.left = `${x}px`
  el.style.top = `${y}px`
}

export interface TrendChartOptions {
  host: HTMLElement
  ledger: LedgerResponse
  metric: ChartMetric
  split: SplitDimension
  chartStyle: 'bars' | 'line'
  config: PluginConfig
  onPickDay: (day: string) => void
}

export function renderTrendChart(opts: TrendChartOptions): { highlight: (key: string | null) => void } {
  const { host, ledger, metric, split, chartStyle, config, onPickDay } = opts
  host.replaceChildren()
  hideChartTooltip()

  const pts = ledger.series || []
  if (!pts.length) {
    const empty = document.createElement('div')
    empty.className = 'empty-box'
    empty.style.padding = '36px 8px'
    empty.textContent = '当前时段暂无趋势数据'
    host.append(empty)
    return { highlight: () => {} }
  }

  const width = Math.max(260, Math.round(host.clientWidth || 340))
  const height = 152
  const padL = 42
  const padR = 8
  const padT = 10
  const padB = 22
  const plotW = Math.max(80, width - padL - padR)
  const plotH = height - padT - padB

  const shares = ledger.chartBy?.[split] || ledger.by?.[split] || []
  const { top } = buildCategories(shares, metric)
  const meanMode = isMeanMetric(metric)

  // Compute yMax
  let yMax = 0
  for (const p of pts) {
    const v = pointMetricVal(p, metric)
    if (v > yMax) yMax = v
    if (meanMode) {
      for (const c of top) {
        const cv = cellMetricVal(p.by?.[split]?.[c.id], metric)
        if (cv > yMax) yMax = cv
      }
    }
  }
  if (yMax <= 0) yMax = 1
  // Gentle headroom
  yMax = yMax * 1.1

  const Y = (v: number) => padT + plotH - (Math.max(0, v) / yMax) * plotH
  const slotW = plotW / pts.length
  const XCenter = (i: number) => padL + slotW * (i + 0.5)

  const svg = sv('svg', { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none' })

  // Horizontal gridlines + Y labels (3 ticks: 0, 50%, 100%)
  for (const frac of [0, 0.5, 1]) {
    const val = yMax * frac
    const y = Y(val)
    svg.append(sv('line', { x1: padL, y1: y.toFixed(1), x2: width - padR, y2: y.toFixed(1), class: 'chart-grid' }))
    const lbl = sv('text', { x: padL - 5, y: (y + 3).toFixed(1), 'text-anchor': 'end', class: 'chart-axis-text' })
    lbl.textContent = frac === 0 ? '0' : formatMetricVal(val, metric, config)
    svg.append(lbl)
  }

  // X-axis labels (thin out automatically based on container width)
  const maxLabels = Math.max(3, Math.floor(plotW / 54))
  const step = Math.max(1, Math.ceil(pts.length / maxLabels))
  for (let i = 0; i < pts.length; i += step) {
    const lbl = sv('text', {
      x: XCenter(i).toFixed(1),
      y: height - 5,
      'text-anchor': 'middle',
      class: 'chart-axis-text',
    })
    lbl.textContent = pts[i].label
    svg.append(lbl)
  }
  // Always ensure last label is legible if far enough from previous
  const lastIdx = pts.length - 1
  if (lastIdx > 0 && lastIdx % step >= Math.ceil(step / 2)) {
    const lbl = sv('text', {
      x: Math.min(width - padR - 14, XCenter(lastIdx)).toFixed(1),
      y: height - 5,
      'text-anchor': 'middle',
      class: 'chart-axis-text',
    })
    lbl.textContent = pts[lastIdx].label
    svg.append(lbl)
  }

  // Selected day highlight background
  if (ledger.day && ledger.bucket === 'day') {
    pts.forEach((p, i) => {
      if (p.day === ledger.day) {
        svg.append(
          sv('rect', {
            x: (padL + i * slotW).toFixed(1),
            y: padT,
            width: slotW.toFixed(1),
            height: plotH,
            rx: 3,
            class: 'chart-slot-selected',
          }),
        )
      }
    })
  }

  const seriesGroup = sv('g')
  svg.append(seriesGroup)

  const seriesElements: SVGElement[] = []

  if (chartStyle === 'bars' && !meanMode) {
    const barW = Math.max(2, Math.min(26, slotW * 0.72))
    const barOffset = (slotW - barW) / 2

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]
      const totalV = pointMetricVal(p, metric)
      if (totalV <= 0) continue

      let acc = 0
      const bx = padL + i * slotW + barOffset
      let topSum = 0

      for (const c of top) {
        const cv = cellMetricVal(p.by?.[split]?.[c.id], metric)
        if (cv <= 0) continue
        topSum += cv
        const y1 = Y(acc + cv)
        const y0 = Y(acc)
        const h = Math.max(1, y0 - y1)
        const rect = sv('rect', {
          x: bx.toFixed(1),
          y: y1.toFixed(1),
          width: barW.toFixed(1),
          height: h.toFixed(1),
          rx: 1.5,
          fill: c.color,
          class: 'chart-bar-seg chart-series',
          'data-k': c.id,
        })
        seriesGroup.append(rect)
        seriesElements.push(rect)
        acc += cv
      }

      const otherV = Math.max(0, totalV - topSum)
      if (otherV > 0.000001) {
        const y1 = Y(acc + otherV)
        const y0 = Y(acc)
        const h = Math.max(1, y0 - y1)
        const rect = sv('rect', {
          x: bx.toFixed(1),
          y: y1.toFixed(1),
          width: barW.toFixed(1),
          height: h.toFixed(1),
          rx: 1.5,
          fill: 'var(--chart-other)',
          class: 'chart-bar-seg chart-series',
          'data-k': '__other__',
        })
        seriesGroup.append(rect)
        seriesElements.push(rect)
      }
    }
  } else if (chartStyle === 'bars' && meanMode) {
    // Speed / TTFT bar chart: overall bars per slot
    const barW = Math.max(2, Math.min(26, slotW * 0.7))
    const barOffset = (slotW - barW) / 2
    for (let i = 0; i < pts.length; i++) {
      const v = pointMetricVal(pts[i], metric)
      if (v <= 0) continue
      const y1 = Y(v)
      const h = Math.max(1.5, Y(0) - y1)
      const rect = sv('rect', {
        x: (padL + i * slotW + barOffset).toFixed(1),
        y: y1.toFixed(1),
        width: barW.toFixed(1),
        height: h.toFixed(1),
        rx: 2,
        fill: metric === 'speed' ? 'var(--ok)' : 'var(--chart-1)',
        class: 'chart-bar-seg chart-series',
        'data-k': '__all__',
      })
      seriesGroup.append(rect)
      seriesElements.push(rect)
    }
  } else {
    // Line chart (stacked smooth curves for additive metrics, independent lines for speed/ttft)
    const addLineSeries = (
      key: string,
      color: string,
      vals: (number | null)[],
      baseVals: number[] | null,
      dashed = false,
      insertFirst = false,
    ) => {
      const g = sv('g', { class: 'chart-series', 'data-k': key })
      let pathD = ''
      let run: [number, number][] = []
      const dots: [number, number][] = []

      const flush = () => {
        if (run.length === 1 && !dashed) dots.push(run[0])
        if (run.length >= 2) pathD += monotonePath(run)
        run = []
      }

      vals.forEach((v, i) => {
        if (v === null) flush()
        else run.push([XCenter(i), Y(v)])
      })
      flush()

      if (!pathD && !dots.length) return

      if (baseVals && vals.every((v) => v !== null)) {
        const upPts = (vals as number[]).map((v, i): [number, number] => [XCenter(i), Y(v)])
        const dnPts = baseVals.map((v, i): [number, number] => [XCenter(i), Y(v)]).reverse()
        const bandD = `${monotonePath(upPts)}${monotonePath(dnPts, 'L')}Z`
        g.append(sv('path', { d: bandD, fill: color, class: 'chart-band' }))
      }

      if (pathD) {
        g.append(sv('path', { d: pathD, stroke: color, class: `chart-line${dashed ? ' dashed' : ''}` }))
      }
      for (const [cx, cy] of dots) {
        g.append(sv('circle', { cx: cx.toFixed(1), cy: cy.toFixed(1), r: 2.5, fill: color }))
      }

      if (insertFirst && seriesGroup.firstChild) {
        seriesGroup.insertBefore(g, seriesGroup.firstChild)
      } else {
        seriesGroup.append(g)
      }
      seriesElements.push(g)
    }

    if (meanMode) {
      addLineSeries(
        '__all__',
        'var(--orca-muted-foreground, #8e8e93)',
        pts.map((p) => {
          const v = pointMetricVal(p, metric)
          return v > 0 ? v : null
        }),
        null,
        true,
      )
      for (const c of top) {
        addLineSeries(
          c.id,
          c.color,
          pts.map((p) => {
            const v = cellMetricVal(p.by?.[split]?.[c.id], metric)
            return v > 0 ? v : null
          }),
          null,
          false,
        )
      }
    } else {
      let under = pts.map(() => 0)
      const totals = pts.map((p) => pointMetricVal(p, metric))
      const topSeries = top.map((c) => ({
        key: c.id,
        color: c.color,
        vals: pts.map((p) => cellMetricVal(p.by?.[split]?.[c.id], metric)),
      }))
      const otherVals = pts.map((_, i) =>
        Math.max(0, totals[i] - topSeries.reduce((sum, s) => sum + s.vals[i], 0)),
      )
      const allLayers = [...topSeries, { key: '__other__', color: 'var(--chart-other)', vals: otherVals }]
      for (const layer of allLayers) {
        if (!layer.vals.some((v) => v > 0)) continue
        const over = under.map((u, i) => u + layer.vals[i])
        addLineSeries(layer.key, layer.color, over, under, false, true)
        under = over
      }
    }
  }

  // Interactive transparent hit targets per slot (hover tooltip + click-a-day drill-down)
  const hitGroup = sv('g')
  svg.append(hitGroup)

  const showSlotTip = (p: SeriesPoint, ev: MouseEvent) => {
    const tip = getTooltip()
    const totalV = pointMetricVal(p, metric)
    const head = document.createElement('div')
    head.className = 'tt-head'
    const hLeft = document.createElement('span')
    hLeft.textContent = p.day && ledger.bucket === 'day' ? p.day : p.label
    const hRight = document.createElement('span')
    hRight.className = 'num'
    hRight.textContent = totalV > 0 ? formatMetricVal(totalV, metric, config) : '0'
    head.append(hLeft, hRight)

    const rows: HTMLElement[] = [head]
    const breakdown: { name: string; color: string; val: number }[] = []
    let topSum = 0

    for (const c of top) {
      const v = cellMetricVal(p.by?.[split]?.[c.id], metric)
      if (v > 0) {
        breakdown.push({ name: c.name, color: c.color, val: v })
        topSum += v
      }
    }
    if (!meanMode) {
      const rest = Math.max(0, totalV - topSum)
      if (rest > 0.000001) {
        breakdown.push({ name: 'Other', color: 'var(--chart-other)', val: rest })
      }
    }
    breakdown.sort((a, b) => b.val - a.val)

    for (const item of breakdown.slice(0, 6)) {
      const r = document.createElement('div')
      r.className = 'tt-row'
      const left = document.createElement('span')
      left.className = 'tt-name'
      const sw = document.createElement('i')
      sw.className = 'dot-sw'
      sw.style.background = item.color
      const nm = document.createElement('span')
      nm.textContent = item.name
      nm.style.overflow = 'hidden'
      nm.style.textOverflow = 'ellipsis'
      left.append(sw, nm)
      const val = document.createElement('span')
      val.className = 'num'
      val.textContent = formatMetricVal(item.val, metric, config)
      r.append(left, val)
      rows.push(r)
    }

    if (p.calls > 0 && metric !== 'calls') {
      const meta = document.createElement('div')
      meta.className = 'tt-row'
      meta.style.marginTop = '3px'
      meta.style.paddingTop = '3px'
      meta.style.borderTop = '1px solid var(--orca-border, rgba(128,128,128,0.2))'
      meta.style.color = 'var(--orca-muted-foreground)'
      meta.textContent = `${fmtExact(p.calls)} req${p.errors ? ` · ${p.errors} failed` : ''}${ledger.bucket === 'day' && p.day ? ' · 点击筛选该日' : ''}`
      rows.push(meta)
    }

    tip.replaceChildren(...rows)
    positionTooltip(tip, ev.clientX, ev.clientY)
  }

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]
    const hit = sv('rect', {
      x: (padL + i * slotW).toFixed(1),
      y: padT,
      width: slotW.toFixed(1),
      height: plotH,
      class: 'chart-bar-hit',
    })
    hit.addEventListener('mouseenter', (ev) => showSlotTip(p, ev as MouseEvent))
    hit.addEventListener('mousemove', (ev) => showSlotTip(p, ev as MouseEvent))
    hit.addEventListener('mouseleave', hideChartTooltip)
    if (ledger.bucket === 'day' && p.day) {
      hit.addEventListener('click', () => {
        hideChartTooltip()
        onPickDay(p.day!)
      })
    }
    hitGroup.append(hit)
  }

  host.append(svg)

  const highlight = (key: string | null) => {
    if (!key) {
      host.classList.remove('dimmed')
      for (const el of seriesElements) el.classList.remove('hl')
      return
    }
    host.classList.add('dimmed')
    for (const el of seriesElements) {
      el.classList.toggle('hl', el.getAttribute('data-k') === key)
    }
  }

  return { highlight }
}

export interface BreakdownOptions {
  host: HTMLElement
  ledger: LedgerResponse
  metric: ChartMetric
  split: SplitDimension
  pickedId: string
  config: PluginConfig
  onHover: (id: string | null) => void
  onPick: (item: ShareItem) => void
}

export function renderBreakdownRank(opts: BreakdownOptions): void {
  const { host, ledger, metric, split, pickedId, config, onHover, onPick } = opts
  host.replaceChildren()

  const shares = ledger.by?.[split] || []
  const meanMode = isMeanMetric(metric)
  const items = shares
    .map((s) => ({ item: s, val: shareMetricVal(s, metric) }))
    .filter((x) => x.val > 0)
    .sort((a, b) => b.val - a.val)

  if (!items.length) return

  const { colorOf } = buildCategories(ledger.chartBy?.[split] || shares, metric)
  const sum = meanMode ? Math.max(...items.map((x) => x.val), 1) : items.reduce((acc, x) => acc + x.val, 0) || 1
  const maxV = Math.max(...items.map((x) => x.val), 1)

  const list = document.createElement('div')
  list.className = 'rank-list'

  for (const { item, val } of items.slice(0, 8)) {
    const color = colorOf.get(item.id) || 'var(--chart-other)'
    const row = document.createElement('button')
    row.type = 'button'
    row.className = `rank-row${pickedId === item.id ? ' picked' : ''}`
    row.title = `${item.name} · ${fmtExact(item.calls)} req · ${fmtCompact(item.tokens)} tokens · ${fmtCost(item.cost, config, item.cost > 0)}`

    const bar = document.createElement('span')
    bar.className = 'rank-bar-bg'
    bar.style.background = color
    bar.style.width = `${Math.max(2, (val / maxV) * 100).toFixed(1)}%`

    const dot = document.createElement('i')
    dot.className = 'dot-sw'
    dot.style.background = color

    const name = document.createElement('span')
    name.className = 'rank-label'
    name.textContent = item.name

    const valueEl = document.createElement('span')
    valueEl.className = 'rank-val num'
    valueEl.textContent = formatMetricVal(val, metric, config)

    const pctEl = document.createElement('span')
    pctEl.className = 'rank-pct num'
    pctEl.textContent = meanMode
      ? `${fmtExact(item.calls)}次`
      : `${((val / sum) * 100).toFixed((val / sum) * 100 >= 10 ? 0 : 1)}%`

    row.append(bar, dot, name, valueEl, pctEl)
    row.addEventListener('mouseenter', () => onHover(colorOf.has(item.id) ? item.id : '__other__'))
    row.addEventListener('mouseleave', () => onHover(null))
    row.addEventListener('click', () => onPick(item))
    list.append(row)
  }

  host.append(list)
}

export function renderSpeedRanking(
  host: HTMLElement,
  ledger: LedgerResponse,
  mode: 'model' | 'provider',
  onModeChange: (m: 'model' | 'provider') => void,
): void {
  host.replaceChildren()
  const listData = mode === 'model' ? ledger.speeds : ledger.providerSpeeds
  if (!ledger.speeds.length && !ledger.providerSpeeds.length) return

  const head = document.createElement('div')
  head.className = 'speed-head'
  const title = document.createElement('span')
  title.className = 'speed-title'
  title.textContent = `速度榜（中位 · ≥${ledger.speedMin} out）`

  const seg = document.createElement('div')
  seg.className = 'segs'
  for (const [id, label] of [
    ['model', '模型'],
    ['provider', '供应商'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = id === mode ? 'on' : ''
    b.textContent = label
    b.onclick = () => {
      if (id !== mode) onModeChange(id)
    }
    seg.append(b)
  }
  head.append(title, seg)
  host.append(head)

  const list = document.createElement('div')
  list.className = 'speed-list'
  for (const item of listData.slice(0, 6)) {
    const row = document.createElement('div')
    row.className = 'speed-row'
    const nm = document.createElement('span')
    nm.className = 'speed-name'
    nm.textContent =
      mode === 'provider' && 'provider_name' in item ? `${item.name} · ${item.provider_name}` : item.name
    nm.title = nm.textContent

    const tps = document.createElement('span')
    tps.className = 'speed-tps num'
    tps.textContent = item.tps > 0 ? `${Math.round(item.tps)} t/s` : '—'
    tps.title = item.tps > 0 ? `${Math.round(item.tps)} tok/s (${item.tps_n} timed)` : 'No qualifying speed samples'

    const ttft = document.createElement('span')
    ttft.className = 'speed-ttft num'
    ttft.textContent = item.ttft_ms > 0 ? fmtDuration(item.ttft_ms) : '—'
    ttft.title = item.ttft_ms > 0 ? `Median TTFT: ${item.ttft_ms} ms` : 'No TTFT recorded'

    const cnt = document.createElement('span')
    cnt.className = 'speed-n num'
    cnt.textContent = `${item.requests}次`

    row.append(nm, tps, ttft, cnt)
    list.append(row)
  }
  host.append(list)
}
