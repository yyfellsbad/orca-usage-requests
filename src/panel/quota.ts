import type {
  AgyAccountStatus,
  AgyProcessInfo,
  AgyProfileQuotaBucket,
  AgyProfileQuotaCache,
  AgyProfileWeeklyUsage,
  AgyQuotaBucket,
  AgyQuotaSnapshot,
  AgyWakeupState,
  PluginConfig,
  SeriesPoint,
  Totals,
} from '../protocol.ts'
import { cacheHitRate } from '../core/metrics.ts'
import { fmtCompact, fmtCost, fmtDuration, fmtExact, fmtPct } from './format.ts'
import { ICONS, svgIcon } from './icons.ts'

export interface PendingProcessGuard {
  kind: 'switch' | 'prepareLogin' | 'switchAndWake'
  targetEmail?: string
  processes: AgyProcessInfo[]
  message: string
}

export interface AccountNotice {
  tone: 'ok' | 'err'
  text: string
}

export interface QuotaCardOptions {
  snapshot: AgyQuotaSnapshot | null
  accountStatus: AgyAccountStatus | null
  wakeupState: AgyWakeupState | null
  totals?: Totals | null
  series?: SeriesPoint[]
  config: PluginConfig
  loading: boolean
  accountBusy: string
  accountNotice: AccountNotice | null
  pendingGuard: PendingProcessGuard | null
  confirmRemoveEmail: string
  isOpen: boolean
  showUsed: boolean
  show3p: boolean
  onToggleOpen: () => void
  onToggleMode: () => void
  onToggle3p: () => void
  onToggleWakeup: () => void
  onTriggerWakeup: (email?: string, stopProcesses?: boolean) => void
  onRespondWakeup?: (action: 'confirm' | 'snooze' | 'skip') => void
  onRefresh: () => void
  onSaveCurrent: () => void
  onSwitchAccount: (email: string, stopProcesses?: boolean) => void
  onPrepareLogin: (stopProcesses?: boolean) => void
  onRemoveProfile: (email: string) => void
  onSetConfirmRemove: (email: string) => void
  onDismissNotice: () => void
  onRecheckProcesses: () => void
  onCancelGuard: () => void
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

function shortWindowLabel(b: AgyQuotaBucket): string {
  if (b.window === '5h') return '5 小时'
  if (b.window === 'weekly') return '每周'
  return b.name
}

function formatCountdown(resetsAt: number | null): string {
  if (!resetsAt) return '满额 / 未计时'
  const diffMs = resetsAt - Date.now()
  if (diffMs <= 0) return '即将重置'
  const totalMin = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${days}d ${hours}h 后重置`
  if (hours > 0) return `${hours}h ${mins}m 后重置`
  return `${mins}m 后重置`
}

function formatCompactCountdown(resetsAt: number | null, now = Date.now()): string {
  if (!resetsAt) return ''
  const diffMs = resetsAt - now
  if (diffMs <= 0) return '已重置'
  const totalMin = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) return `${days}d${hours}h`
  if (hours > 0) return `${hours}h${mins}m`
  return `${mins}m`
}

function formatShortTime(ts: number, now = Date.now()): string {
  const d = new Date(ts)
  const cur = new Date(now)
  const sameDay =
    d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()
  const hhmm = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
  if (sameDay) return hhmm
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hhmm}`
}

function pickSummaryBuckets(cache: AgyProfileQuotaCache): AgyProfileQuotaBucket[] {
  let b5h: AgyProfileQuotaBucket | null = null
  let b7d: AgyProfileQuotaBucket | null = null
  for (const b of cache.buckets) {
    if (b.window === '5h') {
      if (!b5h || b.remainingPercent < b5h.remainingPercent) b5h = b
    } else if (b.window === 'weekly') {
      if (!b7d || b.remainingPercent < b7d.remainingPercent) b7d = b
    }
  }
  const out: AgyProfileQuotaBucket[] = []
  if (b5h) out.push(b5h)
  if (b7d) out.push(b7d)
  if (out.length === 0 && cache.buckets.length > 0) out.push(cache.buckets[0])
  return out
}

function formatProfileQuotaTooltip(cache: AgyProfileQuotaCache, showUsed: boolean, now = Date.now()): string {
  const lines: string[] = []
  for (const b of cache.buckets) {
    const win = b.window === 'weekly' ? '每周' : b.window === '5h' ? '5h' : b.window || b.id
    const shortGrp = b.group.replace(/\s+models?$/i, '')
    const resetExpired = b.resetsAt !== null && b.resetsAt <= now
    const pct = showUsed ? `${b.usedPercent}% 已用` : `${b.remainingPercent}% 剩余`
    const resetPart = b.resetsAt
      ? resetExpired
        ? '已过重置时间'
        : `重置 ${new Date(b.resetsAt).toLocaleString()}`
      : '满额/未计时'
    lines.push(`• ${shortGrp} ${win}: ${pct}（${resetPart}）`)
  }
  lines.push(`刷新于：${new Date(cache.updatedAt).toLocaleString()}`)
  return lines.join('\n')
}

function resolveAccountCacheStats(u: AgyProfileWeeklyUsage): {
  scope: 'cycle' | '7d'
  rate: number | null
  cacheRead: number
  prompt: number
} {
  const hasCycle = u.cycleStartAt !== undefined && u.cycleTokens !== undefined
  if (hasCycle) {
    if (u.cycleCacheHitRate !== undefined) {
      return {
        scope: 'cycle',
        rate: u.cycleCacheHitRate,
        cacheRead: u.cycleCacheRead ?? u.cycleCache ?? 0,
        prompt: u.cycleCachePrompt ?? (u.cycleInput || 0) + (u.cycleCache || 0),
      }
    }
    const prompt = (u.cycleInput || 0) + (u.cycleCache || 0)
    return {
      scope: 'cycle',
      rate: prompt > 0 ? (u.cycleCache || 0) / prompt : null,
      cacheRead: u.cycleCache || 0,
      prompt,
    }
  }
  if (u.cacheHitRate7d !== undefined) {
    return {
      scope: '7d',
      rate: u.cacheHitRate7d,
      cacheRead: u.cacheRead7d ?? u.cache7d,
      prompt: u.cachePrompt7d ?? u.input7d + u.cache7d,
    }
  }
  const prompt7d = u.input7d + u.cache7d
  return {
    scope: '7d',
    rate: prompt7d > 0 ? u.cache7d / prompt7d : null,
    cacheRead: u.cache7d,
    prompt: prompt7d,
  }
}

function cacheTone(rate: number | null): 'ok' | 'warn' | 'bad' | 'muted' {
  if (rate === null) return 'muted'
  if (rate >= 0.85) return 'ok'
  if (rate >= 0.6) return 'warn'
  return 'bad'
}

function formatWeeklyUsageTooltip(u: AgyProfileWeeklyUsage, config: PluginConfig): string {
  const lines: string[] = []
  const cStats = resolveAccountCacheStats(u)
  if (u.cycleStartAt !== undefined && u.cycleTokens !== undefined) {
    const startLabel = new Date(u.cycleStartAt).toLocaleString(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    lines.push(`本 7d 周期总 Tokens（${startLabel} 起）：${fmtCompact(u.cycleTokens)}（${fmtExact(u.cycleTokens)}）`)
    lines.push(
      `• 输入 ${fmtCompact(u.cycleInput || 0)} · 输出 ${fmtCompact(u.cycleOutput || 0)} · 缓存 ${fmtCompact(u.cycleCache || 0)}`,
    )
    if (cStats.rate !== null && cStats.prompt > 0) {
      lines.push(
        `• 周期缓存命中：${fmtPct(cStats.rate)}（读取 ${fmtCompact(cStats.cacheRead)} / Prompt ${fmtCompact(cStats.prompt)}）`,
      )
    } else {
      lines.push('• 周期缓存命中：暂无记录')
    }
    lines.push(
      `• ${fmtExact(u.cycleCalls || 0)} 次请求${u.cycleCost && u.cycleCost > 0 ? ` · 估算 ${fmtCost(u.cycleCost, config, true)}` : ''}`,
    )
    const rate7dPart = u.cacheHitRate7d != null ? ` · 命中 ${fmtPct(u.cacheHitRate7d)}` : ''
    lines.push(`滚动近 7 天：${fmtCompact(u.tokens7d)}（${fmtExact(u.calls7d)} 次${rate7dPart}）`)
  } else {
    lines.push(`本 7d 周期：未开始计时`)
    const rate7dPart = cStats.rate !== null ? ` · 命中 ${fmtPct(cStats.rate)}` : ''
    lines.push(`滚动近 7 天：${fmtCompact(u.tokens7d)}（${fmtExact(u.calls7d)} 次${rate7dPart}）`)
  }
  return lines.join('\n')
}

const SVG_NS = 'http://www.w3.org/2000/svg'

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

function isThirdPartyGroup(g: { name: string; buckets: { id: string }[] }): boolean {
  if (/claude|gpt|3p/i.test(g.name)) return true
  return g.buckets.length > 0 && g.buckets.every((b) => b.id.startsWith('3p-'))
}

function profileNeedsWeeklyWakeup(cache: AgyProfileQuotaCache | undefined, now = Date.now()): boolean {
  if (!cache || !cache.buckets.length) return false
  const weekly = cache.buckets.find(
    (b) => !/claude|gpt|3p/i.test(b.group) && !b.id.startsWith('3p-') && (b.window === 'weekly' || b.id === 'gemini-weekly'),
  )
  if (!weekly) return false
  if (weekly.resetsAt === null && weekly.remainingPercent >= 100) return true
  return weekly.resetsAt !== null && weekly.resetsAt <= now
}

function readingNeedsWeeklyWakeup(snapshot: AgyQuotaSnapshot | null, now = Date.now()): boolean {
  const reading = snapshot?.reading
  if (!reading || !reading.groups.length) return false
  const gem = reading.groups.find((g) => !isThirdPartyGroup(g))
  if (!gem) return false
  const weekly = gem.buckets.find((b) => b.window === 'weekly' || b.id === 'gemini-weekly')
  if (!weekly) return false
  if (weekly.resetsAt === null && weekly.remainingPercent >= 100) return true
  return weekly.resetsAt !== null && weekly.resetsAt <= now
}

function ringColors(role: 'outer' | 'inner', tone: 'ok' | 'warn' | 'bad'): { from: string; to: string; solid: string } {
  if (tone === 'bad') return { from: '#fb7185', to: '#ef4444', solid: '#f87171' }
  if (tone === 'warn') return { from: '#fcd34d', to: '#f59e0b', solid: '#fbbf24' }
  if (role === 'inner') {
    return {
      from: 'var(--ring-inner-from, #60a5fa)',
      to: 'var(--ring-inner-to, #38bdf8)',
      solid: 'var(--ring-inner-solid, #38bdf8)',
    }
  }
  return {
    from: 'var(--ring-outer-from, #34d399)',
    to: 'var(--ring-outer-to, #10b981)',
    solid: 'var(--ring-outer-solid, #34d399)',
  }
}

let ringGradSeq = 0

function buildConcentricRingGauge(
  outerBucket: AgyQuotaBucket | null,
  innerBucket: AgyQuotaBucket | null,
  showUsed: boolean,
): HTMLElement {
  const wrap = el('div', 'qring-wrap')
  const portalCore = el('span', 'qring-portal-core')
  portalCore.setAttribute('aria-hidden', 'true')
  wrap.append(portalCore)
  const svg = svgEl('svg', { viewBox: '0 0 76 76', class: 'qring-svg', 'aria-hidden': 'true' })
  const defs = svgEl('defs')
  svg.append(defs)

  const rings: { bucket: AgyQuotaBucket; role: 'outer' | 'inner'; r: number; sw: number }[] = []
  if (outerBucket) rings.push({ bucket: outerBucket, role: 'outer', r: 30, sw: 7.4 })
  if (innerBucket) rings.push({ bucket: innerBucket, role: 'inner', r: outerBucket ? 19.2 : 30, sw: 7.4 })

  for (const ring of rings) {
    const pct = Math.max(0, Math.min(100, showUsed ? ring.bucket.usedPercent : ring.bucket.remainingPercent))
    const tone = toneForBucket(ring.bucket)
    const colors = ringColors(ring.role, tone)
    const gid = `qring-g-${++ringGradSeq}`

    const grad = svgEl('linearGradient', { id: gid, x1: '0%', y1: '0%', x2: '100%', y2: '100%' })
    grad.append(svgEl('stop', { offset: '0%', 'stop-color': colors.from }))
    grad.append(svgEl('stop', { offset: '100%', 'stop-color': colors.to }))
    defs.append(grad)

    // Subtle track circle
    svg.append(
      svgEl('circle', {
        cx: 38,
        cy: 38,
        r: ring.r,
        fill: 'none',
        class: 'qring-track',
        'stroke-width': ring.sw,
      }),
    )

    // Active progress arc (start at 12 o'clock)
    const circ = 2 * Math.PI * ring.r
    const dash = pct <= 0 ? 0 : Math.max(0.015, pct / 100) * circ
    const offset = circ - dash
    const arc = svgEl('circle', {
      cx: 38,
      cy: 38,
      r: ring.r,
      fill: 'none',
      stroke: `url(#${gid})`,
      'stroke-width': ring.sw,
      'stroke-linecap': 'round',
      'stroke-dasharray': `${circ.toFixed(2)} ${circ.toFixed(2)}`,
      'stroke-dashoffset': offset.toFixed(2),
      transform: 'rotate(-90 38 38)',
      class: `qring-arc tone-${tone}`,
    })
    if (pct <= 0) arc.setAttribute('opacity', '0')
    svg.append(arc)
  }

  wrap.append(svg)
  return wrap
}

function buildMiniDonutGauge(ratio: number | null): HTMLElement {
  const wrap = el('div', 'qperf-gauge')
  const svg = svgEl('svg', { viewBox: '0 0 48 48', class: 'qperf-svg', 'aria-hidden': 'true' })
  const defs = svgEl('defs')
  const gid = `qring-g-${++ringGradSeq}`
  const grad = svgEl('linearGradient', { id: gid, x1: '0%', y1: '0%', x2: '100%', y2: '100%' })
  grad.append(svgEl('stop', { offset: '0%', 'stop-color': 'var(--ring-outer-from, #34d399)' }))
  grad.append(svgEl('stop', { offset: '100%', 'stop-color': 'var(--ring-outer-to, #10b981)' }))
  defs.append(grad)
  svg.append(defs)

  const r = 17.5
  const sw = 5.4
  svg.append(
    svgEl('circle', {
      cx: 24,
      cy: 24,
      r,
      fill: 'none',
      class: 'qring-track',
      'stroke-width': sw,
    }),
  )

  const pct = ratio !== null ? Math.max(0, Math.min(1, ratio)) : 0
  const circ = 2 * Math.PI * r
  const dash = pct <= 0 ? 0 : Math.max(0.02, pct) * circ
  const arc = svgEl('circle', {
    cx: 24,
    cy: 24,
    r,
    fill: 'none',
    stroke: `url(#${gid})`,
    'stroke-width': sw,
    'stroke-linecap': 'round',
    'stroke-dasharray': `${circ.toFixed(2)} ${circ.toFixed(2)}`,
    'stroke-dashoffset': (circ - dash).toFixed(2),
    transform: 'rotate(-90 24 24)',
    class: 'qring-arc tone-ok',
  })
  if (pct <= 0) arc.setAttribute('opacity', '0')
  svg.append(arc)
  wrap.append(svg)
  return wrap
}

function buildSpeedArcGauge(tps: number): HTMLElement {
  const wrap = el('div', 'qperf-gauge')
  const svg = svgEl('svg', { viewBox: '0 0 48 48', class: 'qperf-svg', 'aria-hidden': 'true' })
  const defs = svgEl('defs')
  const gid = `qring-g-${++ringGradSeq}`
  const grad = svgEl('linearGradient', { id: gid, x1: '0%', y1: '100%', x2: '100%', y2: '0%' })
  grad.append(svgEl('stop', { offset: '0%', 'stop-color': 'var(--kpi-c-speed, #f59e0b)' }))
  grad.append(svgEl('stop', { offset: '55%', 'stop-color': 'var(--ring-inner-from, #60a5fa)' }))
  grad.append(svgEl('stop', { offset: '100%', 'stop-color': 'var(--ring-outer-from, #34d399)' }))
  defs.append(grad)
  svg.append(defs)

  // 240° speedometer arc from 150° to 390° (gap at bottom)
  const r = 17.5
  const sw = 5.4
  const circ = 2 * Math.PI * r
  const arcSpan = circ * (240 / 360)
  const gapSpan = circ - arcSpan

  svg.append(
    svgEl('circle', {
      cx: 24,
      cy: 25,
      r,
      fill: 'none',
      class: 'qring-track',
      'stroke-width': sw,
      'stroke-linecap': 'round',
      'stroke-dasharray': `${arcSpan.toFixed(2)} ${gapSpan.toFixed(2)}`,
      transform: 'rotate(150 24 25)',
    }),
  )

  // Adaptive scale ceiling: 250 baseline, rounds up in steps of 50 for faster models
  const scaleMax = tps > 200 ? Math.ceil((tps * 1.25) / 50) * 50 : 250
  const frac = tps > 0 ? Math.max(0.06, Math.min(1, tps / scaleMax)) : 0
  const fillLen = arcSpan * frac

  const active = svgEl('circle', {
    cx: 24,
    cy: 25,
    r,
    fill: 'none',
    stroke: `url(#${gid})`,
    'stroke-width': sw,
    'stroke-linecap': 'round',
    'stroke-dasharray': `${fillLen.toFixed(2)} ${(circ - fillLen).toFixed(2)}`,
    transform: 'rotate(150 24 25)',
    class: 'qring-arc tone-ok',
  })
  if (tps <= 0) active.setAttribute('opacity', '0')
  svg.append(active)

  // Subtle indicator dot at active arc tip
  if (tps > 0) {
    const angleDeg = 150 + 240 * frac
    const rad = (angleDeg * Math.PI) / 180
    const dx = 24 + r * Math.cos(rad)
    const dy = 25 + r * Math.sin(rad)
    svg.append(
      svgEl('circle', {
        cx: dx.toFixed(2),
        cy: dy.toFixed(2),
        r: 2.3,
        class: 'qperf-tip-dot',
      }),
    )
  }

  wrap.append(svg)
  return wrap
}

function buildSpeedSparkline(series?: SeriesPoint[]): SVGSVGElement | null {
  if (!series || series.length < 2) return null
  const vals = series.map((s) => s.tps).filter((v) => v > 0)
  if (vals.length < 2) return null
  const recent = vals.slice(-14)
  const min = Math.min(...recent)
  const max = Math.max(...recent)
  const span = Math.max(1, max - min)
  const w = 44
  const h = 14
  const pad = 2
  const pts = recent.map((v, i) => {
    const x = pad + (i / (recent.length - 1)) * (w - pad * 2)
    const y = h - pad - ((v - min) / span) * (h - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'qperf-spark', 'aria-hidden': 'true' })
  svg.append(
    svgEl('polyline', {
      points: pts.join(' '),
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.4,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    }),
  )
  return svg
}

function buildPerfChartsRow(totals: Totals | null | undefined, series?: SeriesPoint[]): HTMLElement | null {
  if (!totals) return null
  const grid = el('div', 'qperf-grid')

  // 1. Cache Hit Rate Donut Chart Card
  const hit = cacheHitRate(totals)
  const fullPrompt = totals.input + totals.cache_read + totals.cache_write
  const cacheCard = el('div', 'qperf-card qperf-cache')
  cacheCard.title =
    hit !== null
      ? `缓存命中率 ${fmtPct(hit)}\n缓存读取 ${fmtExact(totals.cache_read)} / 完整 Prompt ${fmtExact(fullPrompt)}`
      : '暂无缓存统计'
  const cacheInfo = el('div', 'qperf-info')
  cacheInfo.append(
    el('div', 'qperf-label', '缓存命中'),
    el('div', 'qperf-val-row num', fmtPct(hit)),
    el(
      'div',
      'qperf-sub num',
      hit !== null && fullPrompt > 0 ? `${fmtCompact(totals.cache_read)} / ${fmtCompact(fullPrompt)}` : '暂无缓存',
    ),
  )
  cacheCard.append(buildMiniDonutGauge(hit), cacheInfo)

  // 2. Output Speed Gauge + Sparkline Card
  const tpsNum = totals.median_tps > 0 ? totals.median_tps : totals.median_floor_tps
  const rawSpeed =
    totals.median_tps > 0
      ? Math.round(totals.median_tps).toString()
      : totals.median_floor_tps > 0
        ? `≥${Math.round(totals.median_floor_tps)}`
        : '—'
  const avgTtft = totals.timed > 0 ? totals.ttft_ms / totals.timed : 0

  const speedCard = el('div', 'qperf-card qperf-speed')
  speedCard.title = `流式响应首字后中位输出速度${avgTtft > 0 ? `\n均首字 ${fmtDuration(avgTtft)}（${fmtExact(totals.timed)} 条计时）` : ''}`
  const speedInfo = el('div', 'qperf-info')
  const speedHead = el('div', 'qperf-head')
  speedHead.append(el('span', 'qperf-label', '输出速度'))
  const spark = buildSpeedSparkline(series)
  if (spark) speedHead.append(spark)

  const speedValRow = el('div', 'qperf-val-row num')
  speedValRow.append(el('span', 'qperf-val', rawSpeed))
  if (tpsNum > 0) speedValRow.append(el('span', 'qperf-unit', 'tok/s'))

  speedInfo.append(
    speedHead,
    speedValRow,
    el('div', 'qperf-sub num', avgTtft > 0 ? `首字 ${fmtDuration(avgTtft)}` : '暂无 TTFT'),
  )
  speedCard.append(buildSpeedArcGauge(tpsNum), speedInfo)

  grid.append(cacheCard, speedCard)
  return grid
}

function toneForBucket(b: { usedPercent: number }): 'ok' | 'warn' | 'bad' {
  if (b.usedPercent >= 90) return 'bad'
  if (b.usedPercent >= 75) return 'warn'
  return 'ok'
}

function shortEmailLabel(email: string, alias?: string): string {
  if (alias) return `${alias} (${email.split('@')[0]})`
  return email
}

function buildAccountSection(opts: QuotaCardOptions): HTMLElement | null {
  const st = opts.accountStatus
  if (!st || !st.supported) return null

  const box = el('div', 'acct-box')

  // Row 1: Current active identity + process badge + quick save/add actions
  const top = el('div', 'acct-bar')
  const left = el('div', 'acct-who')

  const dot = el('i', 'st-dot')
  if (!st.activeCredPresent) dot.style.background = 'var(--warn)'
  else if (st.mismatch) dot.style.background = 'var(--bad)'
  left.append(dot)

  const activeEmail = st.tokenEmail || st.uiLabelEmail
  const emailSpan = el(
    'span',
    'acct-email',
    !st.activeCredPresent ? '未登录' : activeEmail || '已登录（待刷新识别）',
  )
  emailSpan.title = st.activeCredPresent
    ? `活跃 Token: ${st.tokenEmail || '未知'}\nIDE 标签: ${st.uiLabelEmail || '未知'}`
    : '当前 Windows 凭据槽为空 (gemini:antigravity)'
  left.append(emailSpan)

  if (st.orcaManaged) {
    const syncPill = el('span', 'acct-badge ok', 'Orca 联动')
    syncPill.title =
      '已对接 Orca 官方账号管理（orca account select）：在此点击切换会同时切换 Orca Settings → Accounts、后续新开会话及底层凭据，不会再被 Orca 覆盖回旧号。'
    left.append(syncPill)
  }

  if (st.mismatch) {
    const mis = el('span', 'acct-badge bad', '标签不一致')
    mis.title = `当前真实 Token 为 ${st.tokenEmail}，但 Antigravity 桌面端标签为 ${st.uiLabelEmail}（再次点击切换或重启桌面端即可同步）`
    left.append(mis)
  }

  // Running processes status pill (only highlight as warning when not Orca-managed)
  const procCount = st.runningProcesses.length
  if (procCount > 0 || !st.orcaManaged) {
    const procPill = el(
      'span',
      `acct-badge ${procCount > 0 ? (st.orcaManaged ? '' : 'warn') : 'ok'}`,
      procCount > 0 ? `${procCount} 进程` : '进程已清空',
    )
    procPill.title =
      procCount > 0
        ? `${st.orcaManaged ? '后台运行中的相关进程（Orca 联动账号可直接一键切换，桌面端重启后生效）：' : '正在运行的相关进程（切换前需关闭）：'}\n${st.runningProcesses.map((p) => `• ${p.role} (pid ${p.pid})`).join('\n')}`
        : '未检测到 Antigravity IDE / language_server / agy 进程，可直接一键切换'
    left.append(procPill)
  }

  const actions = el('div', 'acct-actions')
  const busy = Boolean(opts.accountBusy)

  const activeAlreadySaved = Boolean(
    activeEmail && st.profiles.some((p) => p.email === activeEmail && p.hasVaultCred),
  )

  const saveBtn = el('button', `quota-mode-btn${!activeAlreadySaved && st.activeCredPresent ? ' highlight' : ''}`, '保存当前')
  saveBtn.type = 'button'
  saveBtn.disabled = busy || !st.activeCredPresent
  saveBtn.title = '将当前活跃登录的加密凭据备份到 Windows 凭据保险库（零明文落盘）'
  saveBtn.onclick = opts.onSaveCurrent

  const addBtn = el('button', 'quota-mode-btn', '+ 登新号')
  addBtn.type = 'button'
  addBtn.disabled = busy
  addBtn.title = '备份当前账号并清空活跃槽，打开 agy 登录另一个 Google 账号'
  addBtn.onclick = () => opts.onPrepareLogin(false)

  actions.append(saveBtn, addBtn)
  top.append(left, actions)
  box.append(top)

  // Row 2: Saved vault profiles for 1-click switch
  const savedVault = st.profiles.filter((p) => p.hasVaultCred)
  if (savedVault.length > 0) {
    const chips = el('div', 'acct-chips')
    for (const p of savedVault) {
      const isCurrent = Boolean(st.activeCredPresent && activeEmail && p.email === activeEmail)
      const isConfirmDel = opts.confirmRemoveEmail === p.email

      const now = Date.now()
      const needsWake = !isCurrent && profileNeedsWeeklyWakeup(p.lastQuota, now)
      const wrap = el('div', `acct-chip${isCurrent ? ' current' : ''}${needsWake ? ' wake-due' : ''}`)
      const btn = el('button', 'acct-chip-main')
      btn.type = 'button'
      btn.disabled = busy

      const tipLines = [
        isCurrent
          ? `当前活跃账号：${p.email}${p.orcaManaged ? ' · Orca 已同步' : ''}${p.savedAt ? ` · 更新于 ${p.savedAt}` : ''}（点击刷新额度）`
          : `一键${p.orcaManaged ? '统一切换（同步 Orca）' : '切换'}至 ${p.email}${p.savedAt ? ` · 备份于 ${p.savedAt}` : ''}`,
      ]
      if (p.lastQuota && p.lastQuota.buckets.length > 0) {
        tipLines.push(formatProfileQuotaTooltip(p.lastQuota, opts.showUsed, now))
      } else {
        tipLines.push('暂无该账号的额度快照，切换或刷新后自动记录')
      }
      if (p.weeklyUsage) {
        tipLines.push(formatWeeklyUsageTooltip(p.weeklyUsage, opts.config))
      }
      btn.title = tipLines.join('\n')

      const topRow = el('div', 'acct-chip-top')
      const lbl = el('span', 'acct-chip-name', shortEmailLabel(p.email, p.alias))
      const tag = el('span', 'acct-chip-tag', isCurrent ? '当前' : '切换')
      topRow.append(lbl, tag)
      btn.append(topRow)

      const metaRow = el('div', 'acct-chip-meta num')
      if (p.lastQuota && p.lastQuota.buckets.length > 0) {
        const stats = el('div', 'acct-chip-stats')
        for (const b of pickSummaryBuckets(p.lastQuota)) {
          const wLbl = b.window === 'weekly' ? '7d' : b.window === '5h' ? '5h' : b.window || b.id
          const expired = b.resetsAt !== null && b.resetsAt <= now
          const item = el('span', 'acct-q-item')
          const valSpan = el(
            'span',
            `acct-q-val tone-${expired ? 'ok' : toneForBucket(b)}`,
            expired ? `${wLbl} 已重置` : `${wLbl} ${opts.showUsed ? b.usedPercent : b.remainingPercent}%`,
          )
          item.append(valSpan)
          if (!expired && b.resetsAt) {
            const cd = formatCompactCountdown(b.resetsAt, now)
            if (cd) item.append(el('span', 'acct-q-cd', cd))
          }
          stats.append(item)
        }
        const stamp = el('span', 'acct-q-ts', formatShortTime(p.lastQuota.updatedAt, now))
        metaRow.append(stats, stamp)
      } else {
        metaRow.append(el('span', 'acct-q-empty', '未记录额度（切换后保存）'))
      }
      btn.append(metaRow)

      if (p.weeklyUsage) {
        const u = p.weeklyUsage
        const hasCycle = u.cycleStartAt !== undefined && u.cycleTokens !== undefined
        const cStats = resolveAccountCacheStats(u)
        const tone = cacheTone(cStats.rate)
        const usageRow = el('div', 'acct-chip-usage num')
        const uLeft = el('span', 'acct-u-main')
        const tokVal = hasCycle ? u.cycleTokens! : 0
        uLeft.append(
          el('span', 'acct-u-lbl', '本周期'),
          el('span', 'acct-u-val', tokVal > 0 ? `${fmtCompact(tokVal)} tok` : '0 tok'),
        )
        if (hasCycle && cStats.rate !== null) {
          uLeft.append(
            el('span', 'acct-u-dot', '·'),
            el('span', 'acct-u-lbl', '命中'),
            el('span', `acct-c-val tone-${tone}`, fmtPct(cStats.rate)),
          )
        }
        const uRight = el('span', 'acct-u-sub')
        if (hasCycle) {
          const calls = u.cycleCalls || 0
          const costPart = u.cycleCost && u.cycleCost > 0 ? ` · ${fmtCost(u.cycleCost, opts.config, true)}` : ''
          uRight.textContent = calls > 0 ? `${fmtCompact(calls)} 次${costPart}` : '本周期无记录'
        } else if (u.tokens7d > 0) {
          const ratePart = cStats.rate !== null ? ` · 命中 ${fmtPct(cStats.rate)}` : ''
          uRight.textContent = `近7天 ${fmtCompact(u.tokens7d)}${ratePart}`
        } else {
          uRight.textContent = '未开启周期'
        }
        usageRow.append(uLeft, uRight)
        btn.append(usageRow)
      }

      btn.onclick = () => {
        if (isCurrent) {
          opts.onRefresh()
        } else {
          opts.onSwitchAccount(p.email, false)
        }
      }
      wrap.append(btn)

      if (!isCurrent) {
        if (needsWake && !isConfirmDel) {
          const wakeBtn = el('button', 'acct-chip-wake', '切号唤醒')
          wakeBtn.type = 'button'
          wakeBtn.disabled = busy || Boolean(opts.wakeupState?.inProgress)
          wakeBtn.title = `${p.email} 的 7d 周期已重置/未计时，点击一键切换并发送极简请求开启下一周期`
          wakeBtn.onclick = () => opts.onTriggerWakeup(p.email, false)
          wrap.append(wakeBtn)
        }
        if (!p.orcaManaged) {
          if (isConfirmDel) {
            const okDel = el('button', 'acct-chip-del confirm', '确认删')
            okDel.type = 'button'
            okDel.disabled = busy
            okDel.onclick = () => opts.onRemoveProfile(p.email)
            const noDel = el('button', 'acct-chip-del', '×')
            noDel.type = 'button'
            noDel.title = '取消'
            noDel.onclick = () => opts.onSetConfirmRemove('')
            wrap.append(okDel, noDel)
          } else {
            const del = el('button', 'acct-chip-del', '×')
            del.type = 'button'
            del.disabled = busy
            del.title = `从保险库移除 ${p.email}`
            del.onclick = () => opts.onSetConfirmRemove(p.email)
            wrap.append(del)
          }
        }
      }

      chips.append(wrap)
    }
    box.append(chips)
  } else {
    const hint = el(
      'div',
      'acct-hint',
      '提示：先点「保存当前」备份当前账号到 Windows 凭据保险库，再用「+ 登新号」登录第二个账号保存，即可实现一键秒切。',
    )
    box.append(hint)
  }

  // Row 3: Busy status line or inline operation feedback notice
  if (opts.accountBusy) {
    box.append(el('div', 'acct-busy', opts.accountBusy))
  } else if (opts.accountNotice && !opts.pendingGuard) {
    const nRow = el('div', `acct-notice ${opts.accountNotice.tone}`)
    nRow.append(el('span', '', opts.accountNotice.text))
    const close = el('button', 'acct-notice-close', '×')
    close.type = 'button'
    close.title = '关闭提示'
    close.onclick = opts.onDismissNotice
    nRow.append(close)
    box.append(nRow)
  }

  // Row 4: Inline Process Guard confirmation panel when switching is blocked by running processes
  if (opts.pendingGuard) {
    const g = opts.pendingGuard
    const guard = el('div', 'proc-guard')
    guard.append(el('div', 'proc-guard-title', g.message))

    if (st.activeTurnWarning) {
      guard.append(
        el('div', 'proc-guard-warn', '⚠ 检测到 60 秒内有 Antigravity 对话正在写入，建议等当前回复结束后再关闭进程。'),
      )
    }

    if (g.processes.length > 0) {
      const list = el('ul', 'proc-guard-list')
      for (const proc of g.processes) {
        list.append(el('li', 'mono', `${proc.role} (pid ${proc.pid})`))
      }
      guard.append(list)
    }

    const gBtns = el('div', 'proc-guard-btns')
    const stopAndGo = el(
      'button',
      'btn-warn',
      g.kind === 'switch'
        ? '关闭相关进程并切换'
        : g.kind === 'switchAndWake'
          ? '关闭相关进程并切号唤醒'
          : '关闭相关进程并登新号',
    )
    stopAndGo.type = 'button'
    stopAndGo.disabled = busy
    stopAndGo.onclick = () => {
      if (g.kind === 'switch' && g.targetEmail) {
        opts.onSwitchAccount(g.targetEmail, true)
      } else if (g.kind === 'switchAndWake' && g.targetEmail) {
        opts.onTriggerWakeup(g.targetEmail, true)
      } else {
        opts.onPrepareLogin(true)
      }
    }

    const recheck = el('button', 'quota-mode-btn', '重新检测')
    recheck.type = 'button'
    recheck.disabled = busy
    recheck.onclick = opts.onRecheckProcesses

    const cancel = el('button', 'quota-mode-btn', '取消')
    cancel.type = 'button'
    cancel.disabled = busy
    cancel.onclick = opts.onCancelGuard

    gBtns.append(stopAndGo, recheck, cancel)
    guard.append(gBtns)
    box.append(guard)
  }

  return box
}

export function buildQuotaCard(opts: QuotaCardOptions): HTMLElement {
  const {
    snapshot,
    accountStatus,
    wakeupState,
    loading,
    isOpen,
    showUsed,
    show3p,
    onToggleOpen,
    onToggleMode,
    onToggle3p,
    onToggleWakeup,
    onTriggerWakeup,
    onRespondWakeup,
    onRefresh,
  } = opts
  const card = el('div', 'section-card quota-card')
  const reading = snapshot?.reading || null
  const has3pGroup = Boolean(reading && reading.groups.some((g) => isThirdPartyGroup(g)))
  const wakeEnabled = Boolean(wakeupState?.enabled)
  const wakeBusy = Boolean(wakeupState?.inProgress)
  const activeWakeDue = readingNeedsWeeklyWakeup(snapshot)

  const head = el('div', `section-head${isOpen ? '' : ' collapsed'}`)
  const toggle = el('button', 'collapse-btn')
  toggle.type = 'button'
  toggle.setAttribute('aria-expanded', String(isOpen))
  toggle.append(svgIcon(isOpen ? ICONS.chevDown : ICONS.chevRight, 13, 2))
  toggle.append(el('span', '', '反重力额度'))
  toggle.onclick = onToggleOpen

  const right = el('div', 'quota-head-right')

  if (!isOpen && reading && reading.groups.length > 0) {
    const firstGroup = reading.groups.find((g) => !isThirdPartyGroup(g)) || reading.groups[0]
    const briefParts = firstGroup.buckets.map((b) => {
      const pct = showUsed ? b.usedPercent : b.remainingPercent
      const w = b.window === 'weekly' ? '7d' : b.window === '5h' ? '5h' : b.window
      return `${w} ${pct}%`
    })
    const activeShort = accountStatus?.tokenEmail ? `${accountStatus.tokenEmail.split('@')[0]} · ` : ''
    const brief = el('span', 'faint num', `${activeShort}${briefParts.join(' · ')}`)
    brief.style.fontSize = '10.5px'
    right.append(brief)
  }

  if (isOpen) {
    const wakeToggle = el('button', `quota-mode-btn wake-toggle${wakeEnabled ? ' on' : ''}`)
    wakeToggle.type = 'button'
    wakeToggle.setAttribute('aria-pressed', String(wakeEnabled))
    const wakeDot = el('i', 'wake-dot')
    wakeToggle.append(wakeDot, el('span', '', '自动叫醒'))
    const wakeTip: string[] = [
      wakeEnabled
        ? '7d 自动叫醒已开启：支持当前账号与 Orca 联动账号到期单向切号唤醒（唤醒后停留不切回，全局自动切号冷却 4h，兼容外部提前重置）'
        : '点击开启 7d 自动叫醒：支持当前账号与 Orca 联动账号到期单向自动唤醒（低频防风控，兼容外部提前重置）',
    ]
    if (wakeupState?.model) wakeTip.push(`唤醒模型：${wakeupState.model}`)
    if (wakeEnabled && wakeupState?.nextScheduledAt) {
      const who = wakeupState.nextScheduledEmail
        ? `（${wakeupState.nextScheduledEmail.split('@')[0]}${wakeupState.nextScheduledCrossAccount ? ' · 单向切号' : ''}）`
        : ''
      wakeTip.push(`下次计划唤醒：${new Date(wakeupState.nextScheduledAt).toLocaleString()}${who}`)
    }
    if (wakeupState?.lastMessage) wakeTip.push(`上次记录：${wakeupState.lastMessage}`)
    wakeToggle.title = wakeTip.join('\n')
    wakeToggle.onclick = onToggleWakeup
    right.append(wakeToggle)

    if (has3pGroup) {
      const btn3p = el('button', `quota-mode-btn${show3p ? ' on' : ''}`, 'Claude/GPT')
      btn3p.type = 'button'
      btn3p.title = show3p ? '点击隐藏 Claude and GPT models 额度' : '点击显示 Claude and GPT models 额度'
      btn3p.setAttribute('aria-pressed', String(show3p))
      btn3p.onclick = onToggle3p
      right.append(btn3p)
    }

    const modeBtn = el('button', 'quota-mode-btn', showUsed ? '已用' : '剩余')
    modeBtn.type = 'button'
    modeBtn.title = showUsed ? '当前显示已用比例，点击切换为剩余比例' : '当前显示剩余比例，点击切换为已用比例'
    modeBtn.onclick = onToggleMode
    right.append(modeBtn)
  }

  if (snapshot?.updatedAt) {
    const ts = new Date(snapshot.updatedAt).toLocaleTimeString(undefined, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    const stamp = el('span', 'faint num', ts)
    stamp.style.fontSize = '10px'
    stamp.title = `上次查询：${new Date(snapshot.updatedAt).toLocaleString()}`
    right.append(stamp)
  }

  const refBtn = el('button', `icon-btn quota-ref-btn${loading ? ' spin' : ''}`)
  refBtn.type = 'button'
  refBtn.title = '刷新反重力额度与账号/进程状态'
  refBtn.disabled = loading
  refBtn.append(svgIcon(ICONS.refresh, 12, 1.8))
  refBtn.onclick = onRefresh
  right.append(refBtn)

  head.append(toggle, right)
  card.append(head)

  const pendingConfirm = wakeupState?.pendingConfirmation || null
  const buildConfirmBanner = (): HTMLElement | null => {
    if (!pendingConfirm) return null
    const box = el('div', 'wakeup-confirm-card')
    box.setAttribute('role', 'alert')

    const top = el('div', 'wakeup-confirm-head')
    const titleWrap = el('div', 'wakeup-confirm-title')
    titleWrap.append(el('i', 'wakeup-ind warn-pulse'))
    const shortTarget = pendingConfirm.email.split('@')[0]
    const reasonText = pendingConfirm.dryRun
      ? '【通知演练 · 不真实切号】即将单向切至'
      : pendingConfirm.reason === 'external_reset_check'
        ? '检测到外部提前重置 · 即将单向切至'
        : '7d 周期已重置 · 即将单向切至'
    titleWrap.append(el('strong', '', `${reasonText} ${shortTarget} 唤醒`))

    const secSpan = el('span', 'wakeup-confirm-cd num')
    const updateCountdown = () => {
      const rem = Math.max(0, Math.ceil((pendingConfirm.executeAt - Date.now()) / 1000))
      secSpan.textContent = `${rem}s`
      return rem
    }
    updateCountdown()
    const timerId = window.setInterval(() => {
      if (!box.isConnected || updateCountdown() <= 0) {
        window.clearInterval(timerId)
      }
    }, 1000)

    top.append(titleWrap, secSpan)

    const desc = el(
      'div',
      'wakeup-confirm-desc',
      '若你正准备运行任务可先推迟；若当前无运行中对话且无人取消，倒计时结束后将自动单向切号唤醒（唤醒后停留不切回）。',
    )

    const acts = el('div', 'wakeup-confirm-actions')
    const btnNow = el('button', 'btn-mini primary', '立即切号唤醒')
    btnNow.type = 'button'
    btnNow.onclick = () => onRespondWakeup?.('confirm')

    const btnSnooze = el('button', 'btn-mini', '推迟 15 分钟')
    btnSnooze.type = 'button'
    btnSnooze.onclick = () => onRespondWakeup?.('snooze')

    const btnSkip = el('button', 'btn-mini ghost', '本次跳过')
    btnSkip.type = 'button'
    btnSkip.onclick = () => onRespondWakeup?.('skip')

    acts.append(btnNow, btnSnooze, btnSkip)
    box.append(top, desc, acts)
    return box
  }

  if (!isOpen) {
    const banner = buildConfirmBanner()
    if (banner) {
      const wrap = el('div', 'section-body quota-body')
      wrap.append(banner)
      card.append(wrap)
    }
    return card
  }

  const body = el('div', 'section-body quota-body')

  // High-priority pre-switch confirmation banner (60s grace countdown before auto cross-account switch)
  const confirmBanner = buildConfirmBanner()
  if (confirmBanner) body.append(confirmBanner)

  // Integrated Antigravity Account Switcher & Process Guard
  const acctSection = buildAccountSection(opts)
  if (acctSection) body.append(acctSection)

  if (!reading && loading) {
    const sk = el('div', 'skeleton')
    sk.style.height = '44px'
    body.append(sk)
    const perfRow = buildPerfChartsRow(opts.totals, opts.series)
    if (perfRow) body.append(perfRow)
    card.append(body)
    return card
  }

  if (!reading && snapshot?.error) {
    const errRow = el('div', 'quota-err')
    errRow.append(el('span', '', snapshot.error))
    const retry = el('button', 'copy-mini', '重试')
    retry.type = 'button'
    retry.onclick = onRefresh
    errRow.append(retry)
    body.append(errRow)
    const perfRow = buildPerfChartsRow(opts.totals, opts.series)
    if (perfRow) body.append(perfRow)
    card.append(body)
    return card
  }

  if (!reading || !reading.groups.length) {
    const empty = el('div', 'quota-err')
    empty.append(el('span', 'faint', '暂未获取反重力额度，点击右上角刷新查询'))
    body.append(empty)
    const perfRow = buildPerfChartsRow(opts.totals, opts.series)
    if (perfRow) body.append(perfRow)
    card.append(body)
    return card
  }

  const visibleGroups = reading.groups.filter((g) => show3p || !isThirdPartyGroup(g))
  const groupsToShow = visibleGroups.length > 0 ? visibleGroups : reading.groups

  const grid = el('div', `quota-grid${groupsToShow.length === 1 ? ' single' : ''}`)
  for (const g of groupsToShow) {
    const sortedBuckets = [...g.buckets].sort((a, b) => {
      const rank = (w: string) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2)
      return rank(a.window) - rank(b.window)
    })

    const outerBucket = sortedBuckets.find((b) => b.window === '5h') || sortedBuckets[0] || null
    const innerBucket =
      sortedBuckets.find((b) => b !== outerBucket && b.window === 'weekly') ||
      sortedBuckets.find((b) => b !== outerBucket) ||
      null

    const worstTone = sortedBuckets.some((b) => toneForBucket(b) === 'bad')
      ? 'bad'
      : sortedBuckets.some((b) => toneForBucket(b) === 'warn')
        ? 'warn'
        : 'ok'

    const gBox = el(
      'div',
      `quota-group qring-card tone-${worstTone}${isThirdPartyGroup(g) ? ' is-3p' : ' is-gemini'}`,
    )
    if (g.description) gBox.title = g.description

    const gauge = buildConcentricRingGauge(outerBucket, innerBucket, showUsed)

    const info = el('div', 'qring-info')
    const gHead = el('div', 'quota-ghead')
    const gName = el('span', 'quota-gname', g.name)
    gHead.append(gName)
    if (outerBucket && innerBucket) {
      gHead.append(el('span', 'qring-hint', '外 5h · 内周'))
    }
    info.append(gHead)

    const legend = el('div', 'qring-legend')
    const items: { bucket: AgyQuotaBucket; role: 'outer' | 'inner' }[] = []
    if (outerBucket) items.push({ bucket: outerBucket, role: 'outer' })
    if (innerBucket) items.push({ bucket: innerBucket, role: 'inner' })

    for (const { bucket: b, role } of items) {
      const tone = toneForBucket(b)
      const colors = ringColors(role, tone)
      const pctVal = showUsed ? b.usedPercent : b.remainingPercent

      const row = el('div', 'qring-leg-row')
      if (b.description) row.title = b.description

      const dot = el('span', 'qring-dot')
      dot.style.background = colors.solid
      dot.style.boxShadow = `0 0 6px color-mix(in srgb, ${colors.solid} 48%, transparent)`

      const textCol = el('div', 'qring-leg-text')
      const topLine = el('div', 'qring-leg-top')
      topLine.append(
        el('span', 'qring-leg-win', shortWindowLabel(b)),
        el('span', `qring-leg-pct num`, `${pctVal}%`),
      )
      ;(topLine.lastChild as HTMLElement).style.color = colors.solid

      const resetText = el('span', 'qring-leg-reset num', formatCountdown(b.resetsAt))
      if (b.resetsAt) {
        resetText.title = `重置时间：${new Date(b.resetsAt).toLocaleString()}`
      }
      textCol.append(topLine, resetText)
      row.append(dot, textCol)
      legend.append(row)
    }

    info.append(legend)
    gBox.append(gauge, info)
    grid.append(gBox)
  }

  body.append(grid)

  const perfRow = buildPerfChartsRow(opts.totals, opts.series)
  if (perfRow) body.append(perfRow)

  // Compact 7d Auto Wake-up status bar (shown when enabled, due, in progress, or last run failed)
  if (wakeEnabled || activeWakeDue || wakeBusy || wakeupState?.lastOk === false) {
    const bar = el(
      'div',
      `wakeup-bar${activeWakeDue ? ' due' : wakeupState?.lastOk === false ? ' err' : wakeEnabled ? ' active' : ''}`,
    )
    const left = el('div', 'wakeup-left')
    left.append(el('i', `wakeup-ind${wakeBusy ? ' spin-dot' : ''}`))
    let label = ''
    if (wakeBusy) {
      label = `正在发送 7d 极简唤醒请求（${wakeupState?.model || 'gemini-4-hydrogen-low'}）…`
    } else if (activeWakeDue) {
      label = wakeEnabled
        ? '当前账号 7d 已重置 / 未计时 · 将自动唤醒开启下周期'
        : '当前账号 7d 已重置 / 未计时 · 点击立即唤醒开启下周期'
    } else if (wakeupState?.lastOk === false && wakeupState.lastMessage) {
      label = wakeupState.lastMessage
    } else if (wakeEnabled && wakeupState?.nextScheduledAt) {
      const targetShort = wakeupState.nextScheduledEmail ? wakeupState.nextScheduledEmail.split('@')[0] : ''
      if (wakeupState.nextScheduledCrossAccount && targetShort) {
        label = `7d 自动叫醒 · ${formatShortTime(wakeupState.nextScheduledAt)} 单向切至 ${targetShort} 唤醒`
      } else {
        label = `7d 自动叫醒已开启 · 将于 ${formatShortTime(wakeupState.nextScheduledAt)} 自动开启下周期`
      }
    } else {
      label = '7d 自动叫醒已开启 · 监测所有联动账号重置时间'
    }
    const textSpan = el('span', 'wakeup-text num', label)
    const barTips: string[] = []
    if (wakeupState?.nextScheduledAt) {
      const who = wakeupState.nextScheduledEmail || '当前账号'
      barTips.push(
        `下次计划：${new Date(wakeupState.nextScheduledAt).toLocaleString()} · ${who}${wakeupState.nextScheduledCrossAccount ? '（到期单向切号唤醒，不来回切回；全局自动切号冷却 4h，空闲时执行）' : ''}`,
      )
    }
    if (wakeupState?.lastMessage) {
      barTips.push(`上次记录：${wakeupState.lastMessage}${wakeupState.lastAt ? `（${new Date(wakeupState.lastAt).toLocaleString()}）` : ''}`)
    }
    if (barTips.length) textSpan.title = barTips.join('\n')
    left.append(textSpan)

    const act = el('button', `quota-mode-btn${activeWakeDue ? ' highlight' : ''}`, wakeBusy ? '唤醒中…' : '立即唤醒')
    act.type = 'button'
    act.disabled = wakeBusy || Boolean(opts.accountBusy)
    act.title = `向当前活跃账号发送一条极简指令（${wakeupState?.model || 'gemini-4-hydrogen-low'}，effort: none）以开启新的 7d 计时周期`
    act.onclick = () => onTriggerWakeup(undefined, false)

    bar.append(left, act)
    body.append(bar)
  }

  if (snapshot?.error) {
    const warn = el('div', 'quota-stale-err', `上次刷新失败（显示缓存）：${snapshot.error}`)
    body.append(warn)
  }

  card.append(body)
  return card
}
