import type { LedgerResponse, PluginConfig, UsageRecord } from '../protocol.ts'
import { cacheHitRate, noSpeedReason, rowFloorSpeed, rowSpeed } from '../core/metrics.ts'
import { fmtCompact, fmtCost, fmtDuration, fmtExact, fmtPct, fmtTimeFull, fmtTimeShort } from './format.ts'
import { ICONS, svgIcon } from './icons.ts'

export interface TableCallbacks {
  onOpenRow: (row: UsageRecord) => void
  onPageChange: (nextOffset: number) => void
  onToggleOpen: () => void
  periodControl?: HTMLElement | null
  rangeBar?: HTMLElement | null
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

export function renderRequestsTable(
  container: HTMLElement,
  ledger: LedgerResponse,
  config: PluginConfig,
  pending: boolean,
  hasFilters: boolean,
  isOpen: boolean,
  cb: TableCallbacks,
): void {
  container.replaceChildren()

  const card = el('div', 'section-card')
  const t = ledger.totals
  const parts = [`${fmtCompact(ledger.total)} 条请求`]
  if (ledger.total > 0) {
    parts.push(`${fmtCompact(t.input)} in`)
    parts.push(`${fmtCompact(t.output)} out`)
    if (t.cache_write > 0) parts.push(`${fmtCompact(t.cache_write)} cache W`)
    if (t.cache_read > 0) parts.push(`${fmtCompact(t.cache_read)} cache R`)
    if (t.errors > 0) parts.push(`${fmtCompact(t.errors)} 失败`)
  }
  const exactTitle = `${fmtExact(ledger.total)} requests · ${fmtExact(t.input)} in · ${fmtExact(t.output)} out · ${fmtExact(t.cache_write)} cache write · ${fmtExact(t.cache_read)} cache read`

  // Collapsible card header
  const head = el('div', `section-head${isOpen ? '' : ' collapsed'}`)
  const toggle = el('button', 'collapse-btn')
  toggle.type = 'button'
  toggle.setAttribute('aria-expanded', String(isOpen))
  toggle.append(svgIcon(isOpen ? ICONS.chevDown : ICONS.chevRight, 13, 2))
  toggle.append(el('span', '', `请求明细 (${fmtExact(ledger.total)})`))
  toggle.onclick = () => cb.onToggleOpen()

  if (cb.periodControl) {
    head.append(toggle, cb.periodControl)
  } else {
    const headRight = el('span', 'faint num', isOpen ? '点击行查看详情' : `${fmtCompact(t.input + t.output + t.cache_read + t.cache_write)} tok · 已折叠`)
    headRight.style.fontSize = '10.5px'
    head.append(toggle, headRight)
  }
  card.append(head)

  if (cb.rangeBar) {
    const rbWrap = el('div', 'section-range-wrap')
    rbWrap.append(cb.rangeBar)
    card.append(rbWrap)
  }

  if (!isOpen) {
    container.append(card)
    return
  }

  // Summary strip inside card
  const sub = el('div', 'table-section-sub')
  const sumSpan = el('span', 'num', parts.join(' · '))
  sumSpan.title = exactTitle
  sub.append(sumSpan)
  card.append(sub)

  const wrap = el('div', `table-wrap${pending ? ' pending' : ''}`)

  if (!ledger.total) {
    const empty = el('div', 'empty-box')
    empty.append(
      el('strong', '', hasFilters ? '没有符合当前筛选条件的请求' : '当前时段暂无请求记录'),
      el(
        'span',
        '',
        hasFilters
          ? '尝试切换时间段或清除筛选条件。'
          : '插件直接扫描本机 Claude Code / Codex / Antigravity / Pi / DSH / OpenCode 会话日志，产生新会话后将自动显示。',
      ),
    )
    wrap.append(empty)
    card.append(wrap)
    container.append(card)
    return
  }

  const table = el('table', `led${config.inUncached ? '' : ' in-auto'}`)
  const thead = document.createElement('thead')
  const htr = document.createElement('tr')

  // Column definitions: [label, cls, tooltip]
  const cols: [string, string, string][] = [
    ['时间', '', '请求记录时间'],
    ['Agent / 模型', '', '调用的 Agent、请求/响应模型与来源'],
    ['In', 'n', config.inUncached ? '未命中缓存的输入 Token' : '宽栏显示未缓存输入，窄栏隐藏缓存列时自动显示含缓存完整 Prompt'],
    ['Out', 'n', '输出 Token（含思考 Token）'],
    ['Cache W', 'n col-opt', '缓存写入 Token'],
    ['Cache R', 'n col-opt', '缓存读取 Token'],
    ['命中率', 'n col-opt2', 'Prompt 缓存读取命中率'],
    ['花费', 'n', '按有效模型单价估算的花费'],
    ['TTFT', 'n col-opt2', '首字响应时间 (Time to First Token)'],
    ['耗时', 'n', '总耗时（≤10s 绿 · 10–30s 琥珀 · >30s 红）'],
    ['速度', 'n col-opt3', '输出速度 (tok/s)'],
    ['状态', '', '请求状态'],
  ]

  for (const [label, cls, tip] of cols) {
    const th = el('th', cls, label)
    if (tip) th.title = tip
    htr.append(th)
  }
  thead.append(htr)

  const tbody = document.createElement('tbody')

  for (const r of ledger.rows) {
    const tr = el('tr', `led-row${r.failed ? ' bad' : ''}`)
    tr.tabIndex = 0
    tr.dataset.key = r.id

    // 1. Time
    const tdTime = el('td', 'when-cell num', fmtTimeShort(r.t))
    tdTime.title = fmtTimeFull(r.t)
    tr.append(tdTime)

    // 2. Agent / Model (+ Provider subline)
    const tdAm = el('td', 'agent-model-cell')
    const topLine = el('div', 'am-top')
    const badge = el('span', 'agent-tag', shortAgentBadge(r.agent, r.agentName))
    badge.title = r.agentName
    const modelText = r.served || r.model || '—'
    const modelSpan = el('span', `model-name${r.swapped ? ' model-swap' : ''}`, modelText)
    modelSpan.title = r.swapped ? `Requested: ${r.req} → Served: ${r.served}` : modelText
    topLine.append(badge, modelSpan)
    const subParts = [r.providerName]
    if (r.effort) subParts.push(r.effort)
    if (r.subagent) subParts.push('subagent')
    const subLine = el('div', 'am-sub', subParts.join(' · '))
    tdAm.append(topLine, subLine)
    tr.append(tdAm)

    // 3. In (pure CSS @container switches uncached vs whole prompt when cache cols hide)
    const cachedTotal = r.cache_read + r.cache_write
    const wholePrompt = r.in + cachedTotal
    const tdIn = el('td', 'n')
    if (!r.cache_unknown && cachedTotal > 0) {
      tdIn.append(el('span', 'in-uncached', fmtCompact(r.in)), el('span', 'in-whole', fmtCompact(wholePrompt)))
    } else {
      tdIn.textContent = fmtCompact(r.in)
    }
    tdIn.title =
      cachedTotal > 0
        ? `Prompt ${fmtExact(wholePrompt)}: ${fmtExact(r.in)} new · ${fmtExact(r.cache_read)} cache read · ${fmtExact(r.cache_write)} cache write`
        : `${fmtExact(r.in)} input tokens`
    tr.append(tdIn)

    // 4. Out
    const tdOut = el('td', 'n', fmtCompact(r.out))
    tdOut.title =
      r.reasoning > 0
        ? `${fmtExact(r.out)} output tokens (${fmtExact(r.reasoning)} reasoning)`
        : `${fmtExact(r.out)} output tokens`
    tr.append(tdOut)

    // 5. Cache write (col-opt)
    const tdCw = el(
      'td',
      `n col-opt${r.cache_write ? '' : ' faint'}`,
      r.cache_unknown ? '—' : fmtCompact(r.cache_write),
    )
    tdCw.title = r.cache_unknown ? 'Cache not reported' : `${fmtExact(r.cache_write)} cache write`
    tr.append(tdCw)

    // 6. Cache read (col-opt)
    const tdCr = el(
      'td',
      `n col-opt${r.cache_read ? '' : ' faint'}`,
      r.cache_unknown ? '—' : fmtCompact(r.cache_read),
    )
    tdCr.title = r.cache_unknown ? 'Cache not reported' : `${fmtExact(r.cache_read)} cache read`
    tr.append(tdCr)

    // 7. Cache hit rate (col-opt2)
    const hit = cacheHitRate(r)
    const tdHit = el('td', `n col-opt2${hit === null ? ' faint' : ''}`, fmtPct(hit))
    tdHit.title = hit === null ? 'No cache data' : `Cache hit rate: ${fmtPct(hit)}`
    tr.append(tdHit)

    // 8. Cost
    const tdCost = el('td', `n ${r.priced ? 'cost-cell' : 'faint'}`, fmtCost(r.cost, config, r.priced))
    tdCost.title = r.priced
      ? r.pricing_model
        ? `${fmtCost(r.cost, config, true)} (参考定价: ${r.pricing_model})`
        : fmtCost(r.cost, config, true)
      : '未命中内置模型定价表'
    tr.append(tdCost)

    // 9. TTFT (col-opt2)
    const tdTtft = el('td', `n col-opt2${r.ttft_ms > 0 ? '' : ' faint'}`, r.ttft_ms > 0 ? fmtDuration(r.ttft_ms) : '—')
    if (r.ttft_ms > 0) tdTtft.title = `TTFT: ${fmtExact(r.ttft_ms)} ms`
    tr.append(tdTtft)

    // 10. Duration (+ inline TTFT subline when col-opt2 hidden)
    const durBand = r.ms <= 0 ? 'faint' : r.ms <= 10_000 ? 'dur-fast' : r.ms <= 30_000 ? 'dur-slow' : 'dur-long'
    const tdDur = el('td', `n ${durBand}`)
    tdDur.append(document.createTextNode(r.ms > 0 ? `${r.approx_ms ? '≈' : ''}${fmtDuration(r.ms)}` : '—'))
    if (r.ttft_ms > 0) {
      tdDur.append(el('span', 'ttft-sub', `TTFT ${fmtDuration(r.ttft_ms)}`))
    }
    tdDur.title =
      r.ms > 0
        ? `${fmtExact(r.ms)} ms${r.approx_ms ? ' (基于会话时间戳估算)' : ''}${r.ttft_ms > 0 ? ` · TTFT ${fmtDuration(r.ttft_ms)}` : ''}`
        : '本地日志未记录耗时'
    tr.append(tdDur)

    // 11. Speed (col-opt3)
    const spd = rowSpeed(r)
    const fl = rowFloorSpeed(r)
    const tdSpd = el(
      'td',
      `n col-opt3${spd > 0 || fl > 0 ? '' : ' faint'}`,
      spd > 0 ? `${Math.round(spd)} t/s` : fl > 0 ? `≥${Math.round(fl)} t/s` : '—',
    )
    tdSpd.title =
      spd > 0
        ? `${Math.round(spd)} tok/s (首字后输出速度)`
        : fl > 0
          ? `≥${Math.round(fl)} tok/s (整轮输出下界速度)`
          : noSpeedReason(r)
    tr.append(tdSpd)

    // 12. Status
    const tdSt = el('td')
    const st = el('span', `st-pill${r.failed ? ' bad' : r.canceled ? ' gone' : ''}`)
    st.append(el('i', 'st-dot'))
    const stText = r.status ? String(r.status) : r.failed ? '失败' : r.canceled ? '取消' : 'OK'
    st.append(el('span', 'st-label', stText))
    st.title = r.err ? `${stText}: ${r.err}` : stText
    tdSt.append(st)
    tr.append(tdSt)

    tr.addEventListener('click', () => cb.onOpenRow(r))
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        cb.onOpenRow(r)
      }
    })

    tbody.append(tr)
  }

  table.append(thead, tbody)

  // Compact 2-line feed view for narrow sidebars (< 540px) — zero horizontal scrolling
  const feed = el('div', 'req-feed')
  for (const r of ledger.rows) {
    const item = el('div', `req-item${r.failed ? ' bad' : ''}`)
    item.tabIndex = 0
    item.dataset.key = r.id

    const row1 = el('div', 'req-row1')
    const r1Left = el('div', 'req-row1-left')
    const dot = el('i', 'st-dot')
    if (r.failed) dot.style.background = 'var(--bad)'
    else if (r.canceled) dot.style.background = 'var(--orca-muted-foreground, #8e8e93)'

    const badge = el('span', 'agent-tag', shortAgentBadge(r.agent, r.agentName))
    badge.title = r.agentName

    const modelText = r.served || r.model || '—'
    const modelSpan = el('span', `model-name${r.swapped ? ' model-swap' : ''}`, modelText)
    modelSpan.title = r.swapped ? `Requested: ${r.req} → Served: ${r.served}` : modelText
    r1Left.append(dot, badge, modelSpan)

    const r1Right = el('div', 'req-row1-right num')
    const costSpan = el('span', r.priced ? 'cost-cell' : 'faint', fmtCost(r.cost, config, r.priced))
    const durBand = r.ms <= 0 ? 'faint' : r.ms <= 10_000 ? 'dur-fast' : r.ms <= 30_000 ? 'dur-slow' : 'dur-long'
    const durSpan = el('span', durBand, r.ms > 0 ? `${r.approx_ms ? '≈' : ''}${fmtDuration(r.ms)}` : '—')
    r1Right.append(costSpan, durSpan)
    row1.append(r1Left, r1Right)

    const row2 = el('div', 'req-row2 num')
    const cachedTotal = r.cache_read + r.cache_write
    const wholePrompt = r.in + cachedTotal
    const inShown = !config.inUncached && !r.cache_unknown && cachedTotal > 0 ? wholePrompt : r.in
    const hit = cacheHitRate(r)
    const spd = rowSpeed(r)
    const fl = rowFloorSpeed(r)

    const segs: string[] = [
      fmtTimeShort(r.t),
      `${fmtCompact(inShown)} in / ${fmtCompact(r.out)} out`,
    ]
    if (hit !== null && hit > 0) segs.push(`${fmtPct(hit)} 命中`)
    if (r.ttft_ms > 0) segs.push(`TTFT ${fmtDuration(r.ttft_ms)}`)
    if (spd > 0) segs.push(`${Math.round(spd)} t/s`)
    else if (fl > 0) segs.push(`≥${Math.round(fl)} t/s`)

    segs.forEach((txt, idx) => {
      if (idx > 0) row2.append(el('span', 'req-sep', '·'))
      row2.append(el('span', 'req-metric', txt))
    })

    item.append(row1, row2)
    if (r.failed && r.err) {
      item.append(el('div', 'req-err-line', r.err))
    }

    item.addEventListener('click', () => cb.onOpenRow(r))
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        cb.onOpenRow(r)
      }
    })
    feed.append(item)
  }

  wrap.append(feed, table)

  // Pagination footer
  const totalPages = Math.max(1, Math.ceil(ledger.total / ledger.limit))
  const curPage = Math.floor(ledger.offset / ledger.limit) + 1
  if (totalPages > 1) {
    const pager = el('div', 'pager')
    const rangeStart = ledger.offset + 1
    const rangeEnd = Math.min(ledger.total, ledger.offset + ledger.rows.length)
    pager.append(el('span', 'num', `${rangeStart}–${rangeEnd} / ${fmtExact(ledger.total)}`))

    const btns = el('div', 'pager-btns')
    const prev = el('button', 'icon-btn', '‹ 上一页')
    prev.type = 'button'
    prev.disabled = curPage <= 1
    prev.onclick = () => cb.onPageChange(Math.max(0, ledger.offset - ledger.limit))

    const jump = document.createElement('input')
    jump.type = 'number'
    jump.min = '1'
    jump.max = String(totalPages)
    jump.value = String(curPage)
    jump.className = 'page-jump num'
    jump.title = `跳页 (1–${totalPages})`
    jump.addEventListener('change', () => {
      const target = Math.max(1, Math.min(totalPages, Number.parseInt(jump.value, 10) || 1))
      cb.onPageChange((target - 1) * ledger.limit)
    })

    const ofSpan = el('span', 'num', `/ ${totalPages}`)

    const next = el('button', 'icon-btn', '下一页 ›')
    next.type = 'button'
    next.disabled = curPage >= totalPages
    next.onclick = () => cb.onPageChange(Math.min((totalPages - 1) * ledger.limit, ledger.offset + ledger.limit))

    btns.append(prev, jump, ofSpan, next)
    pager.append(btns)
    wrap.append(pager)
  }

  card.append(wrap)
  container.append(card)
}

function shortAgentBadge(agent: string, fullName: string): string {
  switch (agent) {
    case 'claude':
      return 'Claude'
    case 'codex':
      return 'Codex'
    case 'agy':
      return 'AGY'
    case 'pi':
      return 'Pi'
    case 'omp':
      return 'OMP'
    case 'dsh':
      return 'DSH'
    case 'opencode':
      return 'OC'
    default:
      return fullName.slice(0, 6)
  }
}
