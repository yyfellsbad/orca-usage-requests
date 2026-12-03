import type {
  AgyAccountStatus,
  AgyQuotaSnapshot,
  ChartMetric,
  LedgerQuery,
  LedgerResponse,
  PeriodPreset,
  PluginConfig,
  ShareItem,
  SplitDimension,
  StatusFilter,
  UsageRecord,
} from '../protocol.ts'
import '../protocol.ts'
import { allTokensOf, cacheHitRate } from '../core/metrics.ts'
import { hideChartTooltip, renderBreakdownRank, renderSpeedRanking, renderTrendChart } from './charts.ts'
import { renderRequestDetail } from './detail.ts'
import { fmtCompact, fmtCost, fmtDuration, fmtExact, fmtPct, fmtSpeed } from './format.ts'
import { ICONS, svgIcon } from './icons.ts'
import { buildQuotaCard, type AccountNotice, type PendingProcessGuard } from './quota.ts'
import { renderRequestsTable } from './table.ts'

const PERIOD_OPTIONS: readonly [PeriodPreset, string][] = [
  ['today', '今日'],
  ['7d', '7 天'],
  ['30d', '30 天'],
  ['all', '全部'],
]

const METRIC_OPTIONS: readonly [ChartMetric, string][] = [
  ['tokens', 'Tokens'],
  ['cost', '花费'],
  ['calls', '请求'],
  ['speed', '速度'],
  ['ttft', 'TTFT'],
]

const SPLIT_OPTIONS: readonly [SplitDimension, string][] = [
  ['model', '模型'],
  ['agent', 'Agent'],
  ['provider', '供应商'],
  ['modelAt', '模型·供应商'],
]

const PREFS_STORAGE_KEY = 'ui.prefs.v1'
const PAGE_LIMIT = 50

interface UiPrefs {
  period?: string
  metric?: ChartMetric
  split?: SplitDimension
  chartStyle?: 'bars' | 'line'
  speedMode?: 'model' | 'provider'
  quotaOpen?: boolean
  quotaShowUsed?: boolean
  quotaShow3p?: boolean
  analyticsOpen?: boolean
  tableOpen?: boolean
  autoRefresh?: boolean
}

const state = {
  config: {
    defaultPeriod: 'today' as PeriodPreset,
    refreshIntervalSec: 600,
    currency: 'USD' as const,
    cnyRate: 7.2,
    inUncached: false,
    scanWsl: true,
    extraLogDirs: '',
    agyPath: 'agy',
  } as PluginConfig,
  period: 'today',
  customRangeOpen: false,
  day: '',
  agent: '',
  provider: '',
  model: '',
  status: '' as StatusFilter,
  q: '',
  offset: 0,
  metric: 'tokens' as ChartMetric,
  split: 'model' as SplitDimension,
  chartStyle: 'bars' as 'bars' | 'line',
  speedMode: 'model' as 'model' | 'provider',
  quotaOpen: true,
  quotaShowUsed: false,
  quotaShow3p: false,
  quotaLoading: false,
  quota: null as AgyQuotaSnapshot | null,
  accountStatus: null as AgyAccountStatus | null,
  accountBusy: '',
  accountNotice: null as AccountNotice | null,
  pendingGuard: null as PendingProcessGuard | null,
  confirmRemoveEmail: '',
  analyticsOpen: true,
  tableOpen: true,
  autoRefresh: true,
  loading: true,
  pending: false,
  refreshing: false,
  error: '',
  ledger: null as LedgerResponse | null,
  selectedRow: null as UsageRecord | null,
  savedScrollY: 0,
}

let reqSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | null = null
let autoTimer: ReturnType<typeof setInterval> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let chartResizeObs: ResizeObserver | null = null

const app = document.getElementById('app') as HTMLDivElement

function showToast(msg: string, isErr = false): void {
  document.querySelectorAll('.toast').forEach((n) => n.remove())
  const t = document.createElement('div')
  t.className = `toast${isErr ? ' err' : ''}`
  t.textContent = msg
  document.body.append(t)
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.remove(), isErr ? 5000 : 2800)
}

function savePrefs(): void {
  const prefs: UiPrefs = {
    period: state.period,
    metric: state.metric,
    split: state.split,
    chartStyle: state.chartStyle,
    speedMode: state.speedMode,
    quotaOpen: state.quotaOpen,
    quotaShowUsed: state.quotaShowUsed,
    quotaShow3p: state.quotaShow3p,
    analyticsOpen: state.analyticsOpen,
    tableOpen: state.tableOpen,
    autoRefresh: state.autoRefresh,
  }
  void window.orca.storage.set(PREFS_STORAGE_KEY, prefs as unknown as Record<string, string | boolean>).catch(() => {})
}

async function fetchAccountStatus(probe = false): Promise<void> {
  try {
    state.accountStatus = await window.orca.plugin.request('accounts.agy.status', { probe })
    if (state.pendingGuard && state.accountStatus.runningProcesses.length === 0) {
      // Processes are now clear — clear the guard banner automatically
      state.pendingGuard = null
    }
    if (!state.selectedRow) render()
  } catch {
    // ignore
  }
}

async function handleSaveCurrentAccount(): Promise<void> {
  if (state.accountBusy) return
  state.accountNotice = null
  state.accountBusy = '正在识别并保存当前活跃账号至 Windows 凭据保险库…'
  render()
  try {
    const res = await window.orca.plugin.request('accounts.agy.save', {})
    if (res.status) state.accountStatus = res.status
    state.accountNotice = { tone: res.ok ? 'ok' : 'err', text: res.message }
    showToast(res.message, !res.ok)
  } catch (err) {
    const msg = err instanceof Error ? err.message : '保存账号失败'
    state.accountNotice = { tone: 'err', text: msg }
    showToast(msg, true)
  } finally {
    state.accountBusy = ''
    render()
  }
}

async function handleSwitchAccount(email: string, stopProcesses = false): Promise<void> {
  if (state.accountBusy) return
  state.confirmRemoveEmail = ''
  state.accountNotice = null
  state.accountBusy = stopProcesses
    ? `正在关闭相关进程并切换至 ${email}…`
    : `正在检测进程并切换至 ${email}…`
  render()
  try {
    const res = await window.orca.plugin.request('accounts.agy.switch', { email, stopProcesses })
    if (res.status) state.accountStatus = res.status
    if (res.quota) state.quota = res.quota

    if (res.needsStopProcesses) {
      state.pendingGuard = {
        kind: 'switch',
        targetEmail: email,
        processes: res.runningProcesses || [],
        message: res.message,
      }
      if (state.accountStatus && res.runningProcesses) {
        state.accountStatus = { ...state.accountStatus, runningProcesses: res.runningProcesses }
      }
      showToast('请先确认关闭相关进程', true)
    } else {
      state.pendingGuard = null
      state.accountNotice = { tone: res.ok ? 'ok' : 'err', text: res.message }
      showToast(res.message, !res.ok)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '切换失败'
    state.accountNotice = { tone: 'err', text: msg }
    showToast(msg, true)
  } finally {
    state.accountBusy = ''
    render()
  }
}

async function handlePrepareLogin(stopProcesses = false): Promise<void> {
  if (state.accountBusy) return
  state.confirmRemoveEmail = ''
  state.accountNotice = null
  state.accountBusy = stopProcesses ? '正在关闭相关进程并准备新账号登录…' : '正在检测相关进程…'
  render()
  try {
    const res = await window.orca.plugin.request('accounts.agy.prepareLogin', {
      stopProcesses,
      launchAgy: true,
    })
    if (res.status) state.accountStatus = res.status
    if (res.needsStopProcesses) {
      state.pendingGuard = {
        kind: 'prepareLogin',
        processes: res.runningProcesses || [],
        message: res.message,
      }
      if (state.accountStatus && res.runningProcesses) {
        state.accountStatus = { ...state.accountStatus, runningProcesses: res.runningProcesses }
      }
      showToast('请先确认关闭相关进程', true)
    } else {
      state.pendingGuard = null
      state.accountNotice = { tone: res.ok ? 'ok' : 'err', text: res.message }
      showToast(res.message, !res.ok)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '准备登录失败'
    state.accountNotice = { tone: 'err', text: msg }
    showToast(msg, true)
  } finally {
    state.accountBusy = ''
    render()
  }
}

async function handleRemoveProfile(email: string): Promise<void> {
  if (state.accountBusy) return
  state.confirmRemoveEmail = ''
  state.accountNotice = null
  state.accountBusy = `正在移除 ${email}…`
  render()
  try {
    const res = await window.orca.plugin.request('accounts.agy.remove', { email })
    if (res.status) state.accountStatus = res.status
    state.accountNotice = { tone: res.ok ? 'ok' : 'err', text: res.message }
    showToast(res.message, !res.ok)
  } catch (err) {
    const msg = err instanceof Error ? err.message : '移除失败'
    state.accountNotice = { tone: 'err', text: msg }
    showToast(msg, true)
  } finally {
    state.accountBusy = ''
    render()
  }
}

async function fetchQuota(refresh = false): Promise<void> {
  if (state.quotaLoading) return
  state.quotaLoading = true
  if (!state.selectedRow) render()
  try {
    const snap = await window.orca.plugin.request('quota.agy.get', { refresh })
    state.quota = snap
  } catch (err) {
    state.quota = {
      reading: state.quota?.reading || null,
      updatedAt: state.quota?.updatedAt || Date.now(),
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    state.quotaLoading = false
    if (!state.selectedRow) render()
  }
}

function currentQuery(): LedgerQuery {
  const q: LedgerQuery = {
    period: state.period,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    offset: state.offset,
    limit: PAGE_LIMIT,
  }
  if (state.day) q.day = state.day
  if (state.agent) q.agent = state.agent
  if (state.provider) q.provider = state.provider
  if (state.model) q.model = state.model
  if (state.status) q.status = state.status
  if (state.q.trim()) q.q = state.q.trim()
  return q
}

async function fetchLedger(quiet = false): Promise<void> {
  const seq = ++reqSeq
  if (!quiet) {
    if (!state.ledger) {
      state.loading = true
      render()
    } else {
      state.pending = true
      const tw = app.querySelector('.table-wrap')
      if (tw) tw.classList.add('pending')
    }
  }

  try {
    const res = await window.orca.plugin.request('ledger.query', currentQuery())
    if (seq !== reqSeq) return

    // Clear stale filters if they no longer exist in the new period
    const missingAgent = state.agent && !res.agents.some((a) => a.id === state.agent)
    const missingProv = state.provider && !res.providers.some((p) => p.id === state.provider)
    if (missingAgent || missingProv) {
      if (missingAgent) state.agent = ''
      if (missingProv) state.provider = ''
      state.offset = 0
      void fetchLedger(quiet)
      return
    }

    const unchanged = quiet && state.ledger && JSON.stringify(res) === JSON.stringify(state.ledger)
    state.ledger = res
    state.loading = false
    state.pending = false
    state.error = ''
    if (!unchanged && !state.selectedRow) {
      render()
    }
  } catch (err) {
    if (seq !== reqSeq) return
    state.loading = false
    state.pending = false
    state.error = err instanceof Error ? err.message : String(err)
    render()
  }
}

async function manualRefresh(): Promise<void> {
  if (state.refreshing) return
  state.refreshing = true
  render()
  try {
    const [res] = await Promise.all([
      window.orca.plugin.request('ledger.refresh', { force: false }),
      fetchQuota(true),
    ])
    await fetchLedger(false)
    showToast(`已刷新 ${fmtExact(res.totalRecords)} 条记录（扫描 ${res.filesScanned} 个更新文件）`)
  } catch (err) {
    showToast(err instanceof Error ? err.message : '刷新失败', true)
  } finally {
    state.refreshing = false
    render()
  }
}

async function exportCsv(): Promise<void> {
  try {
    const res = await window.orca.plugin.request('ledger.exportCsv', currentQuery())
    if (!window.orca.files) {
      showToast('当前环境不支持保存对话框', true)
      return
    }
    const saved = await window.orca.files.saveAs({
      suggestedName: res.filename,
      mimeType: 'text/csv;charset=utf-8',
      data: res.csv,
    })
    if (saved.status === 'saved') {
      showToast(`已导出 ${fmtExact(res.rowCount)} 条记录`)
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '导出失败', true)
  }
}

function resetAutoTimer(): void {
  if (autoTimer) {
    clearInterval(autoTimer)
    autoTimer = null
  }
  const sec = state.config.refreshIntervalSec
  if (state.autoRefresh && sec > 0) {
    autoTimer = setInterval(() => {
      if (!document.hidden && !state.selectedRow) {
        void window.orca.plugin
          .request('ledger.refresh', { force: false })
          .then(() => fetchLedger(true))
          .catch(() => {})
      }
    }, Math.max(5, sec) * 1000)
  }
}

function openRowDetail(row: UsageRecord): void {
  state.savedScrollY = window.scrollY
  state.selectedRow = row
  hideChartTooltip()
  render()
  window.scrollTo(0, 0)
}

function closeRowDetail(): void {
  const prevId = state.selectedRow?.id
  state.selectedRow = null
  render()
  window.scrollTo(0, state.savedScrollY)
  if (prevId) {
    const target = app.querySelector(
      `.req-item[data-key="${CSS.escape(prevId)}"], tr.led-row[data-key="${CSS.escape(prevId)}"]`,
    ) as HTMLElement | null
    target?.focus({ preventScroll: true })
  }
}

function buildTopbar(): HTMLElement {
  const bar = document.createElement('div')
  bar.className = 'topbar'

  const segs = document.createElement('div')
  segs.className = 'segs'
  segs.setAttribute('role', 'group')
  segs.setAttribute('aria-label', '时间段')

  const isPreset = PERIOD_OPTIONS.some(([id]) => id === state.period)
  for (const [id, label] of PERIOD_OPTIONS) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = state.period === id ? 'on' : ''
    b.textContent = label
    b.onclick = () => {
      if (state.period === id) return
      state.period = id
      state.day = ''
      state.offset = 0
      state.customRangeOpen = false
      savePrefs()
      void fetchLedger(false)
    }
    segs.append(b)
  }

  // Custom range toggle button inside segs
  const customBtn = document.createElement('button')
  customBtn.type = 'button'
  customBtn.className = !isPreset || state.customRangeOpen ? 'on' : ''
  customBtn.title = '自定义日期范围'
  customBtn.append(svgIcon(ICONS.calendar, 12, 1.7))
  if (!isPreset) {
    const span = document.createElement('span')
    span.textContent = state.period.replace('..', ' ~ ')
    customBtn.append(span)
  }
  customBtn.onclick = () => {
    state.customRangeOpen = !state.customRangeOpen
    render()
  }
  segs.append(customBtn)

  const right = document.createElement('div')
  right.className = 'topbar-right'

  // Auto-refresh toggle
  const autoBtn = document.createElement('button')
  autoBtn.type = 'button'
  autoBtn.className = `icon-btn${state.autoRefresh && state.config.refreshIntervalSec > 0 ? ' active' : ''}`
  const sec = state.config.refreshIntervalSec
  const intervalLabel = sec >= 60 && sec % 60 === 0 ? `${sec / 60} 分钟` : `${sec}s`
  autoBtn.title =
    sec > 0
      ? `自动刷新：${state.autoRefresh ? `开启 (${intervalLabel})` : '已暂停'}`
      : '自动刷新已在设置中关闭 (0s)'
  autoBtn.append(svgIcon(ICONS.pulse, 13, 1.8))
  autoBtn.onclick = () => {
    state.autoRefresh = !state.autoRefresh
    savePrefs()
    resetAutoTimer()
    render()
  }

  // Manual refresh
  const refBtn = document.createElement('button')
  refBtn.type = 'button'
  refBtn.className = `icon-btn${state.refreshing ? ' spin' : ''}`
  refBtn.title = '立即重新扫描本地日志'
  refBtn.setAttribute('aria-label', '刷新')
  refBtn.append(svgIcon(ICONS.refresh, 13, 1.8))
  refBtn.onclick = () => void manualRefresh()

  // Export CSV
  const expBtn = document.createElement('button')
  expBtn.type = 'button'
  expBtn.className = 'icon-btn'
  expBtn.title = '导出当前筛选结果为 CSV'
  expBtn.disabled = !state.ledger?.total
  expBtn.append(svgIcon(ICONS.download, 13, 1.8))
  expBtn.onclick = () => void exportCsv()

  right.append(autoBtn, refBtn, expBtn)
  bar.append(segs, right)
  return bar
}

function buildRangeBar(): HTMLElement | null {
  if (!state.customRangeOpen) return null
  const row = document.createElement('div')
  row.className = 'range-bar'

  const todayIso = new Date().toISOString().slice(0, 10)
  const parts = state.period.includes('..') ? state.period.split('..') : [todayIso, todayIso]

  const fromIn = document.createElement('input')
  fromIn.type = 'date'
  fromIn.value = parts[0] || todayIso
  fromIn.max = todayIso

  const sep = document.createElement('span')
  sep.textContent = '至'

  const toIn = document.createElement('input')
  toIn.type = 'date'
  toIn.value = parts[1] || todayIso
  toIn.max = todayIso

  const apply = document.createElement('button')
  apply.type = 'button'
  apply.className = 'btn-primary'
  apply.textContent = '应用'
  apply.onclick = () => {
    if (!fromIn.value || !toIn.value) return
    state.period = `${fromIn.value}..${toIn.value}`
    state.day = ''
    state.offset = 0
    state.customRangeOpen = false
    savePrefs()
    void fetchLedger(false)
  }

  row.append(fromIn, sep, toIn, apply)
  return row
}

function buildFilterBar(l: LedgerResponse | null): HTMLElement {
  const wrap = document.createElement('div')
  wrap.className = 'filters'

  const makeSelect = (
    ariaLabel: string,
    allLabel: string,
    value: string,
    options: { id: string; name: string; count?: number }[],
    onChange: (val: string) => void,
  ) => {
    const sel = document.createElement('select')
    sel.className = 'ctrl'
    sel.setAttribute('aria-label', ariaLabel)
    const optAll = document.createElement('option')
    optAll.value = ''
    optAll.textContent = allLabel
    sel.append(optAll)
    for (const o of options) {
      const opt = document.createElement('option')
      opt.value = o.id
      opt.textContent = o.count != null ? `${o.name} (${o.count})` : o.name
      if (o.id === value) opt.selected = true
      sel.append(opt)
    }
    sel.onchange = () => onChange(sel.value)
    return sel
  }

  wrap.append(
    makeSelect('Agent', '全部 Agent', state.agent, l?.agents || [], (v) => {
      state.agent = v
      state.offset = 0
      void fetchLedger(false)
    }),
  )

  if ((l?.providers.length || 0) > 1 || state.provider) {
    wrap.append(
      makeSelect('供应商', '全部供应商', state.provider, l?.providers || [], (v) => {
        state.provider = v
        state.offset = 0
        void fetchLedger(false)
      }),
    )
  }

  wrap.append(
    makeSelect('模型', '全部模型', state.model, l?.models || [], (v) => {
      state.model = v
      state.offset = 0
      void fetchLedger(false)
    }),
  )

  // Status segmented pill (All / Failed)
  const stSeg = document.createElement('div')
  stSeg.className = 'segs'
  for (const [id, label] of [
    ['', '全部'],
    ['failed', '失败'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = state.status === id ? 'on' : ''
    b.textContent = label
    b.onclick = () => {
      if (state.status === id) return
      state.status = id
      state.offset = 0
      void fetchLedger(false)
    }
    stSeg.append(b)
  }
  wrap.append(stSeg)

  // Search box
  const sw = document.createElement('div')
  sw.className = 'search-wrap'
  sw.append(svgIcon(ICONS.search, 12, 1.8))
  const inp = document.createElement('input')
  inp.type = 'search'
  inp.className = 'ctrl'
  inp.placeholder = '搜索模型 / Session / 错误…'
  inp.value = state.q
  inp.addEventListener('input', () => {
    state.q = inp.value
    state.offset = 0
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => void fetchLedger(false), 220)
  })
  sw.append(inp)
  if (state.q) {
    const clr = document.createElement('button')
    clr.type = 'button'
    clr.className = 'search-clear'
    clr.title = '清空搜索'
    clr.append(svgIcon(ICONS.close, 11, 2))
    clr.onclick = () => {
      state.q = ''
      state.offset = 0
      void fetchLedger(false)
    }
    sw.append(clr)
  }
  wrap.append(sw)

  return wrap
}

function buildActiveChips(): HTMLElement | null {
  const chips: { label: string; clear: () => void }[] = []
  if (state.day) chips.push({ label: `日期: ${state.day}`, clear: () => (state.day = '') })
  if (state.agent) chips.push({ label: `Agent: ${state.agent}`, clear: () => (state.agent = '') })
  if (state.provider) chips.push({ label: `供应商: ${state.provider}`, clear: () => (state.provider = '') })
  if (state.model) chips.push({ label: `模型: ${state.model}`, clear: () => (state.model = '') })
  if (state.status === 'failed') chips.push({ label: '仅失败请求', clear: () => (state.status = '') })
  if (!chips.length) return null

  const row = document.createElement('div')
  row.className = 'active-chips'
  for (const c of chips) {
    const el = document.createElement('span')
    el.className = 'chip'
    const txt = document.createElement('span')
    txt.textContent = c.label
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.title = '移除筛选'
    btn.append(svgIcon(ICONS.close, 10, 2.2))
    btn.onclick = () => {
      c.clear()
      state.offset = 0
      void fetchLedger(false)
    }
    el.append(txt, btn)
    row.append(el)
  }

  if (chips.length > 1) {
    const clearAll = document.createElement('button')
    clearAll.type = 'button'
    clearAll.className = 'kpi-jump'
    clearAll.style.fontSize = '11px'
    clearAll.textContent = '清除全部'
    clearAll.onclick = () => {
      state.day = ''
      state.agent = ''
      state.provider = ''
      state.model = ''
      state.status = ''
      state.q = ''
      state.offset = 0
      void fetchLedger(false)
    }
    row.append(clearAll)
  }
  return row
}

function buildKpiGrid(l: LedgerResponse): HTMLElement {
  const t = l.totals
  const grid = document.createElement('div')
  grid.className = 'kpi-grid'

  const makeCard = (
    cls: string,
    iconPath: string,
    label: string,
    value: string,
    unit = '',
    valCls = '',
    title = '',
  ) => {
    const card = document.createElement('div')
    card.className = `kpi-card ${cls}`
    if (title) card.title = title

    const head = document.createElement('div')
    head.className = 'kpi-head'
    const ico = document.createElement('span')
    ico.className = 'kpi-ico'
    ico.append(svgIcon(iconPath, 11, 1.85))
    const k = document.createElement('span')
    k.className = 'kpi-k'
    k.textContent = label
    head.append(ico, k)

    const vRow = document.createElement('div')
    vRow.className = 'kpi-v-row'
    const v = document.createElement('span')
    v.className = `kpi-v num${valCls ? ' ' + valCls : ''}`
    v.textContent = value
    vRow.append(v)
    if (unit) {
      const u = document.createElement('span')
      u.className = 'kpi-unit num'
      u.textContent = unit
      vRow.append(u)
    }

    card.append(head, vRow)
    grid.append(card)
    return card
  }

  // Row 1 (2 Hero Cards): Tokens + Cost
  // 1. Tokens
  const totalTok = allTokensOf(t)
  const cachedTok = t.cache_read + t.cache_write
  const cTok = makeCard(
    'kpi-hero kpi-tokens',
    ICONS.layers,
    'Tokens',
    fmtCompact(totalTok),
    '',
    '',
    `总计 ${fmtExact(totalTok)} tokens（输入 ${fmtExact(t.input)} · 输出 ${fmtExact(t.output)} · 缓存 ${fmtExact(cachedTok)}）`,
  )
  const subTok = document.createElement('span')
  subTok.className = 'kpi-sub num'
  subTok.textContent = `${fmtCompact(t.input)} in · ${fmtCompact(t.output)} out${cachedTok ? ` · ${fmtCompact(cachedTok)} cache` : ''}`
  cTok.append(subTok)

  // 2. Cost
  const hasCost = t.cost > 0 || (t.calls > 0 && t.unpriced < t.calls)
  const cCost = makeCard(
    'kpi-hero kpi-cost',
    ICONS.coin,
    '估算花费',
    hasCost ? fmtCost(t.cost, state.config, true) : '—',
    '',
    hasCost ? 'cost' : '',
    t.unpriced > 0 ? `${t.unpriced} 条请求未命中内置模型定价表，未计入总花费` : '基于有效模型单价估算',
  )
  const subCost = document.createElement('span')
  subCost.className = 'kpi-sub num'
  const pricedCalls = Math.max(0, t.calls - t.unpriced)
  const avgCallCost = hasCost && pricedCalls > 0 ? fmtCost(t.cost / pricedCalls, state.config, true) : ''
  subCost.textContent =
    t.unpriced > 0
      ? `${avgCallCost ? `均 ${avgCallCost}/次 · ` : ''}${fmtExact(t.unpriced)} 未计价`
      : avgCallCost
        ? `均 ${avgCallCost}/次 · 按单价估算`
        : '按有效单价估算'
  cCost.append(subCost)

  // Row 2 (3 Telemetry Cards): Requests + Cache Hit + Output Speed
  // 3. Requests
  const cReq = makeCard('kpi-stat kpi-req', ICONS.pulse, '请求数', fmtCompact(t.calls), '', '', `${fmtExact(t.calls)} 次请求`)
  const subReq = document.createElement('span')
  subReq.className = 'kpi-sub num'
  if (t.errors > 0) {
    const jump = document.createElement('button')
    jump.type = 'button'
    jump.className = `kpi-jump bad${state.status === 'failed' ? ' on' : ''}`
    jump.textContent = `${fmtCompact(t.errors)} 失败`
    jump.onclick = () => {
      state.status = state.status === 'failed' ? '' : 'failed'
      state.offset = 0
      void fetchLedger(false)
    }
    const settled = Math.max(1, t.calls - t.canceled)
    const okPct = ((1 - t.errors / settled) * 100).toFixed(1)
    subReq.append(jump, document.createTextNode(` · ${okPct}%`))
  } else {
    subReq.textContent = t.calls > 0 ? '100% 成功' : '暂无请求'
  }
  cReq.append(subReq)

  // 4. Cache hit rate + glowing meter bar
  const hit = cacheHitRate(t)
  const cHit = makeCard(
    'kpi-stat kpi-cache',
    ICONS.cache,
    '缓存命中',
    fmtPct(hit),
    '',
    hit !== null && hit >= 0.7 ? 'ok' : '',
    hit !== null
      ? `缓存读取 ${fmtExact(t.cache_read)} / 完整 Prompt ${fmtExact(t.input + t.cache_read + t.cache_write)}`
      : '暂无缓存统计',
  )
  const meter = document.createElement('div')
  meter.className = 'meter kpi-meter'
  const fill = document.createElement('i')
  fill.style.width = `${((hit || 0) * 100).toFixed(1)}%`
  meter.append(fill)
  cHit.append(meter)

  // 5. Output speed + avg TTFT
  const rawSpeed =
    t.median_tps > 0
      ? Math.round(t.median_tps).toString()
      : t.median_floor_tps > 0
        ? `≥${Math.round(t.median_floor_tps)}`
        : '—'
  const speedUnit = t.median_tps > 0 || t.median_floor_tps > 0 ? 'tok/s' : ''
  const avgTtft = t.timed > 0 ? t.ttft_ms / t.timed : 0
  const cSpd = makeCard(
    'kpi-stat kpi-speed',
    ICONS.bolt,
    '输出速度',
    rawSpeed,
    speedUnit,
    'speed',
    `流式响应首字后中位输出速度${avgTtft > 0 ? ` · 均首字 ${fmtDuration(avgTtft)}（${fmtExact(t.timed)} 条计时）` : ''}`,
  )
  const subSpd = document.createElement('span')
  subSpd.className = 'kpi-sub num'
  subSpd.textContent = avgTtft > 0 ? `首字 ${fmtDuration(avgTtft)}` : '暂无 TTFT'
  cSpd.append(subSpd)

  return grid
}

function buildAnalyticsSection(l: LedgerResponse): HTMLElement {
  const card = document.createElement('div')
  card.className = 'section-card'

  const head = document.createElement('div')
  head.className = `section-head${state.analyticsOpen ? '' : ' collapsed'}`

  const toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'collapse-btn'
  toggle.append(svgIcon(state.analyticsOpen ? ICONS.chevDown : ICONS.chevRight, 13, 2))
  const ttl = document.createElement('span')
  ttl.textContent = '趋势图表与维度排行'
  toggle.append(ttl)
  toggle.onclick = () => {
    state.analyticsOpen = !state.analyticsOpen
    savePrefs()
    render()
  }
  head.append(toggle)

  if (!state.analyticsOpen) {
    const brief = document.createElement('span')
    brief.className = 'faint'
    brief.style.fontSize = '10.5px'
    brief.textContent = `${l.bucket === 'hour' ? '按小时' : l.bucket === 'day' ? '按天' : '按周'} · 已折叠`
    head.append(brief)
    card.append(head)
    return card
  }

  card.append(head)

  const body = document.createElement('div')
  body.className = 'section-body'

  // Chart controls row: metric pills + bars/line toggle + split pills
  const controls = document.createElement('div')
  controls.className = 'chart-controls'

  const left = document.createElement('div')
  left.className = 'chart-controls-left'

  const mSeg = document.createElement('div')
  mSeg.className = 'segs'
  for (const [id, label] of METRIC_OPTIONS) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = state.metric === id ? 'on' : ''
    b.textContent = label
    b.onclick = () => {
      if (state.metric === id) return
      state.metric = id
      savePrefs()
      render()
    }
    mSeg.append(b)
  }

  const styleSeg = document.createElement('div')
  styleSeg.className = 'segs'
  for (const [id, iconPath, tip] of [
    ['bars', ICONS.bars, '堆叠柱状图'],
    ['line', ICONS.line, '平滑折线图'],
  ] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = state.chartStyle === id ? 'on' : ''
    b.title = tip
    b.append(svgIcon(iconPath, 12, 1.8))
    b.onclick = () => {
      if (state.chartStyle === id) return
      state.chartStyle = id
      savePrefs()
      render()
    }
    styleSeg.append(b)
  }
  left.append(mSeg, styleSeg)

  const right = document.createElement('div')
  right.className = 'chart-controls-right'
  const sSeg = document.createElement('div')
  sSeg.className = 'segs'
  for (const [id, label] of SPLIT_OPTIONS) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = state.split === id ? 'on' : ''
    b.textContent = label
    b.onclick = () => {
      if (state.split === id) return
      state.split = id
      savePrefs()
      render()
    }
    sSeg.append(b)
  }
  right.append(sSeg)
  controls.append(left, right)

  const chartHost = document.createElement('div')
  chartHost.className = 'chart-host'

  const rankHost = document.createElement('div')
  const speedHost = document.createElement('div')

  body.append(controls, chartHost, rankHost, speedHost)
  card.append(body)

  // Draw after mounting into DOM so clientWidth is accurate
  requestAnimationFrame(() => {
    if (!chartHost.isConnected) return
    const drawAll = () => {
      const { highlight } = renderTrendChart({
        host: chartHost,
        ledger: l,
        metric: state.metric,
        split: state.split,
        chartStyle: state.chartStyle,
        config: state.config,
        onPickDay: (day) => {
          state.day = state.day === day ? '' : day
          state.offset = 0
          void fetchLedger(false)
        },
      })

      const pickedId =
        state.split === 'agent'
          ? state.agent
          : state.split === 'provider'
            ? state.provider
            : state.split === 'model'
              ? state.model
              : state.provider && state.model
                ? `${state.provider}/${state.model}`
                : ''

      renderBreakdownRank({
        host: rankHost,
        ledger: l,
        metric: state.metric,
        split: state.split,
        pickedId,
        config: state.config,
        onHover: highlight,
        onPick: (item: ShareItem) => {
          if (state.split === 'agent') {
            state.agent = state.agent === item.id ? '' : item.id
          } else if (state.split === 'provider') {
            state.provider = state.provider === item.id ? '' : item.id
          } else if (state.split === 'model') {
            state.model = state.model === item.id ? '' : item.id
          } else {
            const slash = item.id.indexOf('/')
            const prov = slash > 0 ? item.id.slice(0, slash) : ''
            const mod = slash > 0 ? item.id.slice(slash + 1) : item.id
            const same = state.provider === prov && state.model === mod
            state.provider = same ? '' : prov
            state.model = same ? '' : mod
          }
          state.offset = 0
          void fetchLedger(false)
        },
      })
    }

    drawAll()

    if (chartResizeObs) chartResizeObs.disconnect()
    let lastW = Math.round(chartHost.clientWidth)
    chartResizeObs = new ResizeObserver(() => {
      const w = Math.round(chartHost.clientWidth)
      if (Math.abs(w - lastW) >= 8) {
        lastW = w
        drawAll()
      }
    })
    chartResizeObs.observe(chartHost)
  })

  renderSpeedRanking(speedHost, l, state.speedMode, (m) => {
    state.speedMode = m
    savePrefs()
    render()
  })

  return card
}

function render(): void {
  if (chartResizeObs) {
    chartResizeObs.disconnect()
    chartResizeObs = null
  }
  hideChartTooltip()

  // Detail drill-down view
  if (state.selectedRow) {
    renderRequestDetail(app, state.selectedRow, state.config, closeRowDetail, (msg) => showToast(msg))
    return
  }

  const frag = document.createDocumentFragment()
  frag.append(buildTopbar())

  const rangeBar = buildRangeBar()
  if (rangeBar) frag.append(rangeBar)

  frag.append(buildFilterBar(state.ledger))

  const chips = buildActiveChips()
  if (chips) frag.append(chips)

  if (state.error) {
    const errBox = document.createElement('div')
    errBox.className = 'empty-box'
    const strong = document.createElement('strong')
    strong.textContent = '加载失败'
    const msg = document.createElement('span')
    msg.textContent = state.error
    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'btn-primary'
    retry.textContent = '重试'
    retry.onclick = () => void fetchLedger(false)
    errBox.append(strong, msg, retry)
    frag.append(errBox)
    app.replaceChildren(frag)
    return
  }

  if (state.loading || !state.ledger) {
    for (let i = 0; i < 4; i++) {
      const sk = document.createElement('div')
      sk.className = 'skeleton'
      frag.append(sk)
    }
    app.replaceChildren(frag)
    return
  }

  const l = state.ledger
  frag.append(buildKpiGrid(l))

  frag.append(
    buildQuotaCard({
      snapshot: state.quota,
      accountStatus: state.accountStatus,
      loading: state.quotaLoading,
      accountBusy: state.accountBusy,
      accountNotice: state.accountNotice,
      pendingGuard: state.pendingGuard,
      confirmRemoveEmail: state.confirmRemoveEmail,
      isOpen: state.quotaOpen,
      showUsed: state.quotaShowUsed,
      show3p: state.quotaShow3p,
      onToggleOpen: () => {
        state.quotaOpen = !state.quotaOpen
        savePrefs()
        render()
      },
      onToggleMode: () => {
        state.quotaShowUsed = !state.quotaShowUsed
        savePrefs()
        render()
      },
      onToggle3p: () => {
        state.quotaShow3p = !state.quotaShow3p
        savePrefs()
        render()
      },
      onRefresh: () => {
        void fetchQuota(true)
        void fetchAccountStatus(false)
      },
      onSaveCurrent: () => void handleSaveCurrentAccount(),
      onSwitchAccount: (email, stopProcesses) => void handleSwitchAccount(email, Boolean(stopProcesses)),
      onPrepareLogin: (stopProcesses) => void handlePrepareLogin(Boolean(stopProcesses)),
      onRemoveProfile: (email) => void handleRemoveProfile(email),
      onSetConfirmRemove: (email) => {
        state.confirmRemoveEmail = email
        render()
      },
      onDismissNotice: () => {
        state.accountNotice = null
        render()
      },
      onRecheckProcesses: () => {
        void fetchAccountStatus(false).then(() => {
          if (state.accountStatus && state.accountStatus.runningProcesses.length === 0) {
            showToast('相关进程已全部关闭，可以直接切换')
          } else if (state.pendingGuard && state.accountStatus) {
            state.pendingGuard = {
              ...state.pendingGuard,
              processes: state.accountStatus.runningProcesses,
            }
            render()
          }
        })
      },
      onCancelGuard: () => {
        state.pendingGuard = null
        render()
      },
    }),
  )

  if (l.total > 0 || l.day) {
    frag.append(buildAnalyticsSection(l))
  }

  const tableHost = document.createElement('div')
  tableHost.style.display = 'flex'
  tableHost.style.flexDirection = 'column'
  tableHost.style.gap = '6px'
  frag.append(tableHost)

  // Footer provenance line
  const foot = document.createElement('div')
  foot.className = 'foot-note'
  const leftFoot = document.createElement('span')
  leftFoot.textContent = `本地会话日志独立解析 · 已索引 ${fmtExact(l.scanStats.totalRecords)} 条`
  const rightFoot = document.createElement('span')
  rightFoot.textContent = l.scanStats.lastScanAt
    ? `更新于 ${new Date(l.scanStats.lastScanAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}`
    : ''
  foot.append(leftFoot, rightFoot)
  frag.append(foot)

  app.replaceChildren(frag)

  const hasFilters = Boolean(state.day || state.agent || state.provider || state.model || state.status || state.q.trim())
  renderRequestsTable(tableHost, l, state.config, state.pending, hasFilters, state.tableOpen, {
    onOpenRow: openRowDetail,
    onPageChange: (nextOffset) => {
      state.offset = nextOffset
      void fetchLedger(false)
    },
    onToggleOpen: () => {
      state.tableOpen = !state.tableOpen
      savePrefs()
      render()
    },
  })
}

// Escape returns from detail view
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.selectedRow) {
    e.preventDefault()
    closeRowDetail()
  }
})

// Boot sequence
async function boot(): Promise<void> {
  try {
    const [cfg, saved] = await Promise.all([
      window.orca.plugin.request('config.get'),
      window.orca.storage.get(PREFS_STORAGE_KEY).catch(() => null),
    ])
    state.config = cfg
    state.period = cfg.defaultPeriod

    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      const p = saved as UiPrefs
      if (typeof p.period === 'string' && p.period) state.period = p.period
      if (p.metric) state.metric = p.metric
      if (p.split) state.split = p.split
      if (p.chartStyle === 'bars' || p.chartStyle === 'line') state.chartStyle = p.chartStyle
      if (p.speedMode === 'model' || p.speedMode === 'provider') state.speedMode = p.speedMode
      if (typeof p.quotaOpen === 'boolean') state.quotaOpen = p.quotaOpen
      if (typeof p.quotaShowUsed === 'boolean') state.quotaShowUsed = p.quotaShowUsed
      if (typeof p.quotaShow3p === 'boolean') state.quotaShow3p = p.quotaShow3p
      if (typeof p.analyticsOpen === 'boolean') state.analyticsOpen = p.analyticsOpen
      if (typeof p.tableOpen === 'boolean') state.tableOpen = p.tableOpen
      if (typeof p.autoRefresh === 'boolean') state.autoRefresh = p.autoRefresh
    }
  } catch {
    // Use defaults
  }

  // Subscribe to worker push updates & Orca settings/theme changes
  window.orca.plugin.on('ledger.updated', () => {
    if (!state.selectedRow) {
      void fetchLedger(true)
    }
  })

  window.orca.plugin.on('quota.updated', (snap) => {
    state.quota = snap
    if (!state.selectedRow) {
      render()
    }
  })

  window.orca.plugin.on('accounts.updated', (st) => {
    state.accountStatus = st
    if (!state.selectedRow) {
      render()
    }
  })

  window.orca.settings.onDidChange(async () => {
    try {
      state.config = await window.orca.plugin.request('config.get')
      resetAutoTimer()
      await fetchLedger(false)
    } catch {
      // ignore
    }
  })

  window.orca.on('theme', () => {
    if (!state.selectedRow && state.ledger) {
      render()
    }
  })

  resetAutoTimer()
  void fetchQuota(false)
  void fetchAccountStatus(false)
  await fetchLedger(false)
}

void boot()
