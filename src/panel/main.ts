import type {
  AccountCyclesResponse,
  AgyAccountStatus,
  AgyQuotaSnapshot,
  AgyWakeupState,
  ChartMetric,
  HeatmapMetric,
  HeatmapQuery,
  HeatmapRange,
  HeatmapResponse,
  LedgerQuery,
  LedgerResponse,
  PeriodPreset,
  PluginConfig,
  ShareItem,
  SplitDimension,
  StatusFilter,
  ThemeAccent,
  UsageRecord,
} from '../protocol.ts'
import '../protocol.ts'
import { allTokensOf } from '../core/metrics.ts'
import { hideChartTooltip, renderBreakdownRank, renderSpeedRanking, renderTrendChart } from './charts.ts'
import { buildCyclesCard, type CyclesRange, type CyclesViewMode } from './cycles.ts'
import { renderRequestDetail } from './detail.ts'
import { fmtCompact, fmtCost, fmtExact } from './format.ts'
import { buildHeatmapCard } from './heatmap.ts'
import { ICONS, svgIcon } from './icons.ts'
import { buildQuotaCard, type AccountNotice, type PendingProcessGuard } from './quota.ts'
import { buildBrawlStarsBanner, ensureBrawlStarsThemeAssets } from './brawl-stars.ts'
import { buildRickMortyBanner, ensureRickMortyThemeAssets } from './rick-morty.ts'
import { buildTomJerryBanner, ensureTomJerryThemeAssets } from './tom-jerry.ts'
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
  ['account', '账号'],
  ['modelAt', '模型·供应商'],
]

const PREFS_STORAGE_KEY = 'ui.prefs.v1'
const PAGE_LIMIT = 50

const THEME_PRESETS: readonly { id: ThemeAccent; name: string; c1: string; c2: string }[] = [
  { id: 'rickmorty', name: '瑞克与莫蒂', c1: '#84e84c', c2: '#4ecde6' },
  { id: 'tomjerry', name: '猫和老鼠', c1: '#f4b942', c2: '#6a96c7' },
  { id: 'brawlstars', name: '荒野乱斗', c1: '#ffce2b', c2: '#c084fc' },
  { id: 'sakura', name: '樱花粉', c1: '#f472b6', c2: '#fbcfe8' },
  { id: 'default', name: '翡翠默认', c1: '#34d399', c2: '#38bdf8' },
  { id: 'ocean', name: '晴海蓝', c1: '#38bdf8', c2: '#22d3ee' },
  { id: 'violet', name: '极光紫', c1: '#a78bfa', c2: '#e879f9' },
  { id: 'amber', name: '琥珀落日', c1: '#fbbf24', c2: '#fb923c' },
  { id: 'matcha', name: '抹茶森绿', c1: '#86efac', c2: '#2dd4bf' },
]

type SectionId = 'kpi' | 'quota' | 'cycles' | 'analytics' | 'heatmap' | 'table'

const DEFAULT_SECTION_ORDER: readonly SectionId[] = ['kpi', 'quota', 'cycles', 'analytics', 'heatmap', 'table']

const SECTION_META: Record<SectionId, { label: string; desc: string }> = {
  kpi: { label: '指标总览', desc: 'Tokens · 估算花费 · 请求数' },
  quota: { label: '反重力额度', desc: '账号切换 · 周期用量 · 同心圆 · 缓存与速度图' },
  cycles: { label: '过往周期记录', desc: '分账号历史 7 天周期用量对比与下钻' },
  analytics: { label: '趋势与排行', desc: '柱状/折线趋势图 · 维度占比 · 速度榜' },
  heatmap: { label: '活跃热力图', desc: '近3月 / 半年 / 1年日历热力图' },
  table: { label: '请求明细', desc: '单次调用列表 · 分页 · 详情下钻' },
}

function isSectionId(v: unknown): v is SectionId {
  return v === 'kpi' || v === 'quota' || v === 'cycles' || v === 'analytics' || v === 'heatmap' || v === 'table'
}

function normalizeSectionOrder(raw: unknown): SectionId[] {
  const out: SectionId[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isSectionId(item) && !out.includes(item)) out.push(item)
    }
  }
  for (const id of DEFAULT_SECTION_ORDER) {
    if (!out.includes(id)) {
      if (id === 'cycles') {
        const qIdx = out.indexOf('quota')
        if (qIdx >= 0) out.splice(qIdx + 1, 0, id)
        else out.push(id)
      } else {
        out.push(id)
      }
    }
  }
  return out
}

function normalizeHiddenSections(raw: unknown): SectionId[] {
  const out: SectionId[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isSectionId(item) && !out.includes(item)) out.push(item)
    }
  }
  return out
}

function isThemeAccent(v: unknown): v is ThemeAccent {
  return (
    v === 'default' ||
    v === 'sakura' ||
    v === 'ocean' ||
    v === 'violet' ||
    v === 'amber' ||
    v === 'matcha' ||
    v === 'rickmorty' ||
    v === 'tomjerry' ||
    v === 'brawlstars'
  )
}

interface UiPrefs {
  period?: string
  metric?: ChartMetric
  split?: SplitDimension
  chartStyle?: 'bars' | 'line'
  speedMode?: 'model' | 'provider'
  quotaOpen?: boolean
  quotaShowUsed?: boolean
  quotaShow3p?: boolean
  heatmapOpen?: boolean
  heatmapMetric?: HeatmapMetric
  heatmapRange?: HeatmapRange
  cyclesOpen?: boolean
  cyclesOnlyPast?: boolean
  cyclesMetric?: HeatmapMetric
  cyclesViewMode?: CyclesViewMode
  cyclesRange?: CyclesRange
  analyticsOpen?: boolean
  tableOpen?: boolean
  autoRefresh?: boolean
  themeAccent?: ThemeAccent
  sectionOrder?: SectionId[]
  hiddenSections?: SectionId[]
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
    autoWakeupModel: 'gemini-4-hydrogen-low',
    themeAccent: 'default' as ThemeAccent,
  } as PluginConfig,
  themeAccent: 'default' as ThemeAccent,
  themeMenuOpen: false,
  layoutMenuOpen: false,
  filterOpen: false,
  sectionOrder: [...DEFAULT_SECTION_ORDER] as SectionId[],
  hiddenSections: [] as SectionId[],
  period: 'today',
  customRangeOpen: false,
  day: '',
  agent: '',
  provider: '',
  account: '',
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
  wakeupState: null as AgyWakeupState | null,
  accountStatus: null as AgyAccountStatus | null,
  accountBusy: '',
  accountNotice: null as AccountNotice | null,
  pendingGuard: null as PendingProcessGuard | null,
  confirmRemoveEmail: '',
  heatmapOpen: true,
  heatmapMetric: 'tokens' as HeatmapMetric,
  heatmapRange: '3m' as HeatmapRange,
  heatmap: null as HeatmapResponse | null,
  cyclesOpen: true,
  cyclesOnlyPast: false,
  cyclesMetric: 'tokens' as HeatmapMetric,
  cyclesViewMode: 'absolute' as CyclesViewMode,
  cyclesRange: '8w' as CyclesRange,
  cyclesAccount: '',
  accountCycles: null as AccountCyclesResponse | null,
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
let heatSeq = 0
let lastHeatKey = ''
let searchTimer: ReturnType<typeof setTimeout> | null = null
let autoTimer: ReturnType<typeof setInterval> | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null
let chartResizeObs: ResizeObserver | null = null
let renderRafId: number | null = null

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

function applyThemeAccent(accent: ThemeAccent): void {
  if (accent === 'default') {
    delete document.documentElement.dataset.accent
  } else {
    document.documentElement.dataset.accent = accent
    if (accent === 'rickmorty') {
      ensureRickMortyThemeAssets()
    } else if (accent === 'tomjerry') {
      ensureTomJerryThemeAssets()
    } else if (accent === 'brawlstars') {
      ensureBrawlStarsThemeAssets()
    }
  }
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
    heatmapOpen: state.heatmapOpen,
    heatmapMetric: state.heatmapMetric,
    heatmapRange: state.heatmapRange,
    cyclesOpen: state.cyclesOpen,
    cyclesOnlyPast: state.cyclesOnlyPast,
    cyclesMetric: state.cyclesMetric,
    cyclesViewMode: state.cyclesViewMode,
    cyclesRange: state.cyclesRange,
    analyticsOpen: state.analyticsOpen,
    tableOpen: state.tableOpen,
    autoRefresh: state.autoRefresh,
    sectionOrder: state.sectionOrder,
    hiddenSections: state.hiddenSections,
  }
  void window.orca.storage.set(PREFS_STORAGE_KEY, prefs as unknown as Record<string, string | boolean | string[]>).catch(() => {})
}

async function fetchAccountStatus(probe = false): Promise<void> {
  try {
    state.accountStatus = await window.orca.plugin.request('accounts.agy.status', { probe })
    if (state.pendingGuard && state.accountStatus.runningProcesses.length === 0) {
      // Processes are now clear — clear the guard banner automatically
      state.pendingGuard = null
    }
    if (!state.selectedRow && state.ledger) render()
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

async function fetchWakeupStatus(): Promise<void> {
  try {
    state.wakeupState = await window.orca.plugin.request('quota.agy.wakeupStatus')
    if (!state.selectedRow && state.ledger) render()
  } catch {
    // ignore
  }
}

async function handleToggleWakeup(): Promise<void> {
  const next = !state.wakeupState?.enabled
  try {
    state.wakeupState = await window.orca.plugin.request('quota.agy.wakeupConfig', { enabled: next })
    showToast(next ? '已开启全账号 7d 单向自动叫醒（切号前 60s 提醒）' : '已关闭 7d 自动叫醒')
    if (!state.selectedRow) render()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '设置自动叫醒失败', true)
  }
}

async function handleRespondWakeup(action: 'confirm' | 'snooze' | 'skip'): Promise<void> {
  try {
    const next = await window.orca.plugin.request('quota.agy.wakeupRespond', {
      action,
      snoozeMinutes: 15,
    })
    state.wakeupState = next
    if (action === 'confirm') {
      showToast('正在执行单向切号唤醒…')
    } else if (next.lastMessage) {
      showToast(next.lastMessage)
    }
    if (!state.selectedRow) render()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败', true)
  }
}

async function handleTriggerWakeup(email?: string, stopProcesses = false): Promise<void> {
  if (state.accountBusy || state.wakeupState?.inProgress) return
  state.confirmRemoveEmail = ''
  state.accountNotice = null
  state.accountBusy = email
    ? stopProcesses
      ? `正在关闭相关进程并切换唤醒 ${email}…`
      : `正在切换至 ${email} 并唤醒 7d 周期…`
    : '正在发送极简请求唤醒当前账号 7d 周期…'
  render()
  try {
    const res = await window.orca.plugin.request('quota.agy.wakeup', {
      email,
      stopProcesses,
      force: !email,
    })
    if (res.status) state.accountStatus = res.status
    if (res.quota) state.quota = res.quota
    if (res.wakeup) state.wakeupState = res.wakeup

    if (res.needsStopProcesses && email) {
      state.pendingGuard = {
        kind: 'switchAndWake',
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
    const msg = err instanceof Error ? err.message : '唤醒失败'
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
  if (!state.selectedRow && state.ledger) render()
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
    if (!state.selectedRow && state.ledger) render()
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
  if (state.account) q.account = state.account
  if (state.model) q.model = state.model
  if (state.status) q.status = state.status
  if (state.q.trim()) q.q = state.q.trim()
  return q
}

function currentHeatmapQuery(): HeatmapQuery {
  const q: HeatmapQuery = {
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  }
  if (state.agent) q.agent = state.agent
  if (state.provider) q.provider = state.provider
  if (state.account) q.account = state.account
  if (state.model) q.model = state.model
  if (state.status) q.status = state.status
  if (state.q.trim()) q.q = state.q.trim()
  return q
}

async function fetchHeatmap(force = false): Promise<void> {
  if (state.hiddenSections.includes('heatmap')) return
  const q = currentHeatmapQuery()
  const key = JSON.stringify(q)
  if (!force && state.heatmap && key === lastHeatKey) return
  const seq = ++heatSeq
  lastHeatKey = key
  try {
    const res = await window.orca.plugin.request('ledger.heatmap', q)
    if (seq !== heatSeq) return
    const unchanged = state.heatmap && JSON.stringify(res) === JSON.stringify(state.heatmap)
    state.heatmap = res
    if (!unchanged && !state.selectedRow && state.ledger) {
      render()
    }
  } catch {
    // Non-critical: keep previous heatmap
  }
}

async function fetchAccountCycles(): Promise<void> {
  if (state.hiddenSections.includes('cycles')) return
  try {
    const res = await window.orca.plugin.request('ledger.accountCycles')
    const unchanged = state.accountCycles && JSON.stringify(res) === JSON.stringify(state.accountCycles)
    state.accountCycles = res
    if (!unchanged && !state.selectedRow && state.ledger) {
      render()
    }
  } catch {
    // Non-critical
  }
}

async function fetchLedger(quiet = false): Promise<void> {
  void fetchHeatmap(false)
  if (!state.accountCycles) void fetchAccountCycles()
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
    await Promise.all([fetchLedger(false), fetchHeatmap(true), fetchAccountCycles()])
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

function buildPeriodSegs(compact = true): HTMLElement {
  const segs = document.createElement('div')
  segs.className = `segs${compact ? ' period-segs-compact' : ''}`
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
  return segs
}

function buildTopbarActions(): HTMLElement {
  const right = document.createElement('div')
  right.className = 'topbar-right icon-group'

  // Theme palette picker button + popover
  const themeWrap = document.createElement('div')
  themeWrap.className = 'theme-anchor'
  const activePreset = THEME_PRESETS.find((t) => t.id === state.themeAccent) || THEME_PRESETS[1]
  const themeBtn = document.createElement('button')
  themeBtn.type = 'button'
  themeBtn.className = `icon-btn ghost theme-btn${state.themeMenuOpen ? ' active' : ''}`
  themeBtn.title = `主题配色：${activePreset.name}（点击切换）`
  themeBtn.setAttribute('aria-label', '切换主题配色')
  themeBtn.setAttribute('aria-expanded', String(state.themeMenuOpen))
  const dot = document.createElement('span')
  dot.className = 'theme-swatch-dot'
  themeBtn.append(dot)
  themeBtn.onclick = (e) => {
    e.stopPropagation()
    state.filterOpen = false
    state.layoutMenuOpen = false
    state.themeMenuOpen = !state.themeMenuOpen
    render()
  }
  themeWrap.append(themeBtn)

  if (state.themeMenuOpen) {
    const pop = document.createElement('div')
    pop.className = 'theme-pop'
    pop.setAttribute('role', 'menu')
    pop.onclick = (e) => e.stopPropagation()
    const title = document.createElement('div')
    title.className = 'theme-pop-title'
    title.textContent = '主题配色'
    pop.append(title)
    for (const t of THEME_PRESETS) {
      const opt = document.createElement('button')
      opt.type = 'button'
      opt.className = `theme-opt${state.themeAccent === t.id ? ' on' : ''}`
      opt.style.setProperty('--opt-c1', t.c1)
      opt.style.setProperty('--opt-c2', t.c2)
      const sw = document.createElement('span')
      sw.className = 'theme-opt-dot'
      const nm = document.createElement('span')
      nm.textContent = t.name
      opt.append(sw, nm)
      if (state.themeAccent === t.id) {
        const ck = document.createElement('span')
        ck.className = 'theme-opt-check'
        ck.textContent = '✓'
        opt.append(ck)
      }
      opt.onclick = () => {
        state.themeAccent = t.id
        state.config = { ...state.config, themeAccent: t.id }
        state.themeMenuOpen = false
        applyThemeAccent(t.id)
        void window.orca.plugin.request('config.setTheme', { themeAccent: t.id }).catch(() => {})
        render()
        showToast(`已切换主题：${t.name}`)
      }
      pop.append(opt)
    }
    themeWrap.append(pop)
  }

  // Section layout (order & visibility) picker button + popover
  const layoutWrap = document.createElement('div')
  layoutWrap.className = 'theme-anchor'
  const isCustomLayout =
    state.hiddenSections.length > 0 ||
    state.sectionOrder.some((id, i) => id !== DEFAULT_SECTION_ORDER[i])
  const layoutBtn = document.createElement('button')
  layoutBtn.type = 'button'
  layoutBtn.className = `icon-btn ghost layout-btn${state.layoutMenuOpen ? ' active' : ''}${isCustomLayout ? ' has-custom' : ''}`
  layoutBtn.title = `自定义板块顺序与显示${state.hiddenSections.length > 0 ? `（已隐藏 ${state.hiddenSections.length} 项）` : ''}`
  layoutBtn.setAttribute('aria-label', '调整板块布局')
  layoutBtn.setAttribute('aria-expanded', String(state.layoutMenuOpen))
  layoutBtn.append(svgIcon(ICONS.layout, 14, 1.8))
  layoutBtn.onclick = (e) => {
    e.stopPropagation()
    state.filterOpen = false
    state.themeMenuOpen = false
    state.layoutMenuOpen = !state.layoutMenuOpen
    render()
  }
  layoutWrap.append(layoutBtn)

  if (state.layoutMenuOpen) {
    const pop = document.createElement('div')
    pop.className = 'layout-pop'
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', '板块顺序与显示')
    pop.onclick = (e) => e.stopPropagation()

    const headRow = document.createElement('div')
    headRow.className = 'layout-pop-head'
    const title = document.createElement('span')
    title.className = 'theme-pop-title'
    title.textContent = '板块布局'
    headRow.append(title)
    if (isCustomLayout) {
      const resetBtn = document.createElement('button')
      resetBtn.type = 'button'
      resetBtn.className = 'layout-reset-btn'
      resetBtn.textContent = '恢复默认'
      resetBtn.onclick = () => {
        const wasHeatHidden = state.hiddenSections.includes('heatmap')
        const wasCyclesHidden = state.hiddenSections.includes('cycles')
        state.sectionOrder = [...DEFAULT_SECTION_ORDER]
        state.hiddenSections = []
        savePrefs()
        if (wasHeatHidden) void fetchHeatmap(false)
        if (wasCyclesHidden) void fetchAccountCycles()
        render()
        showToast('已恢复默认板块布局')
      }
      headRow.append(resetBtn)
    }
    pop.append(headRow)

    const list = document.createElement('div')
    list.className = 'layout-list'
    let dragId: SectionId | null = null

    const moveSection = (fromIdx: number, toIdx: number) => {
      if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || toIdx >= state.sectionOrder.length) return
      const next = [...state.sectionOrder]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      state.sectionOrder = next
      savePrefs()
      render()
    }

    state.sectionOrder.forEach((id, idx) => {
      const meta = SECTION_META[id]
      const hidden = state.hiddenSections.includes(id)
      const row = document.createElement('div')
      row.className = `layout-row${hidden ? ' is-hidden' : ''}`
      row.draggable = true
      row.title = meta.desc

      row.addEventListener('dragstart', (e) => {
        dragId = id
        row.classList.add('dragging')
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', id)
        }
      })
      row.addEventListener('dragend', () => {
        dragId = null
        row.classList.remove('dragging')
        list.querySelectorAll('.drag-over').forEach((n) => n.classList.remove('drag-over'))
      })
      row.addEventListener('dragover', (e) => {
        e.preventDefault()
        if (!dragId || dragId === id) return
        row.classList.add('drag-over')
      })
      row.addEventListener('dragleave', () => {
        row.classList.remove('drag-over')
      })
      row.addEventListener('drop', (e) => {
        e.preventDefault()
        row.classList.remove('drag-over')
        const src = dragId || (e.dataTransfer?.getData('text/plain') as SectionId | '')
        if (!src || !isSectionId(src) || src === id) return
        const fromIdx = state.sectionOrder.indexOf(src)
        const toIdx = state.sectionOrder.indexOf(id)
        moveSection(fromIdx, toIdx)
      })

      const grip = document.createElement('span')
      grip.className = 'layout-grip'
      grip.title = '拖拽排序'
      grip.append(svgIcon(ICONS.grip, 12, 2.2))

      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = `layout-switch${hidden ? '' : ' on'}`
      toggleBtn.setAttribute('role', 'switch')
      toggleBtn.setAttribute('aria-checked', String(!hidden))
      toggleBtn.setAttribute('aria-label', `${hidden ? '显示' : '隐藏'}${meta.label}`)
      toggleBtn.onclick = () => {
        if (hidden) {
          state.hiddenSections = state.hiddenSections.filter((s) => s !== id)
          if (id === 'heatmap' && !state.heatmap) {
            void fetchHeatmap(false)
          } else if (id === 'cycles' && !state.accountCycles) {
            void fetchAccountCycles()
          }
        } else {
          state.hiddenSections = [...state.hiddenSections, id]
        }
        savePrefs()
        render()
      }

      const name = document.createElement('span')
      name.className = 'layout-name'
      name.textContent = meta.label
      name.onclick = () => toggleBtn.click()

      const arrows = document.createElement('div')
      arrows.className = 'layout-arrows'

      const upBtn = document.createElement('button')
      upBtn.type = 'button'
      upBtn.className = 'layout-mv-btn'
      upBtn.title = '上移'
      upBtn.disabled = idx === 0
      upBtn.append(svgIcon(ICONS.chevUp, 11, 2))
      upBtn.onclick = () => moveSection(idx, idx - 1)

      const downBtn = document.createElement('button')
      downBtn.type = 'button'
      downBtn.className = 'layout-mv-btn'
      downBtn.title = '下移'
      downBtn.disabled = idx === state.sectionOrder.length - 1
      downBtn.append(svgIcon(ICONS.chevDown, 11, 2))
      downBtn.onclick = () => moveSection(idx, idx + 1)

      arrows.append(upBtn, downBtn)
      row.append(grip, toggleBtn, name, arrows)
      list.append(row)
    })

    const hint = document.createElement('div')
    hint.className = 'layout-pop-hint'
    hint.textContent = '拖拽或点击箭头调整顺序，开关控制显隐'

    pop.append(list, hint)
    layoutWrap.append(pop)
  }

  // Auto-refresh toggle
  const autoBtn = document.createElement('button')
  autoBtn.type = 'button'
  autoBtn.className = `icon-btn ghost${state.autoRefresh && state.config.refreshIntervalSec > 0 ? ' active' : ''}`
  const sec = state.config.refreshIntervalSec
  const intervalLabel = sec >= 60 && sec % 60 === 0 ? `${sec / 60} 分钟` : `${sec}s`
  autoBtn.title =
    sec > 0
      ? `自动刷新：${state.autoRefresh ? `开启 (${intervalLabel})` : '已暂停'}`
      : '自动刷新已在设置中关闭 (0s)'
  autoBtn.append(svgIcon(ICONS.pulse, 14, 1.8))
  autoBtn.onclick = () => {
    state.autoRefresh = !state.autoRefresh
    savePrefs()
    resetAutoTimer()
    render()
  }

  // Manual refresh
  const refBtn = document.createElement('button')
  refBtn.type = 'button'
  refBtn.className = `icon-btn ghost${state.refreshing ? ' spin' : ''}`
  refBtn.title = '立即重新扫描本地日志'
  refBtn.setAttribute('aria-label', '刷新')
  refBtn.append(svgIcon(ICONS.refresh, 14, 1.8))
  refBtn.onclick = () => void manualRefresh()

  // Export CSV
  const expBtn = document.createElement('button')
  expBtn.type = 'button'
  expBtn.className = 'icon-btn ghost'
  expBtn.title = '导出当前筛选结果为 CSV'
  expBtn.disabled = !state.ledger?.total
  expBtn.append(svgIcon(ICONS.download, 14, 1.8))
  expBtn.onclick = () => void exportCsv()

  right.append(layoutWrap, themeWrap, autoBtn, refBtn, expBtn)
  return right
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
  wrap.className = `filters-shell${state.filterOpen ? ' open' : ''}`

  const activeFilterCount =
    (state.agent ? 1 : 0) +
    (state.provider ? 1 : 0) +
    (state.account ? 1 : 0) +
    (state.model ? 1 : 0) +
    (state.status ? 1 : 0)

  // Always-visible compact primary row: Search + Filter toggle button (shown on narrow widths)
  const mainRow = document.createElement('div')
  mainRow.className = 'filter-main-row'

  const sw = document.createElement('div')
  sw.className = 'search-wrap'
  sw.append(svgIcon(ICONS.search, 13, 1.8))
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

  const filterBtn = document.createElement('button')
  filterBtn.type = 'button'
  filterBtn.className = `filter-toggle-btn${state.filterOpen ? ' open' : ''}${activeFilterCount > 0 ? ' has-active' : ''}`
  filterBtn.setAttribute('aria-expanded', String(state.filterOpen))
  filterBtn.title = '筛选 Agent、供应商、模型与请求状态'
  filterBtn.append(svgIcon(ICONS.filter, 13, 1.8))
  const filterLbl = document.createElement('span')
  filterLbl.textContent = '筛选'
  filterBtn.append(filterLbl)
  if (activeFilterCount > 0) {
    const badge = document.createElement('span')
    badge.className = 'filter-count-badge num'
    badge.textContent = String(activeFilterCount)
    filterBtn.append(badge)
  }
  filterBtn.onclick = (e) => {
    e.stopPropagation()
    state.themeMenuOpen = false
    state.layoutMenuOpen = false
    state.filterOpen = !state.filterOpen
    render()
  }

  mainRow.append(sw, filterBtn, buildTopbarActions())
  wrap.append(mainRow)

  // Secondary filters: inline 3-col grid on wide widths, sleek drawer card on narrow widths
  const controls = document.createElement('div')
  controls.className = 'filter-controls'
  controls.onclick = (e) => e.stopPropagation()

  const drawerHead = document.createElement('div')
  drawerHead.className = 'filter-drawer-head'
  const drawerTitle = document.createElement('span')
  drawerTitle.textContent = '条件筛选'
  drawerHead.append(drawerTitle)
  if (activeFilterCount > 0) {
    const resetBtn = document.createElement('button')
    resetBtn.type = 'button'
    resetBtn.className = 'filter-reset-btn'
    resetBtn.textContent = '重置条件'
    resetBtn.onclick = () => {
      state.agent = ''
      state.provider = ''
      state.account = ''
      state.model = ''
      state.status = ''
      state.offset = 0
      void fetchLedger(false)
    }
    drawerHead.append(resetBtn)
  }
  controls.append(drawerHead)

  const makeSelect = (
    ariaLabel: string,
    allLabel: string,
    value: string,
    options: { id: string; name: string; count?: number }[],
    onChange: (val: string) => void,
  ) => {
    const box = document.createElement('div')
    box.className = `sel-wrap${value ? ' selected' : ''}`
    const sel = document.createElement('select')
    sel.className = 'ctrl sel-ctrl'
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
    const chev = svgIcon(ICONS.chevDown, 12, 1.8)
    chev.classList.add('sel-chev')
    box.append(sel, chev)
    return box
  }

  const showProvider = (l?.providers.length || 0) > 1 || Boolean(state.provider)
  const showAccount = (l?.accounts?.length || 0) > 0 || Boolean(state.account)
  const colCount = 2 + (showProvider ? 1 : 0) + (showAccount ? 1 : 0)
  const selectsGrid = document.createElement('div')
  selectsGrid.className = `filter-selects cols-${Math.min(4, colCount)}`

  selectsGrid.append(
    makeSelect('Agent', '全部 Agent', state.agent, l?.agents || [], (v) => {
      state.agent = v
      state.offset = 0
      void fetchLedger(false)
    }),
  )

  if (showProvider) {
    selectsGrid.append(
      makeSelect('供应商', '全部供应商', state.provider, l?.providers || [], (v) => {
        state.provider = v
        state.offset = 0
        void fetchLedger(false)
      }),
    )
  }

  if (showAccount) {
    selectsGrid.append(
      makeSelect('账号', '全部账号', state.account, l?.accounts || [], (v) => {
        state.account = v
        state.offset = 0
        void fetchLedger(false)
      }),
    )
  }

  selectsGrid.append(
    makeSelect('模型', '全部模型', state.model, l?.models || [], (v) => {
      state.model = v
      state.offset = 0
      void fetchLedger(false)
    }),
  )

  // Status segmented pill (All / Failed)
  const stSeg = document.createElement('div')
  stSeg.className = 'segs filter-status-seg'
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

  controls.append(selectsGrid, stSeg)
  wrap.append(controls)

  return wrap
}

function buildActiveChips(): HTMLElement | null {
  const chips: { label: string; clear: () => void }[] = []
  if (state.day) chips.push({ label: `日期: ${state.day}`, clear: () => (state.day = '') })
  if (state.agent) chips.push({ label: `Agent: ${state.agent}`, clear: () => (state.agent = '') })
  if (state.provider) chips.push({ label: `供应商: ${state.provider}`, clear: () => (state.provider = '') })
  if (state.account) {
    chips.push({
      label: `账号: ${state.account === '__unknown__' ? '未识别账号' : state.account}`,
      clear: () => (state.account = ''),
    })
  }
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
      state.account = ''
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
    ico.append(svgIcon(iconPath, 13, 1.85))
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
  const subTok = document.createElement('div')
  subTok.className = 'kpi-sub kpi-sub-wrap num'
  const tokParts = [`${fmtCompact(t.input)} in`, `${fmtCompact(t.output)} out`]
  if (cachedTok) tokParts.push(`${fmtCompact(cachedTok)} cache`)
  tokParts.forEach((part, idx) => {
    if (idx > 0) {
      const sep = document.createElement('span')
      sep.className = 'kpi-sep'
      sep.textContent = '·'
      subTok.append(sep)
    }
    const seg = document.createElement('span')
    seg.className = 'kpi-tok-seg'
    seg.textContent = part
    subTok.append(seg)
  })
  cTok.append(subTok)

  // 2. Cost (main figure unified in deep primary color)
  const hasCost = t.cost > 0 || (t.calls > 0 && t.unpriced < t.calls)
  const cCost = makeCard(
    'kpi-hero kpi-cost',
    ICONS.coin,
    '估算花费',
    hasCost ? fmtCost(t.cost, state.config, true) : '—',
    '',
    '',
    t.unpriced > 0 ? `${t.unpriced} 条请求未命中内置模型定价表，未计入总花费` : '基于有效模型单价估算',
  )
  const subCost = document.createElement('div')
  subCost.className = 'kpi-sub kpi-sub-wrap num'
  const pricedCalls = Math.max(0, t.calls - t.unpriced)
  const avgCallCost = hasCost && pricedCalls > 0 ? fmtCost(t.cost / pricedCalls, state.config, true) : ''
  subCost.textContent =
    t.unpriced > 0
      ? `${avgCallCost ? `均 ${avgCallCost}/次 · ` : ''}${fmtExact(t.unpriced)} 未计价`
      : avgCallCost
        ? `均 ${avgCallCost}/次 · 按单价估算`
        : '按有效单价估算'
  cCost.append(subCost)

  // 3. Requests (full-width horizontal on narrow < 520px, 3rd equal column on wide >= 520px)
  const cReq = document.createElement('div')
  cReq.className = 'kpi-card kpi-hero kpi-req'
  cReq.title = `${fmtExact(t.calls)} 次请求`

  const reqMeta = document.createElement('div')
  reqMeta.className = 'kpi-req-meta'
  const reqHead = document.createElement('div')
  reqHead.className = 'kpi-head'
  const reqIco = document.createElement('span')
  reqIco.className = 'kpi-ico'
  reqIco.append(svgIcon(ICONS.pulse, 13, 1.85))
  const reqK = document.createElement('span')
  reqK.className = 'kpi-k'
  reqK.textContent = '请求数'
  reqHead.append(reqIco, reqK)

  const subReq = document.createElement('div')
  subReq.className = 'kpi-sub num'
  if (t.errors > 0) {
    const jump = document.createElement('button')
    jump.type = 'button'
    jump.className = `kpi-fail-pill${state.status === 'failed' ? ' on' : ''}`
    jump.title = state.status === 'failed' ? '点击取消仅看失败请求' : '点击筛选失败请求'
    jump.textContent = `${fmtCompact(t.errors)} 失败`
    jump.onclick = () => {
      state.status = state.status === 'failed' ? '' : 'failed'
      state.offset = 0
      void fetchLedger(false)
    }
    const settled = Math.max(1, t.calls - t.canceled)
    const okPct = ((1 - t.errors / settled) * 100).toFixed(1)
    const okSpan = document.createElement('span')
    okSpan.textContent = `${okPct}% 成功`
    subReq.append(jump, okSpan)
  } else {
    subReq.textContent = t.calls > 0 ? '100% 成功' : '暂无请求'
  }
  reqMeta.append(reqHead, subReq)

  const reqValRow = document.createElement('div')
  reqValRow.className = 'kpi-v-row kpi-req-val'
  const reqV = document.createElement('span')
  reqV.className = 'kpi-v num'
  reqV.textContent = fmtCompact(t.calls)
  reqValRow.append(reqV)

  cReq.append(reqMeta, reqValRow)
  grid.append(cReq)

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
  head.append(toggle, buildPeriodSegs(true))

  if (!state.analyticsOpen) {
    card.append(head)
    const rb = buildRangeBar()
    if (rb) {
      const rbWrap = document.createElement('div')
      rbWrap.className = 'section-range-wrap'
      rbWrap.append(rb)
      card.append(rbWrap)
    }
    return card
  }

  card.append(head)

  const body = document.createElement('div')
  body.className = 'section-body'

  const rb = buildRangeBar()
  if (rb) body.append(rb)

  if (!l.total && !l.day) {
    const empty = document.createElement('div')
    empty.className = 'empty-box analytics-empty'
    const strong = document.createElement('strong')
    strong.textContent = '当前时段暂无请求记录'
    const sub = document.createElement('span')
    sub.textContent = '可点击上方「7 天 / 30 天 / 全部」切换统计范围。'
    empty.append(strong, sub)
    body.append(empty)
    card.append(body)
    return card
  }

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
            : state.split === 'account'
              ? state.account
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
          } else if (state.split === 'account') {
            state.account = state.account === item.id ? '' : item.id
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
  if (renderRafId !== null) return
  renderRafId = requestAnimationFrame(() => {
    renderRafId = null
    renderNow()
  })
}

function renderNow(): void {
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
  frag.append(buildFilterBar(state.ledger))

  if (state.themeAccent === 'rickmorty') {
    frag.append(buildRickMortyBanner())
  } else if (state.themeAccent === 'tomjerry') {
    frag.append(buildTomJerryBanner())
  } else if (state.themeAccent === 'brawlstars') {
    frag.append(buildBrawlStarsBanner())
  }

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
  const hiddenSet = new Set<SectionId>(state.hiddenSections)
  const hasLowerPeriodHost = !hiddenSet.has('analytics') || !hiddenSet.has('table')
  let tableHost: HTMLDivElement | null = null
  let visibleSections = 0

  for (const sectionId of state.sectionOrder) {
    if (hiddenSet.has(sectionId)) continue
    visibleSections++

    if (sectionId === 'kpi') {
      if (!hasLowerPeriodHost) {
        const pBar = document.createElement('div')
        pBar.className = 'kpi-period-bar'
        pBar.append(buildPeriodSegs(false))
        frag.append(pBar)
        const rb = buildRangeBar()
        if (rb) frag.append(rb)
      }
      frag.append(buildKpiGrid(l))
    } else if (sectionId === 'quota') {
      frag.append(
        buildQuotaCard({
          snapshot: state.quota,
          accountStatus: state.accountStatus,
          wakeupState: state.wakeupState,
          totals: l.totals,
          series: l.series,
          config: state.config,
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
          onToggleWakeup: () => void handleToggleWakeup(),
          onTriggerWakeup: (email, stopProcesses) => void handleTriggerWakeup(email, Boolean(stopProcesses)),
          onRespondWakeup: (action) => void handleRespondWakeup(action),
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
            void fetchAccountStatus(true).then(() => {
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
    } else if (sectionId === 'cycles') {
      frag.append(
        buildCyclesCard({
          data: state.accountCycles,
          isOpen: state.cyclesOpen,
          onlyPast: state.cyclesOnlyPast,
          metric: state.cyclesMetric,
          viewMode: state.cyclesViewMode,
          range: state.cyclesRange,
          focusedAccount: state.cyclesAccount,
          config: state.config,
          onToggleOpen: () => {
            state.cyclesOpen = !state.cyclesOpen
            savePrefs()
            render()
          },
          onChangeOnlyPast: (onlyPast) => {
            state.cyclesOnlyPast = onlyPast
            savePrefs()
            render()
          },
          onChangeMetric: (m) => {
            state.cyclesMetric = m
            savePrefs()
            render()
          },
          onChangeViewMode: (mode) => {
            state.cyclesViewMode = mode
            savePrefs()
            render()
          },
          onChangeRange: (r) => {
            state.cyclesRange = r
            savePrefs()
            render()
          },
          onFocusAccount: (email) => {
            state.cyclesAccount = email
            render()
          },
          onPickCycle: (entry) => {
            const toLocalIso = (ms: number) => {
              const d = new Date(ms)
              return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
            }
            const fromIso = toLocalIso(entry.startAt)
            const toIso = toLocalIso(Math.max(entry.startAt, entry.endAt - 1000))
            state.period = `${fromIso}..${toIso}`
            state.account = entry.email
            state.day = ''
            state.offset = 0
            state.customRangeOpen = false
            savePrefs()
            void fetchLedger(false)
            showToast(`已筛选 ${entry.email.split('@')[0]}（${fromIso} ~ ${toIso}）`)
          },
        }),
      )
    } else if (sectionId === 'analytics') {
      frag.append(buildAnalyticsSection(l))
    } else if (sectionId === 'heatmap') {
      const heatCard = buildHeatmapCard({
        heatmap: state.heatmap,
        metric: state.heatmapMetric,
        range: state.heatmapRange,
        isOpen: state.heatmapOpen,
        selectedDay: state.day,
        config: state.config,
        onToggleOpen: () => {
          state.heatmapOpen = !state.heatmapOpen
          savePrefs()
          render()
        },
        onChangeMetric: (m) => {
          state.heatmapMetric = m
          savePrefs()
          render()
        },
        onChangeRange: (r) => {
          state.heatmapRange = r
          savePrefs()
          render()
        },
        onPickDay: (day) => {
          if (state.day === day) {
            state.day = ''
          } else {
            state.day = day
            // Ensure clicked historical day falls inside active period
            if (state.period !== 'all') {
              state.period = 'all'
              savePrefs()
            }
          }
          state.offset = 0
          void fetchLedger(false)
        },
      })
      if (heatCard) frag.append(heatCard)
    } else if (sectionId === 'table') {
      tableHost = document.createElement('div')
      tableHost.style.display = 'flex'
      tableHost.style.flexDirection = 'column'
      tableHost.style.gap = '6px'
      frag.append(tableHost)
    }
  }

  if (visibleSections === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty-box'
    const strong = document.createElement('strong')
    strong.textContent = '已隐藏所有板块'
    const sub = document.createElement('span')
    sub.textContent = '点击右上角布局图标可重新开启，或一键恢复默认。'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'btn-primary'
    btn.textContent = '恢复默认板块'
    btn.onclick = () => {
      state.sectionOrder = [...DEFAULT_SECTION_ORDER]
      state.hiddenSections = []
      savePrefs()
      void fetchHeatmap(false)
      render()
    }
    empty.append(strong, sub, btn)
    frag.append(empty)
  }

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

  if (tableHost) {
    const hasFilters = Boolean(
      state.day || state.agent || state.provider || state.account || state.model || state.status || state.q.trim(),
    )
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
      periodControl: buildPeriodSegs(true),
      rangeBar: hiddenSet.has('analytics') ? buildRangeBar() : null,
    })
  }
}

// Escape closes popovers or returns from detail view
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (state.themeMenuOpen || state.layoutMenuOpen || state.filterOpen) {
      state.themeMenuOpen = false
      state.layoutMenuOpen = false
      state.filterOpen = false
      render()
    } else if (state.selectedRow) {
      e.preventDefault()
      closeRowDetail()
    }
  }
})

document.addEventListener('click', () => {
  if (state.themeMenuOpen || state.layoutMenuOpen || state.filterOpen) {
    state.themeMenuOpen = false
    state.layoutMenuOpen = false
    state.filterOpen = false
    render()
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
    state.themeAccent = cfg.themeAccent || 'default'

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
      if (typeof p.heatmapOpen === 'boolean') state.heatmapOpen = p.heatmapOpen
      if (p.heatmapMetric === 'tokens' || p.heatmapMetric === 'calls' || p.heatmapMetric === 'cost') {
        state.heatmapMetric = p.heatmapMetric
      }
      if (p.heatmapRange === '3m' || p.heatmapRange === '6m' || p.heatmapRange === '1y') {
        state.heatmapRange = p.heatmapRange
      }
      if (typeof p.cyclesOpen === 'boolean') state.cyclesOpen = p.cyclesOpen
      if (typeof p.cyclesOnlyPast === 'boolean') state.cyclesOnlyPast = p.cyclesOnlyPast
      if (p.cyclesMetric === 'tokens' || p.cyclesMetric === 'calls' || p.cyclesMetric === 'cost') {
        state.cyclesMetric = p.cyclesMetric
      }
      if (p.cyclesViewMode === 'absolute' || p.cyclesViewMode === 'pct') {
        state.cyclesViewMode = p.cyclesViewMode
      }
      if (p.cyclesRange === '8w' || p.cyclesRange === '24w' || p.cyclesRange === 'all') {
        state.cyclesRange = p.cyclesRange
      }
      if (typeof p.analyticsOpen === 'boolean') state.analyticsOpen = p.analyticsOpen
      if (typeof p.tableOpen === 'boolean') state.tableOpen = p.tableOpen
      if (typeof p.autoRefresh === 'boolean') state.autoRefresh = p.autoRefresh
      if (Array.isArray(p.sectionOrder)) state.sectionOrder = normalizeSectionOrder(p.sectionOrder)
      if (Array.isArray(p.hiddenSections)) state.hiddenSections = normalizeHiddenSections(p.hiddenSections)
    }
    applyThemeAccent(state.themeAccent)
  } catch {
    // Use defaults
  }

  // Subscribe to worker push updates & Orca settings/theme changes
  window.orca.plugin.on('ledger.updated', () => {
    if (!state.selectedRow) {
      void fetchLedger(true)
      void fetchHeatmap(true)
      void fetchAccountCycles()
    }
  })

  window.orca.plugin.on('quota.updated', (snap) => {
    state.quota = snap
    void fetchAccountCycles()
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

  let lastNotifiedConfirmAt = 0
  window.orca.plugin.on('wakeup.updated', (wk) => {
    state.wakeupState = wk
    const pc = wk.pendingConfirmation
    if (pc && pc.createdAt !== lastNotifiedConfirmAt) {
      lastNotifiedConfirmAt = pc.createdAt
      const shortName = pc.email.split('@')[0]
      showToast(`将在 60s 后单向切至 ${shortName} 唤醒 7d，若正在使用可推迟或跳过`, true)
    }
    if (!state.selectedRow) {
      render()
    }
  })

  window.orca.plugin.on('config.updated', (cfg) => {
    state.config = cfg
    if (isThemeAccent(cfg.themeAccent) && state.themeAccent !== cfg.themeAccent) {
      state.themeAccent = cfg.themeAccent
      applyThemeAccent(state.themeAccent)
    }
    resetAutoTimer()
    if (!state.selectedRow) {
      render()
    }
  })

  window.orca.settings.onDidChange(async () => {
    try {
      state.config = await window.orca.plugin.request('config.get')
      if (isThemeAccent(state.config.themeAccent) && state.themeAccent !== state.config.themeAccent) {
        state.themeAccent = state.config.themeAccent
        applyThemeAccent(state.themeAccent)
      }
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
  void fetchWakeupStatus()
  void fetchAccountStatus(false)
  await fetchLedger(false)
}

void boot()
