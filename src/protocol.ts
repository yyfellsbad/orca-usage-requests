export type PeriodPreset = 'today' | '7d' | '30d' | 'all'
export type Currency = 'USD' | 'CNY'
export type ThemeAccent = 'default' | 'sakura' | 'ocean' | 'violet' | 'amber' | 'matcha' | 'rickmorty' | 'tomjerry' | 'brawlstars'
export type StatusFilter = '' | 'failed' | 'retried'
export type SplitDimension = 'model' | 'agent' | 'provider' | 'account' | 'modelAt'
export type ChartMetric = 'tokens' | 'cost' | 'calls' | 'speed' | 'ttft'

export interface PluginConfig {
  defaultPeriod: PeriodPreset
  refreshIntervalSec: number
  currency: Currency
  cnyRate: number
  inUncached: boolean
  scanWsl: boolean
  extraLogDirs: string
  agyPath: string
  autoWakeupModel: string
  themeAccent: ThemeAccent
}

export interface AgyQuotaBucket {
  id: string
  group: string
  name: string
  window: string
  /** 0..100 integer percentage remaining */
  remainingPercent: number
  /** 0..100 integer percentage used */
  usedPercent: number
  /** Epoch ms when window resets, or null when unmetered / not started (epoch 0) */
  resetsAt: number | null
  description?: string
}

export interface AgyQuotaGroup {
  name: string
  description?: string
  buckets: AgyQuotaBucket[]
}

export interface AgyQuotaReading {
  description?: string
  groups: AgyQuotaGroup[]
}

export interface AgyQuotaSnapshot {
  reading: AgyQuotaReading | null
  updatedAt: number
  error: string | null
  loading?: boolean
}

export interface AgyProcessInfo {
  pid: number
  name: string
  role: string
  startedAt?: string
}

export interface AgyProfileQuotaBucket {
  id: string
  group: string
  window: string
  remainingPercent: number
  usedPercent: number
  resetsAt: number | null
}

export interface AgyProfileQuotaCache {
  buckets: AgyProfileQuotaBucket[]
  updatedAt: number
}

export interface AgyProfileWeeklyUsage {
  /** Rolling 7-day totals (last 7 * 24h) */
  tokens7d: number
  input7d: number
  output7d: number
  cache7d: number
  cacheRead7d?: number
  cachePrompt7d?: number
  cacheHitRate7d?: number | null
  calls7d: number
  cost7d: number
  /** Current 7-day quota cycle totals (from resetsAt - 7d .. now), when resetsAt is known & in the future */
  cycleTokens?: number
  cycleInput?: number
  cycleOutput?: number
  cycleCache?: number
  cycleCacheRead?: number
  cycleCachePrompt?: number
  cycleCacheHitRate?: number | null
  cycleCalls?: number
  cycleCost?: number
  cycleStartAt?: number
}

export interface AgySavedProfile {
  email: string
  alias?: string
  scopeHash?: string
  savedAt?: string
  hasVaultCred: boolean
  orcaManaged?: boolean
  lastQuota?: AgyProfileQuotaCache
  weeklyUsage?: AgyProfileWeeklyUsage
}

export interface AgyAccountStatus {
  supported: boolean
  activeCredPresent: boolean
  tokenEmail: string | null
  uiLabelEmail: string | null
  mismatch: boolean
  scopeHash: string | null
  orcaManaged?: boolean
  orcaSelectedEmail?: string | null
  profiles: AgySavedProfile[]
  runningProcesses: AgyProcessInfo[]
  activeTurnWarning: boolean
  checkedAt: number
  error?: string
}

export interface AgySwitchResult {
  ok: boolean
  switchedTo?: string
  backedUp?: string
  needsStopProcesses?: boolean
  runningProcesses?: AgyProcessInfo[]
  quota?: AgyQuotaSnapshot
  status?: AgyAccountStatus
  message: string
}

export interface AgySaveProfileResult {
  ok: boolean
  email?: string
  status?: AgyAccountStatus
  message: string
}

export interface AgyPrepareLoginResult {
  ok: boolean
  needsStopProcesses?: boolean
  runningProcesses?: AgyProcessInfo[]
  status?: AgyAccountStatus
  message: string
}

export interface AgyWakeupPendingConfirm {
  email: string
  fromEmail: string | null
  reason: 'unstarted' | 'expired' | 'external_reset_check'
  createdAt: number
  executeAt: number
  dryRun?: boolean
}

export interface AgyWakeupState {
  enabled: boolean
  model: string
  inProgress: boolean
  nextScheduledAt: number | null
  nextScheduledEmail?: string | null
  nextScheduledCrossAccount?: boolean
  pendingConfirmation?: AgyWakeupPendingConfirm | null
  lastAt: number | null
  lastEmail: string | null
  lastOk: boolean | null
  lastTrigger: 'auto' | 'manual' | null
  lastMessage: string | null
}

export interface AgyWakeupResult {
  ok: boolean
  woke?: boolean
  skipped?: boolean
  email?: string
  needsStopProcesses?: boolean
  runningProcesses?: AgyProcessInfo[]
  quota?: AgyQuotaSnapshot
  status?: AgyAccountStatus
  wakeup?: AgyWakeupState
  message: string
}

export interface UsageRecord {
  /** Stable unique ID for deduplication and React/DOM keying. */
  id: string
  /** ISO-8601 timestamp (UTC) of the call. */
  t: string
  /** Epoch milliseconds (derived from t for fast filtering). */
  ts: number
  /** Agent identifier (claude, codex, agy, pi, omp, dsh, opencode). */
  agent: string
  agentName: string
  /** Logical provider/source recorded by the session file, or "local". */
  provider: string
  providerName: string
  /** Optional authenticated account email (e.g. Antigravity Google email). */
  account?: string
  /** Requested model (if distinct from served). */
  req: string
  /** Sent/recorded model ID. */
  model: string
  /** Served/answered model ID (may differ when swapped or routed). */
  served: string
  swapped?: boolean
  /** Reasoning effort / thinking level if recorded. */
  effort?: string
  /** Service tier (standard, priority, flex, etc.). */
  tier?: string
  /** Token counts: `in` is uncached prompt input. */
  in: number
  out: number
  cache_read: number
  cache_write: number
  cache_write_5m?: number
  cache_write_1h?: number
  cache_unknown?: boolean
  reasoning: number
  /** Cost in USD. */
  cost: number
  priced: boolean
  pricing_model?: string
  /** Timing in milliseconds. */
  ms: number
  approx_ms?: boolean
  ttft_ms: number
  first_text_ms?: number
  first_reasoning_ms?: number
  /** Status & error metadata. */
  status: number
  failed: boolean
  canceled?: boolean
  err?: string
  err_type?: string
  stop?: string
  /** Session & source provenance. */
  session: string
  rid?: string
  cwd?: string
  sourceFile?: string
  source: 'log'
  subagent?: boolean
}

export interface Totals {
  calls: number
  errors: number
  canceled: number
  retried: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  cache_unknown: number
  cache_unknown_calls: number
  reasoning: number
  cost: number
  unpriced: number
  timed: number
  ttft_ms: number
  decode_ms: number
  decode_out: number
  decode_n: number
  floor_out: number
  floor_ms: number
  floor_n: number
  /** Median decode speed (tok/s) across qualifying streamed replies. */
  median_tps: number
  /** Median floor speed (tok/s) when decode_n is insufficient. */
  median_floor_tps: number
}

export interface SeriesCell {
  calls: number
  errors: number
  tokens: number
  cost: number
  ttft_ms: number
  timed: number
  decode_out: number
  decode_ms: number
  decode_n: number
  tps: number
}

export interface SeriesPoint {
  key: string
  label: string
  time: string
  day?: string
  calls: number
  errors: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  reasoning: number
  cost: number
  unpriced: number
  ttft_ms: number
  timed: number
  decode_out: number
  decode_ms: number
  decode_n: number
  tps: number
  by: Record<SplitDimension, Record<string, SeriesCell>>
}

export interface ShareItem {
  id: string
  name: string
  sub?: string
  agent?: string
  provider?: string
  calls: number
  errors: number
  input: number
  output: number
  cache_read: number
  cache_write: number
  reasoning: number
  tokens: number
  cost: number
  unpriced: number
  timed: number
  ttft_ms: number
  decode_out: number
  decode_ms: number
  decode_n: number
  tps: number
}

export interface NamedOption {
  id: string
  name: string
  count: number
}

export interface ModelSpeedItem {
  model: string
  name: string
  requests: number
  tps: number
  tps_n: number
  ttft_ms: number
}

export interface ProviderSpeedItem {
  model: string
  name: string
  provider: string
  provider_name: string
  requests: number
  tries: number
  tps: number
  tps_n: number
  ttft_ms: number
}

export interface LedgerQuery {
  period: string
  tz?: string
  day?: string
  agent?: string
  provider?: string
  account?: string
  model?: string
  status?: StatusFilter
  q?: string
  offset?: number
  limit?: number
}

export interface ScanStats {
  filesScanned: number
  filesCached: number
  totalRecords: number
  lastScanAt: number
  scanDurationMs: number
  agentsFound: string[]
}

export interface LedgerResponse {
  period: string
  day: string
  bucket: 'hour' | 'day' | 'week'
  offset: number
  limit: number
  total: number
  rows: UsageRecord[]
  totals: Totals
  series: SeriesPoint[]
  by: Record<SplitDimension, ShareItem[]>
  chartBy: Record<SplitDimension, ShareItem[]>
  agents: NamedOption[]
  providers: NamedOption[]
  accounts: NamedOption[]
  models: NamedOption[]
  speeds: ModelSpeedItem[]
  providerSpeeds: ProviderSpeedItem[]
  speedMin: number
  scanStats: ScanStats
}

export interface RefreshResult {
  filesScanned: number
  filesCached: number
  totalRecords: number
  durationMs: number
}

export interface CsvExportResult {
  filename: string
  csv: string
  rowCount: number
}

export type HeatmapMetric = 'tokens' | 'calls' | 'cost'
export type HeatmapRange = '3m' | '6m' | '1y'

export interface HeatmapQuery {
  tz?: string
  agent?: string
  provider?: string
  account?: string
  model?: string
  status?: StatusFilter
  q?: string
}

export interface HeatmapDay {
  date: string
  calls: number
  tokens: number
  cost: number
  unpriced?: number
}

export interface HeatmapResponse {
  from: string
  to: string
  days: HeatmapDay[]
}

export interface AgyCycleAnchor {
  startAt: number
  endAt: number
  usedPercent?: number
  remainingPercent?: number
  observedAt: number
}

export interface AccountCycleEntry {
  id: string
  email: string
  startAt: number
  endAt: number
  current: boolean
  estimated: boolean
  tokens: number
  input: number
  output: number
  cache: number
  calls: number
  errors: number
  cost: number
  usedPercent?: number
  remainingPercent?: number
}

export interface AccountCycleGroup {
  email: string
  totalTokens: number
  totalCalls: number
  totalCost: number
  cycles: AccountCycleEntry[]
}

export interface AccountCyclesResponse {
  accounts: AccountCycleGroup[]
  updatedAt: number
}

export interface LedgerUpdatedEvent {
  todayCalls: number
  todayTokens: number
  todayCost: number
  todayErrors: number
  updatedAt: number
}

declare module 'orca' {
  interface PluginRequests {
    'ledger.query': { input: LedgerQuery; output: LedgerResponse }
    'ledger.heatmap': { input: HeatmapQuery; output: HeatmapResponse }
    'ledger.accountCycles': { input: undefined; output: AccountCyclesResponse }
    'ledger.refresh': { input: { force?: boolean } | undefined; output: RefreshResult }
    'ledger.exportCsv': { input: LedgerQuery; output: CsvExportResult }
    'config.get': { input: undefined; output: PluginConfig }
    'config.setTheme': { input: { themeAccent: ThemeAccent }; output: PluginConfig }
    'quota.agy.get': { input: { refresh?: boolean } | undefined; output: AgyQuotaSnapshot }
    'accounts.agy.status': { input: { probe?: boolean } | undefined; output: AgyAccountStatus }
    'accounts.agy.save': { input: { alias?: string } | undefined; output: AgySaveProfileResult }
    'accounts.agy.switch': {
      input: { email: string; stopProcesses?: boolean }
      output: AgySwitchResult
    }
    'accounts.agy.remove': { input: { email: string }; output: AgySaveProfileResult }
    'accounts.agy.prepareLogin': {
      input: { stopProcesses?: boolean; launchAgy?: boolean } | undefined
      output: AgyPrepareLoginResult
    }
    'quota.agy.wakeupStatus': { input: undefined; output: AgyWakeupState }
    'quota.agy.wakeupConfig': { input: { enabled: boolean }; output: AgyWakeupState }
    'quota.agy.wakeup': {
      input: { email?: string; stopProcesses?: boolean; force?: boolean } | undefined
      output: AgyWakeupResult
    }
    'quota.agy.wakeupRespond': {
      input: { action: 'confirm' | 'snooze' | 'skip' | 'preview'; snoozeMinutes?: number; email?: string; seconds?: number }
      output: AgyWakeupState & { notificationDelivered?: boolean; notificationError?: string }
    }
  }
  interface PluginPanelEvents {
    'ledger.updated': LedgerUpdatedEvent
    'quota.updated': AgyQuotaSnapshot
    'accounts.updated': AgyAccountStatus
    'wakeup.updated': AgyWakeupState
    'config.updated': PluginConfig
  }
}
