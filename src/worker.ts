import type { OrcaWorkerApi } from 'orca/worker'
import type {
  AccountCyclesResponse,
  AgyAccountStatus,
  AgyCycleAnchor,
  AgyPrepareLoginResult,
  AgyProfileQuotaCache,
  AgyQuotaReading,
  AgyQuotaSnapshot,
  AgySaveProfileResult,
  AgySwitchResult,
  AgyWakeupResult,
  AgyWakeupState,
  CsvExportResult,
  HeatmapQuery,
  HeatmapResponse,
  LedgerQuery,
  LedgerResponse,
  LedgerUpdatedEvent,
  PeriodPreset,
  PluginConfig,
  RefreshResult,
  ScanStats,
  ThemeAccent,
  UsageRecord,
} from './protocol.ts'
import './protocol.ts'
import {
  getAgyAccountStatus,
  hasActiveAgyTurn,
  prepareAgyNewLogin,
  readTokenIdentityFromLogs,
  removeAgyProfile,
  saveActiveAgyProfile,
  switchAgyAccount,
} from './core/agy-account.ts'
import {
  DEFAULT_WAKEUP_MODEL,
  detectExternalWeeklyReset,
  fetchAgyQuota,
  findGeminiWeeklyBucket,
  needsWeeklyWakeup,
  planNextWeeklyWakeup,
  statusBarQuotaText,
  statusBarQuotaTone,
  summarizeAgyQuota,
  toProfileQuotaCache,
  wakeAgyWeeklyCycle,
} from './core/agy-quota.ts'
import { serializeLedgerCsv } from './core/csv.ts'
import {
  computeAccountCycleHistory,
  computeAccountWeeklyUsage,
  computeTodaySummary,
  filterMatchingRecords,
  queryHeatmap,
  queryLedger,
  upsertCycleAnchor,
} from './core/ledger.ts'
import { defaultScannerCachePath, LocalLogScanner, warmWslHomesAsync } from './parsers/index.ts'

const DEFAULT_CONFIG: PluginConfig = {
  defaultPeriod: 'today',
  refreshIntervalSec: 600,
  currency: 'USD',
  cnyRate: 7.2,
  inUncached: false,
  scanWsl: true,
  extraLogDirs: '',
  agyPath: 'agy',
  autoWakeupModel: DEFAULT_WAKEUP_MODEL,
  themeAccent: 'default',
}

const MIN_AUTO_RESCAN_MS = 2000
const QUERY_STALE_RESCAN_MS = 15_000
const MAX_CSV_BYTES = 900_000
const MAX_TOOLTIP_LENGTH = 256
const QUOTA_CACHE_KEY = 'agy.quota.cache.v1'
const ACCOUNT_QUOTAS_CACHE_KEY = 'agy.accountQuotas.v1'
const ACCOUNT_STATUS_CACHE_KEY = 'agy.accountStatus.cache.v1'
const CYCLE_HISTORY_KEY = 'agy.cycleHistory.v1'
const ACCOUNT_STATUS_TTL_MS = 30_000
const WAKEUP_STATE_KEY = 'agy.wakeup.state.v1'
const WAKEUP_AFTER_RESET_DELAY_MS = 90_000
const WAKEUP_COOLDOWN_MS = 60 * 60 * 1000
const WAKEUP_EXTERNAL_MIN_COOLDOWN_MS = 15 * 60 * 1000
const CROSS_ACCOUNT_COOLDOWN_MS = 6 * 60 * 60 * 1000
const GLOBAL_AUTO_SWITCH_COOLDOWN_MS = 4 * 60 * 60 * 1000
const ACTIVE_TURN_DEFER_MS = 2 * 60 * 1000
const CROSS_ACCOUNT_CONFIRM_GRACE_MS = 60_000
const DEFAULT_SNOOZE_MINUTES = 15
const MAX_TIMEOUT_MS = 2_000_000_000

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 1 : 2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 1 : 1)}K`
  return String(Math.round(n))
}

function formatStatusCost(usd: number, cfg: PluginConfig): string {
  const val = cfg.currency === 'CNY' ? usd * cfg.cnyRate : usd
  const sym = cfg.currency === 'CNY' ? '¥' : '$'
  if (val <= 0) return `${sym}0`
  if (val < 0.01) return `${sym}${val.toFixed(4)}`
  if (val < 10) return `${sym}${val.toFixed(2)}`
  return `${sym}${val.toFixed(1)}`
}

function parseConfig(raw: Record<string, unknown>): PluginConfig {
  const period = raw.defaultPeriod
  const defaultPeriod: PeriodPreset =
    period === 'today' || period === '7d' || period === '30d' || period === 'all' ? period : DEFAULT_CONFIG.defaultPeriod
  const refreshIntervalSec =
    typeof raw.refreshIntervalSec === 'number' && Number.isFinite(raw.refreshIntervalSec)
      ? Math.max(0, Math.min(3600, Math.round(raw.refreshIntervalSec)))
      : DEFAULT_CONFIG.refreshIntervalSec
  const currency = raw.currency === 'CNY' ? 'CNY' : 'USD'
  const cnyRate =
    typeof raw.cnyRate === 'number' && Number.isFinite(raw.cnyRate) && raw.cnyRate >= 1 && raw.cnyRate <= 20
      ? raw.cnyRate
      : DEFAULT_CONFIG.cnyRate
  const inUncached = typeof raw.inUncached === 'boolean' ? raw.inUncached : DEFAULT_CONFIG.inUncached
  const scanWsl = typeof raw.scanWsl === 'boolean' ? raw.scanWsl : DEFAULT_CONFIG.scanWsl
  const extraLogDirs = typeof raw.extraLogDirs === 'string' ? raw.extraLogDirs : DEFAULT_CONFIG.extraLogDirs
  const agyPath = typeof raw.agyPath === 'string' && raw.agyPath.trim() ? raw.agyPath.trim() : DEFAULT_CONFIG.agyPath
  const autoWakeupModel =
    typeof raw.autoWakeupModel === 'string' && raw.autoWakeupModel.trim()
      ? raw.autoWakeupModel.trim()
      : DEFAULT_CONFIG.autoWakeupModel
  const rawTheme = raw.themeAccent
  const themeAccent: ThemeAccent =
    rawTheme === 'sakura' ||
    rawTheme === 'ocean' ||
    rawTheme === 'violet' ||
    rawTheme === 'amber' ||
    rawTheme === 'matcha' ||
    rawTheme === 'rickmorty' ||
    rawTheme === 'tomjerry' ||
    rawTheme === 'brawlstars'
      ? rawTheme
      : 'default'
  return {
    defaultPeriod,
    refreshIntervalSec,
    currency,
    cnyRate,
    inUncached,
    scanWsl,
    extraLogDirs,
    agyPath,
    autoWakeupModel,
    themeAccent,
  }
}

function clampTooltip(text: string): string {
  if (text.length <= MAX_TOOLTIP_LENGTH) return text
  return `${text.slice(0, MAX_TOOLTIP_LENGTH - 1).trimEnd()}…`
}

function toPureJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

let pollTimer: ReturnType<typeof setInterval> | null = null
let initTimer: ReturnType<typeof setTimeout> | null = null
let wakeupTimer: ReturnType<typeof setTimeout> | null = null
let wakeupConfirmTimer: ReturnType<typeof setTimeout> | null = null
let wakeupConfirmTicker: ReturnType<typeof setInterval> | null = null
let activeDisposables: { dispose(): void }[] = []
let activeScanner: LocalLogScanner | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const scanner = new LocalLogScanner({ cacheFilePath: defaultScannerCachePath() })
  activeScanner = scanner
  let config: PluginConfig = { ...DEFAULT_CONFIG }
  let records: UsageRecord[] = []
  let scanStats: ScanStats = {
    filesScanned: 0,
    filesCached: 0,
    totalRecords: 0,
    lastScanAt: 0,
    scanDurationMs: 0,
    agentsFound: [],
  }
  let lastStatusSignature = ''
  let quotaSnapshot: AgyQuotaSnapshot = { reading: null, updatedAt: 0, error: null }
  let quotaSnapshotEmail: string | null = null
  let quotaInflight: Promise<AgyQuotaSnapshot> | null = null
  let accountQuotas: Record<string, AgyProfileQuotaCache> = {}
  let cycleAnchors: Record<string, AgyCycleAnchor[]> = {}
  let activeAccountEmail: string | null = null
  let lastAccountStatus: AgyAccountStatus | null = null
  let acctStatusInflight: Promise<AgyAccountStatus> | null = null
  let wakeupState: AgyWakeupState = {
    enabled: false,
    model: DEFAULT_CONFIG.autoWakeupModel,
    inProgress: false,
    nextScheduledAt: null,
    nextScheduledEmail: null,
    nextScheduledCrossAccount: false,
    pendingConfirmation: null,
    lastAt: null,
    lastEmail: null,
    lastOk: null,
    lastTrigger: null,
    lastMessage: null,
  }
  let wakeupAttemptByEmail: Record<string, number> = {}
  let snoozeUntilByEmail: Record<string, number> = {}
  let lastAutoSwitchAt = 0
  let pendingExternalCheckEmails: string[] = []
  let wakeupInflight: Promise<AgyWakeupResult> | null = null

  function clearPendingConfirmation(emit = false): void {
    if (wakeupConfirmTimer) {
      clearTimeout(wakeupConfirmTimer)
      wakeupConfirmTimer = null
    }
    if (wakeupConfirmTicker) {
      clearInterval(wakeupConfirmTicker)
      wakeupConfirmTicker = null
    }
    if (wakeupState.pendingConfirmation) {
      wakeupState.pendingConfirmation = null
      if (emit) emitWakeupState()
      void updateStatusBar(false)
    }
  }

  function emitWakeupState(): AgyWakeupState {
    const clean = toPureJson({
      ...wakeupState,
      model: config.autoWakeupModel,
    })
    orca.panels.post('wakeup.updated', clean)
    return clean
  }

  async function persistWakeupState(): Promise<void> {
    try {
      await orca.storage.set(
        WAKEUP_STATE_KEY,
        toPureJson({
          enabled: wakeupState.enabled,
          lastAt: wakeupState.lastAt,
          lastEmail: wakeupState.lastEmail,
          lastOk: wakeupState.lastOk,
          lastTrigger: wakeupState.lastTrigger,
          lastMessage: wakeupState.lastMessage,
          attemptByEmail: wakeupAttemptByEmail,
          snoozeUntilByEmail,
          lastAutoSwitchAt,
          pendingExternalCheckEmails,
        }) as unknown as Record<string, never>,
      )
    } catch {
      // Ignore storage write issues
    }
  }

  function clearPendingExternalCheck(email: string | null | undefined): void {
    const norm = email?.trim().toLowerCase()
    if (!norm || !pendingExternalCheckEmails.length) return
    const next = pendingExternalCheckEmails.filter((e) => e !== norm)
    if (next.length !== pendingExternalCheckEmails.length) {
      pendingExternalCheckEmails = next
      void persistWakeupState()
    }
  }

  function computeWakeupPlan(now = Date.now()) {
    return planNextWeeklyWakeup({
      now,
      activeEmail: activeAccountEmail || lastAccountStatus?.tokenEmail || null,
      activeReading: quotaSnapshot.reading,
      profiles: lastAccountStatus?.profiles || [],
      accountQuotas,
      attemptByEmail: wakeupAttemptByEmail,
      snoozeUntilByEmail,
      lastAutoSwitchAt,
      pendingExternalCheckEmails,
      afterResetDelayMs: WAKEUP_AFTER_RESET_DELAY_MS,
      activeCooldownMs: WAKEUP_COOLDOWN_MS,
      crossAccountCooldownMs: CROSS_ACCOUNT_COOLDOWN_MS,
      globalSwitchCooldownMs: GLOBAL_AUTO_SWITCH_COOLDOWN_MS,
    })
  }

  function scheduleWakeupCheck(delayOverrideMs?: number): void {
    if (wakeupTimer) {
      clearTimeout(wakeupTimer)
      wakeupTimer = null
    }
    if (!wakeupState.enabled) {
      if (wakeupState.nextScheduledAt !== null || wakeupState.nextScheduledEmail !== null) {
        wakeupState.nextScheduledAt = null
        wakeupState.nextScheduledEmail = null
        wakeupState.nextScheduledCrossAccount = false
        emitWakeupState()
      }
      return
    }

    const now = Date.now()
    const plan = computeWakeupPlan(now)
    if (!plan) {
      if (wakeupState.nextScheduledAt !== null || wakeupState.nextScheduledEmail !== null) {
        wakeupState.nextScheduledAt = null
        wakeupState.nextScheduledEmail = null
        wakeupState.nextScheduledCrossAccount = false
        emitWakeupState()
      }
      return
    }

    const targetAt = delayOverrideMs !== undefined ? now + Math.max(1000, delayOverrideMs) : plan.runAt
    const targetEmail = plan.email === 'active' ? activeAccountEmail || null : plan.email
    wakeupState.nextScheduledAt = targetAt
    wakeupState.nextScheduledEmail = targetEmail
    wakeupState.nextScheduledCrossAccount = plan.isCrossAccount
    emitWakeupState()

    const delay = Math.min(Math.max(1000, targetAt - now), MAX_TIMEOUT_MS)
    wakeupTimer = setTimeout(() => {
      wakeupTimer = null
      if (Date.now() + 1000 < targetAt) {
        scheduleWakeupCheck()
      } else {
        void maybeAutoWakeup().catch(() => {})
      }
    }, delay)
  }

  async function performActiveWakeup(trigger: 'auto' | 'manual', emailHint?: string | null): Promise<AgyWakeupResult> {
    if (wakeupInflight) return wakeupInflight
    const run = (async (): Promise<AgyWakeupResult> => {
      const email =
        emailHint?.trim().toLowerCase() || activeAccountEmail || readTokenIdentityFromLogs(0)?.email || 'active'
      wakeupState.inProgress = true
      emitWakeupState()

      try {
        if (trigger === 'auto') {
          wakeupAttemptByEmail[email] = Date.now()
          void persistWakeupState()
        }

        const execRes = await wakeAgyWeeklyCycle(config.agyPath, config.autoWakeupModel)
        const now = Date.now()
        if (!execRes.ok) {
          const msg = `7d 唤醒失败：${execRes.error || '未知错误'}`
          wakeupState.lastAt = now
          wakeupState.lastEmail = email === 'active' ? null : email
          wakeupState.lastOk = false
          wakeupState.lastTrigger = trigger
          wakeupState.lastMessage = msg
          wakeupState.inProgress = false
          void persistWakeupState()
          const st = emitWakeupState()
          orca.log(`quota.agy.wakeup trigger=${trigger} email=${email} ok=false msg=${msg}`)
          return { ok: false, woke: false, email: email === 'active' ? undefined : email, wakeup: st, message: msg }
        }

        // Wait briefly for backend quota window to register, then refresh live /usage
        await new Promise((r) => setTimeout(r, 2500))
        const snap = await refreshAgyQuota({ skipWakeupSchedule: true })
        const weekly = findGeminiWeeklyBucket(snap.reading)
        const nextResetStr = weekly?.resetsAt
          ? new Date(weekly.resetsAt).toLocaleString(undefined, {
              month: '2-digit',
              day: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            })
          : null
        const who = email === 'active' ? '当前账号' : email
        const msg = nextResetStr
          ? `已唤醒 ${who} 的 7d 周期（${execRes.modelUsed}），下次重置 ${nextResetStr}`
          : `已发送 ${who} 唤醒请求（${execRes.modelUsed}），等待服务端同步下周期计时`

        wakeupState.lastAt = Date.now()
        wakeupState.lastEmail = email === 'active' ? null : email
        wakeupState.lastOk = true
        wakeupState.lastTrigger = trigger
        wakeupState.lastMessage = msg
        wakeupState.inProgress = false
        wakeupAttemptByEmail[email] = wakeupState.lastAt
        void persistWakeupState()
        const st = emitWakeupState()
        scheduleWakeupCheck()
        orca.log(`quota.agy.wakeup trigger=${trigger} email=${email} ok=true model=${execRes.modelUsed} msg=${msg}`)
        return {
          ok: true,
          woke: true,
          email: email === 'active' ? undefined : email,
          quota: snap,
          status: lastAccountStatus ? toPureJson(lastAccountStatus) : undefined,
          wakeup: st,
          message: msg,
        }
      } finally {
        if (wakeupState.inProgress) {
          wakeupState.inProgress = false
          emitWakeupState()
        }
      }
    })()

    wakeupInflight = run
    try {
      return await run
    } finally {
      wakeupInflight = null
    }
  }

  async function executeCrossAccountWakeup(
    targetEmail: string,
    reason: 'unstarted' | 'expired' | 'external_reset_check',
  ): Promise<void> {
    if (wakeupInflight || wakeupState.inProgress) return
    const now = Date.now()
    const prevEmail = activeAccountEmail || readTokenIdentityFromLogs(0)?.email || null
    const prevQuota = quotaSnapshot.reading
      ? { reading: quotaSnapshot.reading, updatedAt: quotaSnapshot.updatedAt || now }
      : null
    if (prevEmail && prevQuota && prevEmail !== targetEmail) {
      recordAccountQuota(prevEmail, prevQuota.reading, prevQuota.updatedAt)
    }

    // Persist switch timestamp & per-account attempt BEFORE switching so failures/restarts can never loop
    lastAutoSwitchAt = Date.now()
    wakeupAttemptByEmail[targetEmail] = lastAutoSwitchAt
    delete snoozeUntilByEmail[targetEmail]
    clearPendingExternalCheck(targetEmail)
    void persistWakeupState()

    wakeupState.inProgress = true
    emitWakeupState()
    orca.log(`quota.agy.autoCrossWakeup start target=${targetEmail} from=${prevEmail || 'none'} reason=${reason}`)

    let sw: AgySwitchResult
    try {
      sw = await switchAgyAccount({
        email: targetEmail,
        stopProcesses: false,
        agyPath: config.agyPath,
      })
    } catch (err) {
      const msg = `自动切至 ${targetEmail} 唤醒失败：${err instanceof Error ? err.message : String(err)}`
      wakeupState.inProgress = false
      wakeupState.lastAt = Date.now()
      wakeupState.lastEmail = targetEmail
      wakeupState.lastOk = false
      wakeupState.lastTrigger = 'auto'
      wakeupState.lastMessage = msg
      void persistWakeupState()
      emitWakeupState()
      scheduleWakeupCheck()
      orca.log(`quota.agy.autoCrossWakeup error target=${targetEmail} msg=${msg}`)
      return
    }

    if (sw.backedUp && prevQuota) {
      recordAccountQuota(sw.backedUp, prevQuota.reading, prevQuota.updatedAt)
    }
    if (sw.quota) {
      const landed = sw.switchedTo || targetEmail
      quotaSnapshot = sw.quota
      quotaSnapshotEmail = landed
      if (sw.quota.reading) {
        recordAccountQuota(landed, sw.quota.reading, sw.quota.updatedAt || Date.now())
        try {
          await orca.storage.set(QUOTA_CACHE_KEY, toPureJson(quotaSnapshot) as unknown as Record<string, never>)
        } catch {
          // ignore
        }
      }
      orca.panels.post('quota.updated', toPureJson(quotaSnapshot))
      void updateStatusBar(false)
    }
    if (sw.status) {
      sw.status = enrichAccountStatus(sw.status, true)
      orca.panels.post('accounts.updated', toPureJson(sw.status))
    }

    if (!sw.ok || sw.needsStopProcesses) {
      wakeupState.inProgress = false
      wakeupState.lastAt = Date.now()
      wakeupState.lastEmail = targetEmail
      wakeupState.lastOk = false
      wakeupState.lastTrigger = 'auto'
      wakeupState.lastMessage = `自动切至 ${targetEmail} 唤醒未完成：${sw.message}`
      void persistWakeupState()
      emitWakeupState()
      scheduleWakeupCheck()
      orca.log(`quota.agy.autoCrossWakeup aborted target=${targetEmail} msg=${sw.message}`)
      return
    }

    const landed = sw.switchedTo || targetEmail
    const check = needsWeeklyWakeup(quotaSnapshot.reading, Date.now())
    if (!check.needed) {
      wakeupState.inProgress = false
      wakeupState.lastAt = Date.now()
      wakeupState.lastEmail = landed
      wakeupState.lastOk = true
      wakeupState.lastTrigger = 'auto'
      wakeupState.lastMessage = `已单向切换至 ${landed}，其 7d 周期已在计时中（无需重复唤醒）`
      void persistWakeupState()
      emitWakeupState()
      scheduleWakeupCheck()
      orca.log(`quota.agy.autoCrossWakeup already_ticking target=${landed}`)
      return
    }

    // Hand off seamlessly to performActiveWakeup (stays on `landed` — never switches back)
    wakeupState.inProgress = false
    await performActiveWakeup('auto', landed)
  }

  async function startCrossAccountConfirmation(
    targetEmail: string,
    reason: 'unstarted' | 'expired' | 'external_reset_check',
    opts: { dryRun?: boolean; graceMs?: number } = {},
  ): Promise<{ delivered: boolean; error?: string }> {
    clearPendingConfirmation(false)
    const now = Date.now()
    const graceMs = opts.graceMs ?? CROSS_ACCOUNT_CONFIRM_GRACE_MS
    const fromEmail = activeAccountEmail || readTokenIdentityFromLogs(0)?.email || null
    const executeAt = now + graceMs
    wakeupState.pendingConfirmation = {
      email: targetEmail,
      fromEmail,
      reason,
      createdAt: now,
      executeAt,
      ...(opts.dryRun ? { dryRun: true } : {}),
    }
    emitWakeupState()
    void updateStatusBar(false)
    orca.log(
      `quota.agy.autoCrossWakeup confirm_prompt target=${targetEmail} graceMs=${graceMs}${opts.dryRun ? ' dryRun=true' : ''}`,
    )

    let notifResult: { delivered: boolean; error?: string } = { delivered: false, error: 'host_method_unavailable' }
    if (orca.host.has('notifications.show')) {
      const shortName = targetEmail.split('@')[0]
      const sec = Math.max(1, Math.round(graceMs / 1000))
      try {
        const res = await orca.host.call('notifications.show', {
          title: opts.dryRun ? '反重力 7d 自动切号提醒（演练测试）' : '反重力 7d 自动切号提醒',
          body: opts.dryRun
            ? `【演练预览，不会真实切号】将在 ${sec} 秒后演示单向切至 ${shortName}；可在 Usage Requests 面板体验「推迟 15 分钟」或「跳过」。`
            : `将在 ${sec} 秒后单向切至 ${shortName} 并开启下周期；若正在运行任务，请在 Usage Requests 面板点击「推迟 15 分钟」或「跳过」。`,
        })
        notifResult = { delivered: Boolean(res?.delivered) }
      } catch (err) {
        notifResult = { delivered: false, error: err instanceof Error ? err.message : String(err) }
      }
      orca.log(
        `quota.agy.autoCrossWakeup notification delivered=${notifResult.delivered}${notifResult.error ? ` err=${notifResult.error}` : ''}`,
      )
    }

    // Refresh status bar countdown periodically during the confirmation window
    wakeupConfirmTicker = setInterval(() => {
      if (!wakeupState.pendingConfirmation) {
        if (wakeupConfirmTicker) {
          clearInterval(wakeupConfirmTicker)
          wakeupConfirmTicker = null
        }
        return
      }
      if (!opts.dryRun && hasActiveAgyTurn()) {
        orca.log(`quota.agy.autoCrossWakeup confirm_paused target=${targetEmail} reason=active_turn`)
        clearPendingConfirmation(true)
        scheduleWakeupCheck(ACTIVE_TURN_DEFER_MS)
        return
      }
      void updateStatusBar(false)
    }, 10_000)

    wakeupConfirmTimer = setTimeout(() => {
      wakeupConfirmTimer = null
      if (wakeupConfirmTicker) {
        clearInterval(wakeupConfirmTicker)
        wakeupConfirmTicker = null
      }
      const pending = wakeupState.pendingConfirmation
      if (!pending || pending.email !== targetEmail) {
        clearPendingConfirmation(true)
        return
      }
      if (pending.dryRun) {
        wakeupState.pendingConfirmation = null
        emitWakeupState()
        void updateStatusBar(false)
        return
      }
      if (!wakeupState.enabled) {
        clearPendingConfirmation(true)
        return
      }
      if (hasActiveAgyTurn()) {
        orca.log(`quota.agy.autoCrossWakeup confirm_deferred target=${targetEmail} reason=active_turn`)
        clearPendingConfirmation(true)
        scheduleWakeupCheck(ACTIVE_TURN_DEFER_MS)
        return
      }
      wakeupState.pendingConfirmation = null
      emitWakeupState()
      void updateStatusBar(false)
      void executeCrossAccountWakeup(targetEmail, pending.reason).catch(() => {})
    }, graceMs)

    return notifResult
  }

  async function maybeAutoWakeup(): Promise<void> {
    if (!wakeupState.enabled || wakeupInflight || wakeupState.pendingConfirmation) return
    const now = Date.now()
    const plan = computeWakeupPlan(now)
    if (!plan || !plan.dueNow) {
      scheduleWakeupCheck()
      return
    }

    // Path 1: Active account in-place auto-wakeup (no account switch)
    if (!plan.isCrossAccount) {
      let check = needsWeeklyWakeup(quotaSnapshot.reading, now)
      if (!check.needed) {
        scheduleWakeupCheck()
        return
      }
      // Confirm live server state before spending a wake-up prompt
      if (check.reason === 'expired' || now - quotaSnapshot.updatedAt > 60_000) {
        await refreshAgyQuota({ skipWakeupSchedule: true })
        check = needsWeeklyWakeup(quotaSnapshot.reading, Date.now())
        if (!check.needed) {
          scheduleWakeupCheck()
          return
        }
      }

      const email = activeAccountEmail || readTokenIdentityFromLogs(0)?.email || 'active'
      const lastAttempt = wakeupAttemptByEmail[email] || 0
      if (Date.now() - lastAttempt < WAKEUP_COOLDOWN_MS) {
        const remaining = WAKEUP_COOLDOWN_MS - (Date.now() - lastAttempt)
        scheduleWakeupCheck(Math.max(60_000, remaining))
        return
      }

      await performActiveWakeup('auto', email)
      return
    }

    // Path 2: One-way low-frequency cross-account auto-wakeup (shows 60s confirmation prompt first)
    const targetEmail = plan.email
    if (hasActiveAgyTurn()) {
      orca.log(`quota.agy.autoCrossWakeup defer target=${targetEmail} reason=active_turn`)
      scheduleWakeupCheck(ACTIVE_TURN_DEFER_MS)
      return
    }

    if (now - lastAutoSwitchAt < GLOBAL_AUTO_SWITCH_COOLDOWN_MS) {
      scheduleWakeupCheck()
      return
    }
    if (now - (wakeupAttemptByEmail[targetEmail] || 0) < CROSS_ACCOUNT_COOLDOWN_MS) {
      scheduleWakeupCheck()
      return
    }

    void startCrossAccountConfirmation(
      targetEmail,
      plan.reason === 'external_reset_check' ? 'external_reset_check' : plan.reason === 'unstarted' ? 'unstarted' : 'expired',
    )
  }

  async function persistAccountQuotas(): Promise<void> {
    try {
      await orca.storage.set(ACCOUNT_QUOTAS_CACHE_KEY, toPureJson(accountQuotas) as unknown as Record<string, never>)
    } catch {
      // Ignore storage write issues
    }
  }

  async function persistCycleAnchors(): Promise<void> {
    try {
      await orca.storage.set(CYCLE_HISTORY_KEY, toPureJson(cycleAnchors) as unknown as Record<string, never>)
    } catch {
      // Ignore storage write issues
    }
  }

  function recordAccountQuota(
    email: string | null | undefined,
    reading: AgyQuotaReading | null | undefined,
    updatedAt = Date.now(),
  ): boolean {
    const norm = email?.trim().toLowerCase()
    if (!norm || !reading || !reading.groups.length) return false
    const cached = toProfileQuotaCache(reading, updatedAt)
    accountQuotas[norm] = cached
    void persistAccountQuotas()

    const weekly = findGeminiWeeklyBucket(reading)
    if (weekly?.resetsAt && weekly.resetsAt > 0) {
      cycleAnchors[norm] = upsertCycleAnchor(
        cycleAnchors[norm],
        weekly.resetsAt,
        weekly.usedPercent,
        weekly.remainingPercent,
        updatedAt,
      )
      void persistCycleAnchors()
    }
    return true
  }

  async function persistAccountStatus(st: AgyAccountStatus): Promise<void> {
    try {
      await orca.storage.set(
        ACCOUNT_STATUS_CACHE_KEY,
        toPureJson({
          ...st,
          // Don't persist stale transient process list across restarts
          runningProcesses: [],
          activeTurnWarning: false,
        }) as unknown as Record<string, never>,
      )
    } catch {
      // Ignore storage write issues
    }
  }

  function enrichAccountStatus(st: AgyAccountStatus, persist = false): AgyAccountStatus {
    const active = st.tokenEmail || st.uiLabelEmail || null
    if (active) activeAccountEmail = active
    if (st.activeCredPresent && st.tokenEmail && quotaSnapshot.reading && !accountQuotas[st.tokenEmail]) {
      recordAccountQuota(st.tokenEmail, quotaSnapshot.reading, quotaSnapshot.updatedAt || Date.now())
    }
    const now = Date.now()
    const enriched: AgyAccountStatus = {
      ...st,
      profiles: st.profiles.map((p) => {
        const q = accountQuotas[p.email]
        const weeklyUsage = computeAccountWeeklyUsage(records, p.email, q, now)
        return q ? { ...p, lastQuota: q, weeklyUsage } : { ...p, weeklyUsage }
      }),
    }
    lastAccountStatus = enriched
    if (persist) {
      void persistAccountStatus(enriched)
    }
    return enriched
  }

  async function refreshAccountStatusLive(opts: { probe?: boolean; includeProcesses?: boolean } = {}): Promise<AgyAccountStatus> {
    if (acctStatusInflight && !opts.probe && !opts.includeProcesses) {
      return acctStatusInflight
    }
    const run = (async () => {
      const st = await getAgyAccountStatus({
        probe: Boolean(opts.probe),
        includeProcesses: Boolean(opts.includeProcesses),
        agyPath: config.agyPath,
      })
      const enriched = enrichAccountStatus(st, true)
      orca.panels.post('accounts.updated', toPureJson(enriched))
      scheduleWakeupCheck()
      return enriched
    })()
    acctStatusInflight = run
    try {
      return await run
    } finally {
      if (acctStatusInflight === run) acctStatusInflight = null
    }
  }

  async function restoreCachedQuota(): Promise<void> {
    try {
      const [saved, savedMap, savedWakeup, savedAcct, savedCycles] = await Promise.all([
        orca.storage.get(QUOTA_CACHE_KEY),
        orca.storage.get(ACCOUNT_QUOTAS_CACHE_KEY),
        orca.storage.get(WAKEUP_STATE_KEY),
        orca.storage.get(ACCOUNT_STATUS_CACHE_KEY),
        orca.storage.get(CYCLE_HISTORY_KEY),
      ])
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        const s = saved as unknown as Partial<AgyQuotaSnapshot>
        if (s.reading && typeof s.updatedAt === 'number') {
          quotaSnapshot = {
            reading: s.reading,
            updatedAt: s.updatedAt,
            error: null,
          }
        }
      }
      if (savedMap && typeof savedMap === 'object' && !Array.isArray(savedMap)) {
        const out: Record<string, AgyProfileQuotaCache> = {}
        for (const [k, v] of Object.entries(savedMap as Record<string, unknown>)) {
          if (!v || typeof v !== 'object' || Array.isArray(v)) continue
          const entry = v as Partial<AgyProfileQuotaCache>
          if (Array.isArray(entry.buckets) && typeof entry.updatedAt === 'number') {
            out[k.trim().toLowerCase()] = {
              buckets: entry.buckets,
              updatedAt: entry.updatedAt,
            }
          }
        }
        accountQuotas = out
      }
      if (savedCycles && typeof savedCycles === 'object' && !Array.isArray(savedCycles)) {
        const out: Record<string, AgyCycleAnchor[]> = {}
        for (const [k, v] of Object.entries(savedCycles as Record<string, unknown>)) {
          if (!Array.isArray(v)) continue
          const anchors: AgyCycleAnchor[] = []
          for (const item of v) {
            if (!item || typeof item !== 'object') continue
            const a = item as Partial<AgyCycleAnchor>
            if (typeof a.startAt === 'number' && typeof a.endAt === 'number' && a.endAt > a.startAt) {
              anchors.push({
                startAt: a.startAt,
                endAt: a.endAt,
                observedAt: typeof a.observedAt === 'number' ? a.observedAt : a.endAt,
                ...(typeof a.usedPercent === 'number' ? { usedPercent: a.usedPercent } : {}),
                ...(typeof a.remainingPercent === 'number' ? { remainingPercent: a.remainingPercent } : {}),
              })
            }
          }
          if (anchors.length) out[k.trim().toLowerCase()] = anchors
        }
        cycleAnchors = out
      }
      // Seed anchors from any cached weekly quota snapshot so current cycles are archived immediately
      let seededAnchors = false
      for (const [email, q] of Object.entries(accountQuotas)) {
        const weekly = q.buckets.find(
          (b) => !/claude|gpt|3p/i.test(b.group) && !b.id.startsWith('3p-') && (b.window === 'weekly' || b.id === 'gemini-weekly'),
        )
        if (weekly?.resetsAt && weekly.resetsAt > 0) {
          const prevLen = cycleAnchors[email]?.length || 0
          cycleAnchors[email] = upsertCycleAnchor(
            cycleAnchors[email],
            weekly.resetsAt,
            weekly.usedPercent,
            weekly.remainingPercent,
            q.updatedAt,
          )
          if (cycleAnchors[email].length !== prevLen) seededAnchors = true
        }
      }
      if (seededAnchors) void persistCycleAnchors()
      if (savedAcct && typeof savedAcct === 'object' && !Array.isArray(savedAcct)) {
        const a = savedAcct as unknown as Partial<AgyAccountStatus>
        if (typeof a.supported === 'boolean' && Array.isArray(a.profiles)) {
          lastAccountStatus = {
            supported: a.supported,
            activeCredPresent: Boolean(a.activeCredPresent),
            tokenEmail: typeof a.tokenEmail === 'string' ? a.tokenEmail : null,
            uiLabelEmail: typeof a.uiLabelEmail === 'string' ? a.uiLabelEmail : null,
            mismatch: Boolean(a.mismatch),
            scopeHash: typeof a.scopeHash === 'string' ? a.scopeHash : null,
            orcaManaged: Boolean(a.orcaManaged),
            orcaSelectedEmail: typeof a.orcaSelectedEmail === 'string' ? a.orcaSelectedEmail : null,
            profiles: a.profiles,
            runningProcesses: [],
            activeTurnWarning: false,
            // Mark restored snapshot as stale so first open serves it immediately and refreshes in background
            checkedAt: 0,
          }
          if (lastAccountStatus.tokenEmail) {
            activeAccountEmail = lastAccountStatus.tokenEmail
            if (!quotaSnapshotEmail && quotaSnapshot.reading) {
              quotaSnapshotEmail = lastAccountStatus.tokenEmail
            }
          }
        }
      }
      if (savedWakeup && typeof savedWakeup === 'object' && !Array.isArray(savedWakeup)) {
        const w = savedWakeup as Record<string, unknown>
        wakeupState = {
          ...wakeupState,
          enabled: typeof w.enabled === 'boolean' ? w.enabled : false,
          model: config.autoWakeupModel,
          lastAt: typeof w.lastAt === 'number' ? w.lastAt : null,
          lastEmail: typeof w.lastEmail === 'string' ? w.lastEmail : null,
          lastOk: typeof w.lastOk === 'boolean' ? w.lastOk : null,
          lastTrigger: w.lastTrigger === 'auto' || w.lastTrigger === 'manual' ? w.lastTrigger : null,
          lastMessage: typeof w.lastMessage === 'string' ? w.lastMessage : null,
        }
        if (w.attemptByEmail && typeof w.attemptByEmail === 'object' && !Array.isArray(w.attemptByEmail)) {
          const attempts: Record<string, number> = {}
          for (const [k, v] of Object.entries(w.attemptByEmail as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isFinite(v)) {
              attempts[k.trim().toLowerCase()] = v
            }
          }
          wakeupAttemptByEmail = attempts
        }
        if (w.snoozeUntilByEmail && typeof w.snoozeUntilByEmail === 'object' && !Array.isArray(w.snoozeUntilByEmail)) {
          const snoozes: Record<string, number> = {}
          const now = Date.now()
          for (const [k, v] of Object.entries(w.snoozeUntilByEmail as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isFinite(v) && v > now) {
              snoozes[k.trim().toLowerCase()] = v
            }
          }
          snoozeUntilByEmail = snoozes
        }
        if (typeof w.lastAutoSwitchAt === 'number' && Number.isFinite(w.lastAutoSwitchAt)) {
          lastAutoSwitchAt = w.lastAutoSwitchAt
        }
        if (Array.isArray(w.pendingExternalCheckEmails)) {
          pendingExternalCheckEmails = w.pendingExternalCheckEmails
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim().toLowerCase())
        }
      }
    } catch {
      // Ignore storage read issues
    }
  }

  async function refreshAgyQuota(opts: { skipWakeupSchedule?: boolean } = {}): Promise<AgyQuotaSnapshot> {
    if (quotaInflight) return quotaInflight
    const run = (async () => {
      const probeStart = Date.now() - 2000
      const res = await fetchAgyQuota(config.agyPath)
      if (res.ok) {
        const now = Date.now()
        const prevReading = quotaSnapshot.reading
        const prevEmail = quotaSnapshotEmail
        const liveEmail =
          readTokenIdentityFromLogs(probeStart)?.email || activeAccountEmail || readTokenIdentityFromLogs(0)?.email
        const isExternalReset =
          Boolean(liveEmail && prevEmail && liveEmail === prevEmail) &&
          detectExternalWeeklyReset(prevReading, res.reading, now)

        quotaSnapshot = {
          reading: res.reading,
          updatedAt: now,
          error: null,
        }
        if (liveEmail) {
          activeAccountEmail = liveEmail
          quotaSnapshotEmail = liveEmail
          clearPendingExternalCheck(liveEmail)
        }
        try {
          await orca.storage.set(QUOTA_CACHE_KEY, toPureJson(quotaSnapshot) as unknown as Record<string, never>)
        } catch {
          // ignore
        }
        if (isExternalReset && liveEmail) {
          orca.log(`quota.agy.externalResetDetected email=${liveEmail}`)
          const lastAttempt = wakeupAttemptByEmail[liveEmail] || 0
          if (now - lastAttempt >= WAKEUP_EXTERNAL_MIN_COOLDOWN_MS) {
            delete wakeupAttemptByEmail[liveEmail]
          }
          // Queue other Orca-managed accounts for a single idle one-way check (guarded by 4h cooldown)
          const others = (lastAccountStatus?.profiles || [])
            .filter((p) => p.orcaManaged && p.email && p.email !== liveEmail)
            .map((p) => p.email.trim().toLowerCase())
          if (others.length) {
            const set = new Set([...pendingExternalCheckEmails, ...others])
            pendingExternalCheckEmails = [...set]
          }
          void persistWakeupState()
        }
        if (liveEmail && recordAccountQuota(liveEmail, res.reading, now) && lastAccountStatus) {
          orca.panels.post('accounts.updated', toPureJson(enrichAccountStatus(lastAccountStatus)))
        }
      } else {
        quotaSnapshot = {
          reading: quotaSnapshot.reading,
          updatedAt: quotaSnapshot.updatedAt || Date.now(),
          error: res.error,
        }
      }
      const clean = toPureJson(quotaSnapshot)
      orca.panels.post('quota.updated', clean)
      void updateStatusBar(false)
      if (!opts.skipWakeupSchedule) {
        scheduleWakeupCheck()
      }
      return clean
    })()
    quotaInflight = run
    try {
      return await run
    } finally {
      quotaInflight = null
    }
  }

  async function loadConfig(): Promise<PluginConfig> {
    try {
      const raw = (await orca.settings.get()) as Record<string, unknown>
      config = parseConfig(raw || {})
    } catch {
      config = { ...DEFAULT_CONFIG }
    }
    return config
  }

  function runScan(force = false): RefreshResult {
    const now = Date.now()
    if (!force && scanStats.lastScanAt > 0 && now - scanStats.lastScanAt < MIN_AUTO_RESCAN_MS) {
      return {
        filesScanned: 0,
        filesCached: scanStats.filesCached,
        totalRecords: records.length,
        durationMs: 0,
      }
    }

    const res = scanner.scan({
      scanWsl: config.scanWsl,
      extraLogDirs: config.extraLogDirs,
      force,
    })

    if (res.changed || scanStats.lastScanAt === 0) {
      records = res.calls
    }
    scanStats = {
      filesScanned: res.filesScanned,
      filesCached: res.filesCached,
      totalRecords: records.length,
      lastScanAt: Date.now(),
      scanDurationMs: res.durationMs,
      agentsFound: res.agentsFound,
    }

    if (res.changed && lastAccountStatus) {
      orca.panels.post('accounts.updated', toPureJson(enrichAccountStatus(lastAccountStatus)))
    }

    return {
      filesScanned: res.filesScanned,
      filesCached: res.filesCached,
      totalRecords: records.length,
      durationMs: res.durationMs,
    }
  }

  async function updateStatusBar(notifyPanels = false): Promise<LedgerUpdatedEvent> {
    const t = computeTodaySummary(records)
    const todayTokens = t.tokens
    const event: LedgerUpdatedEvent = {
      todayCalls: t.calls,
      todayTokens,
      todayCost: t.cost,
      todayErrors: t.errors,
      updatedAt: Date.now(),
    }

    const pendingConfirm = wakeupState.pendingConfirmation
    const remainSec = pendingConfirm ? Math.max(1, Math.ceil((pendingConfirm.executeAt - Date.now()) / 1000)) : 0
    const text = pendingConfirm
      ? `AG 切号提醒 ${remainSec}s`
      : statusBarQuotaText(quotaSnapshot.reading, quotaSnapshot.error)
    const tone = pendingConfirm ? 'warning' : statusBarQuotaTone(quotaSnapshot.reading)
    const icon = pendingConfirm ? 'bell' : 'gauge'
    const agyLine = summarizeAgyQuota(quotaSnapshot.reading)
    const todayLine =
      t.calls > 0
        ? `Today: ${t.calls} req · ${formatCompactCount(todayTokens)} tok · ${formatStatusCost(t.cost, config)}${t.errors ? ` · ${t.errors} failed` : ''}`
        : 'Today: 0 req'
    const rawTooltip = pendingConfirm
      ? `即将于 ${remainSec} 秒后单向切至 ${pendingConfirm.email} 唤醒 7d 周期\n打开 Usage Requests 面板可点击「推迟 15 分钟」或「本次跳过」`
      : agyLine
        ? `Antigravity: ${agyLine}\n${todayLine}\nClick to refresh`
        : quotaSnapshot.error
          ? `Antigravity quota error: ${quotaSnapshot.error}\n${todayLine}\nClick to retry`
          : `Antigravity quota loading…\n${todayLine}\nClick to refresh`
    const tooltip = clampTooltip(rawTooltip)

    const sig = `${text}|${tone}|${icon}|${t.calls}|${t.errors}|${agyLine}`
    if (orca.host.has('statusBar.update')) {
      try {
        await orca.host.call('statusBar.update', {
          id: 'today',
          text,
          icon,
          tone,
          tooltip,
        })
      } catch {
        // Ignore when running outside desktop app
      }
    }

    if (notifyPanels && sig !== lastStatusSignature) {
      orca.panels.post('ledger.updated', event)
    }
    lastStatusSignature = sig
    return event
  }

  function resetPollTimer(): void {
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (config.refreshIntervalSec > 0) {
      const intervalMs = config.refreshIntervalSec * 1000
      pollTimer = setInterval(() => {
        try {
          const res = runScan(false)
          if (res.filesScanned > 0) {
            void updateStatusBar(false).then((ev) => {
              orca.panels.post('ledger.updated', toPureJson(ev))
            })
          }
          // Refresh Antigravity quota on the same cadence (with 5s jitter tolerance)
          if (quotaSnapshot.updatedAt === 0 || Date.now() - quotaSnapshot.updatedAt >= Math.max(0, intervalMs - 5000)) {
            void refreshAgyQuota().catch(() => {})
          }
        } catch (err) {
          orca.log(`background scan error: ${err instanceof Error ? err.message : String(err)}`)
        }
      }, intervalMs)
    }
  }

  // Load config & cached quota quickly; kick off initial disk scan asynchronously so activate() finishes in <50ms
  await Promise.all([loadConfig(), restoreCachedQuota()])

  // React to Settings changes
  const settingsSub = orca.settings.onDidChange(async ({ key }) => {
    const prevWsl = config.scanWsl
    const prevExtra = config.extraLogDirs
    await loadConfig()
    if (key === 'scanWsl' || key === 'extraLogDirs' || prevWsl !== config.scanWsl || prevExtra !== config.extraLogDirs) {
      scanner.clearCache()
      runScan(true)
    }
    if (key === 'refreshIntervalSec') {
      resetPollTimer()
    }
    if (key === 'autoWakeupModel') {
      wakeupState.model = config.autoWakeupModel
      emitWakeupState()
    }
    orca.panels.post('config.updated', toPureJson(config))
    const ev = await updateStatusBar(false)
    orca.panels.post('ledger.updated', toPureJson(ev))
  })

  // Panel RPC handlers
  const hQuery = orca.panels.handle('ledger.query', async (input: LedgerQuery): Promise<LedgerResponse> => {
    if (scanStats.lastScanAt === 0 || Date.now() - scanStats.lastScanAt >= QUERY_STALE_RESCAN_MS) {
      const res = runScan(false)
      if (res.filesScanned > 0 || scanStats.lastScanAt === 0) {
        void updateStatusBar(false)
      }
    }
    return toPureJson(queryLedger(records, input || { period: config.defaultPeriod }, scanStats))
  })

  const hHeatmap = orca.panels.handle('ledger.heatmap', async (input: HeatmapQuery): Promise<HeatmapResponse> => {
    if (scanStats.lastScanAt === 0) {
      runScan(false)
      void updateStatusBar(false)
    }
    return toPureJson(queryHeatmap(records, input || {}))
  })

  const hCycles = orca.panels.handle('ledger.accountCycles', async (): Promise<AccountCyclesResponse> => {
    if (scanStats.lastScanAt === 0) {
      runScan(false)
      void updateStatusBar(false)
    }
    return toPureJson(computeAccountCycleHistory(records, accountQuotas, cycleAnchors))
  })

  const hRefresh = orca.panels.handle('ledger.refresh', async (input): Promise<RefreshResult> => {
    const force = Boolean(input?.force)
    if (force) scanner.clearCache()
    const res = runScan(true)
    const ev = await updateStatusBar(false)
    orca.panels.post('ledger.updated', toPureJson(ev))
    return toPureJson(res)
  })

  const hExport = orca.panels.handle('ledger.exportCsv', async (input: LedgerQuery): Promise<CsvExportResult> => {
    if (scanStats.lastScanAt === 0) runScan(false)
    const matched = filterMatchingRecords(records, input || { period: config.defaultPeriod })
    // Keep IPC response safely below Orca's 1 MiB payload ceiling
    let slice = matched
    let csv = serializeLedgerCsv(slice)
    if (Buffer.byteLength(csv, 'utf8') > MAX_CSV_BYTES) {
      const ratio = MAX_CSV_BYTES / Buffer.byteLength(csv, 'utf8')
      const cap = Math.max(100, Math.floor(slice.length * ratio * 0.92))
      slice = matched.slice(0, cap)
      csv = serializeLedgerCsv(slice)
    }
    const tag = (input?.period || 'usage').replace(/[^a-zA-Z0-9._-]/g, '_')
    return toPureJson({
      filename: `usage-requests-${tag}.csv`,
      csv,
      rowCount: slice.length,
    })
  })

  const hConfig = orca.panels.handle('config.get', async (): Promise<PluginConfig> => {
    return toPureJson(await loadConfig())
  })

  const hSetTheme = orca.panels.handle('config.setTheme', async (input): Promise<PluginConfig> => {
    const raw = input?.themeAccent
    const next: ThemeAccent =
      raw === 'sakura' ||
      raw === 'ocean' ||
      raw === 'violet' ||
      raw === 'amber' ||
      raw === 'matcha' ||
      raw === 'rickmorty' ||
      raw === 'tomjerry' ||
      raw === 'brawlstars'
        ? raw
        : 'default'
    try {
      await orca.settings.set('themeAccent', next)
    } catch {
      // Ignore if settings API unavailable in test host
    }
    config = { ...config, themeAccent: next }
    const clean = toPureJson(config)
    orca.panels.post('config.updated', clean)
    return clean
  })

  const hQuota = orca.panels.handle('quota.agy.get', async (input): Promise<AgyQuotaSnapshot> => {
    const wantRefresh = Boolean(input?.refresh)
    if (wantRefresh || (!quotaSnapshot.reading && !quotaSnapshot.error)) {
      return refreshAgyQuota()
    }
    return toPureJson(quotaSnapshot)
  })

  const hAcctStatus = orca.panels.handle('accounts.agy.status', async (input): Promise<AgyAccountStatus> => {
    const probe = Boolean(input?.probe)
    if (!probe && lastAccountStatus) {
      const enriched = enrichAccountStatus(lastAccountStatus)
      if (Date.now() - lastAccountStatus.checkedAt > ACCOUNT_STATUS_TTL_MS) {
        void refreshAccountStatusLive({ probe: false, includeProcesses: false }).catch(() => {})
      }
      return toPureJson(enriched)
    }
    return toPureJson(await refreshAccountStatusLive({ probe, includeProcesses: probe }))
  })

  const hAcctSave = orca.panels.handle('accounts.agy.save', async (input): Promise<AgySaveProfileResult> => {
    const res = await saveActiveAgyProfile({ alias: input?.alias, agyPath: config.agyPath })
    if (res.ok && res.email && quotaSnapshot.reading) {
      recordAccountQuota(res.email, quotaSnapshot.reading, quotaSnapshot.updatedAt || Date.now())
    }
    if (res.status) {
      res.status = enrichAccountStatus(res.status, true)
      orca.panels.post('accounts.updated', toPureJson(res.status))
    }
    return toPureJson(res)
  })

  const hAcctSwitch = orca.panels.handle('accounts.agy.switch', async (input): Promise<AgySwitchResult> => {
    const email = input?.email || ''
    const stopProcesses = Boolean(input?.stopProcesses)
    clearPendingConfirmation(true)
    // Snapshot the outgoing account's current quota before switching away
    const prevEmail = activeAccountEmail || readTokenIdentityFromLogs(0)?.email || null
    const prevQuota = quotaSnapshot.reading ? { reading: quotaSnapshot.reading, updatedAt: quotaSnapshot.updatedAt || Date.now() } : null
    if (prevEmail && prevQuota && prevEmail !== email.trim().toLowerCase()) {
      recordAccountQuota(prevEmail, prevQuota.reading, prevQuota.updatedAt)
    }

    const res = await switchAgyAccount({
      email,
      stopProcesses,
      agyPath: config.agyPath,
    })
    const quotaBrief = summarizeAgyQuota(res.quota?.reading || null)
    orca.log(
      `accounts.agy.switch target=${email} stop=${stopProcesses} ok=${res.ok}${res.needsStopProcesses ? ' needsStop=true' : ''}${quotaBrief ? ` quota=[${quotaBrief}]` : ''} msg=${res.message}`,
    )
    if (res.backedUp && prevQuota) {
      recordAccountQuota(res.backedUp, prevQuota.reading, prevQuota.updatedAt)
    }
    if (res.quota) {
      const landed = res.switchedTo || email.trim().toLowerCase()
      quotaSnapshot = res.quota
      quotaSnapshotEmail = landed
      clearPendingExternalCheck(landed)
      if (res.quota.reading) {
        recordAccountQuota(landed, res.quota.reading, res.quota.updatedAt || Date.now())
        try {
          await orca.storage.set(QUOTA_CACHE_KEY, toPureJson(quotaSnapshot) as unknown as Record<string, never>)
        } catch {
          // ignore
        }
      }
      orca.panels.post('quota.updated', toPureJson(quotaSnapshot))
      void updateStatusBar(false)
    }
    if (res.status) {
      res.status = enrichAccountStatus(res.status, true)
      orca.panels.post('accounts.updated', toPureJson(res.status))
    }
    if (res.quota || res.status) {
      scheduleWakeupCheck()
    }
    return toPureJson(res)
  })

  const hAcctRemove = orca.panels.handle('accounts.agy.remove', async (input): Promise<AgySaveProfileResult> => {
    const norm = (input?.email || '').trim().toLowerCase()
    const res = await removeAgyProfile(norm)
    if (res.ok && norm && accountQuotas[norm]) {
      delete accountQuotas[norm]
      void persistAccountQuotas()
    }
    clearPendingExternalCheck(norm)
    if (res.status) {
      res.status = enrichAccountStatus(res.status, true)
      orca.panels.post('accounts.updated', toPureJson(res.status))
    }
    scheduleWakeupCheck()
    return toPureJson(res)
  })

  const hAcctPrepare = orca.panels.handle('accounts.agy.prepareLogin', async (input): Promise<AgyPrepareLoginResult> => {
    const prevEmail = activeAccountEmail || readTokenIdentityFromLogs(0)?.email || null
    if (prevEmail && quotaSnapshot.reading) {
      recordAccountQuota(prevEmail, quotaSnapshot.reading, quotaSnapshot.updatedAt || Date.now())
    }
    const res = await prepareAgyNewLogin({
      stopProcesses: Boolean(input?.stopProcesses),
      launchAgy: input?.launchAgy !== false,
      agyPath: config.agyPath,
    })
    if (res.ok) {
      activeAccountEmail = null
      quotaSnapshotEmail = null
      quotaSnapshot = { reading: null, updatedAt: Date.now(), error: null }
      orca.panels.post('quota.updated', toPureJson(quotaSnapshot))
      void updateStatusBar(false)
      scheduleWakeupCheck()
    }
    if (res.status) {
      res.status = enrichAccountStatus(res.status, true)
      orca.panels.post('accounts.updated', toPureJson(res.status))
    }
    return toPureJson(res)
  })

  const hWakeupStatus = orca.panels.handle('quota.agy.wakeupStatus', async (): Promise<AgyWakeupState> => {
    return toPureJson({
      ...wakeupState,
      model: config.autoWakeupModel,
    })
  })

  const hWakeupConfig = orca.panels.handle('quota.agy.wakeupConfig', async (input): Promise<AgyWakeupState> => {
    wakeupState.enabled = Boolean(input?.enabled)
    wakeupState.model = config.autoWakeupModel
    if (!wakeupState.enabled) {
      clearPendingConfirmation(false)
    }
    await persistWakeupState()
    scheduleWakeupCheck()
    const clean = emitWakeupState()
    orca.log(`quota.agy.wakeupConfig enabled=${wakeupState.enabled} model=${config.autoWakeupModel} next=${wakeupState.nextScheduledAt}`)
    return clean
  })

  const hWakeupRespond = orca.panels.handle('quota.agy.wakeupRespond', async (input) => {
    const action = input?.action
    if (action === 'preview') {
      const targetEmail =
        input?.email?.trim().toLowerCase() ||
        wakeupState.nextScheduledEmail ||
        lastAccountStatus?.profiles.find((p) => p.email !== activeAccountEmail)?.email ||
        activeAccountEmail ||
        'demo@example.com'
      const sec =
        typeof input?.seconds === 'number' && Number.isFinite(input.seconds)
          ? Math.max(10, Math.min(120, Math.round(input.seconds)))
          : 60
      const notif = await startCrossAccountConfirmation(targetEmail, 'expired', {
        dryRun: true,
        graceMs: sec * 1000,
      })
      return toPureJson({
        ...wakeupState,
        model: config.autoWakeupModel,
        notificationDelivered: notif.delivered,
        ...(notif.error ? { notificationError: notif.error } : {}),
      })
    }

    const pending = wakeupState.pendingConfirmation
    if (!pending) {
      return toPureJson({ ...wakeupState, model: config.autoWakeupModel })
    }
    const targetEmail = pending.email
    clearPendingConfirmation(false)

    if (pending.dryRun) {
      emitWakeupState()
      return toPureJson({
        ...wakeupState,
        model: config.autoWakeupModel,
        lastMessage:
          action === 'confirm'
            ? '演练结束：已确认（演示模式未真实切号）'
            : action === 'snooze'
              ? '演练结束：已推迟 15 分钟（演示模式）'
              : '演练结束：已跳过（演示模式）',
      })
    }

    if (action === 'confirm') {
      emitWakeupState()
      void executeCrossAccountWakeup(targetEmail, pending.reason).catch(() => {})
      return toPureJson({ ...wakeupState, model: config.autoWakeupModel })
    }

    const now = Date.now()
    if (action === 'snooze') {
      const mins =
        typeof input?.snoozeMinutes === 'number' && Number.isFinite(input.snoozeMinutes)
          ? Math.max(5, Math.min(240, Math.round(input.snoozeMinutes)))
          : DEFAULT_SNOOZE_MINUTES
      snoozeUntilByEmail[targetEmail] = now + mins * 60_000
      wakeupState.lastAt = now
      wakeupState.lastEmail = targetEmail
      wakeupState.lastOk = true
      wakeupState.lastTrigger = 'manual'
      wakeupState.lastMessage = `已推迟 ${mins} 分钟后再提醒切至 ${targetEmail.split('@')[0]} 唤醒`
      await persistWakeupState()
      scheduleWakeupCheck()
      orca.log(`quota.agy.wakeupRespond action=snooze target=${targetEmail} mins=${mins}`)
      return emitWakeupState()
    }

    // action === 'skip'
    wakeupAttemptByEmail[targetEmail] = now
    delete snoozeUntilByEmail[targetEmail]
    clearPendingExternalCheck(targetEmail)
    wakeupState.lastAt = now
    wakeupState.lastEmail = targetEmail
    wakeupState.lastOk = true
    wakeupState.lastTrigger = 'manual'
    wakeupState.lastMessage = `已跳过本次自动切至 ${targetEmail.split('@')[0]} 唤醒`
    await persistWakeupState()
    scheduleWakeupCheck()
    orca.log(`quota.agy.wakeupRespond action=skip target=${targetEmail}`)
    return emitWakeupState()
  })

  const hWakeupRun = orca.panels.handle('quota.agy.wakeup', async (input): Promise<AgyWakeupResult> => {
    clearPendingConfirmation(true)
    const targetEmail = input?.email?.trim().toLowerCase() || ''
    const stopProcesses = Boolean(input?.stopProcesses)
    const force = Boolean(input?.force)
    const currentEmail = activeAccountEmail || readTokenIdentityFromLogs(0)?.email || ''

    // Non-active account: one-click "Switch & Wake"
    if (targetEmail && targetEmail !== currentEmail) {
      const prevEmail = currentEmail || null
      const prevQuota = quotaSnapshot.reading
        ? { reading: quotaSnapshot.reading, updatedAt: quotaSnapshot.updatedAt || Date.now() }
        : null
      if (prevEmail && prevQuota) {
        recordAccountQuota(prevEmail, prevQuota.reading, prevQuota.updatedAt)
      }

      const sw = await switchAgyAccount({
        email: targetEmail,
        stopProcesses,
        agyPath: config.agyPath,
      })
      if (sw.backedUp && prevQuota) {
        recordAccountQuota(sw.backedUp, prevQuota.reading, prevQuota.updatedAt)
      }
      if (sw.quota) {
        const landed = sw.switchedTo || targetEmail
        quotaSnapshot = sw.quota
        quotaSnapshotEmail = landed
        clearPendingExternalCheck(landed)
        if (sw.quota.reading) {
          recordAccountQuota(landed, sw.quota.reading, sw.quota.updatedAt || Date.now())
          try {
            await orca.storage.set(QUOTA_CACHE_KEY, toPureJson(quotaSnapshot) as unknown as Record<string, never>)
          } catch {
            // ignore
          }
        }
        orca.panels.post('quota.updated', toPureJson(quotaSnapshot))
        void updateStatusBar(false)
      }
      if (sw.status) {
        sw.status = enrichAccountStatus(sw.status)
        orca.panels.post('accounts.updated', toPureJson(sw.status))
      }

      if (sw.needsStopProcesses || !sw.ok) {
        return toPureJson({
          ok: sw.ok,
          woke: false,
          email: targetEmail,
          needsStopProcesses: sw.needsStopProcesses,
          runningProcesses: sw.runningProcesses,
          quota: sw.quota,
          status: sw.status,
          wakeup: toPureJson({ ...wakeupState, model: config.autoWakeupModel }),
          message: sw.message,
        })
      }

      const landed = sw.switchedTo || targetEmail
      const check = needsWeeklyWakeup(quotaSnapshot.reading)
      if (!force && !check.needed) {
        scheduleWakeupCheck()
        return toPureJson({
          ok: true,
          woke: false,
          skipped: true,
          email: landed,
          quota: toPureJson(quotaSnapshot),
          status: sw.status,
          wakeup: toPureJson({ ...wakeupState, model: config.autoWakeupModel }),
          message: `已切换至 ${landed}，其 7d 周期已在计时中（无需重复唤醒）`,
        })
      }

      return toPureJson(await performActiveWakeup('manual', landed))
    }

    return toPureJson(await performActiveWakeup('manual', targetEmail || currentEmail || null))
  })

  // Command palette & StatusBar click command
  const cmdRefresh = orca.commands.register('usageRequests.refresh', async () => {
    const res = runScan(true)
    void refreshAgyQuota().catch(() => {})
    const ev = await updateStatusBar(false)
    orca.panels.post('ledger.updated', toPureJson(ev))
    return `Refreshed ${res.totalRecords} requests (${res.filesScanned} updated files in ${res.durationMs}ms) — Today: ${ev.todayCalls} req, ${formatCompactCount(ev.todayTokens)} tokens, ${formatStatusCost(ev.todayCost, config)}`
  })

  activeDisposables = [
    settingsSub,
    hQuery,
    hHeatmap,
    hCycles,
    hRefresh,
    hExport,
    hConfig,
    hSetTheme,
    hQuota,
    hAcctStatus,
    hAcctSave,
    hAcctSwitch,
    hAcctRemove,
    hAcctPrepare,
    hWakeupStatus,
    hWakeupConfig,
    hWakeupRespond,
    hWakeupRun,
    cmdRefresh,
  ]
  resetPollTimer()
  scheduleWakeupCheck()

  // Warm WSL discovery asynchronously (non-blocking) before initial index scan
  if (config.scanWsl && process.platform === 'win32') {
    void warmWslHomesAsync()
  }

  // Warm the index right after activation completes; immediately paint cached quota on status bar
  initTimer = setTimeout(() => {
    initTimer = null
    try {
      runScan(false)
      void updateStatusBar(true)
      // If no cached quota yet (or stale past refreshIntervalSec), fetch once in background
      const stale =
        !quotaSnapshot.reading ||
        (config.refreshIntervalSec > 0 && Date.now() - quotaSnapshot.updatedAt >= config.refreshIntervalSec * 1000)
      if (stale) {
        void refreshAgyQuota().catch(() => {})
      }
      if (!lastAccountStatus || lastAccountStatus.checkedAt === 0) {
        void refreshAccountStatusLive({ probe: false, includeProcesses: false }).catch(() => {})
      }
      orca.log(`usage-requests initial index ready (${records.length} records in ${scanStats.scanDurationMs}ms)`)
    } catch (err) {
      orca.log(`initial scan error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, 50)

  orca.log('usage-requests worker activated')
}

export async function deactivate(): Promise<void> {
  if (initTimer) {
    clearTimeout(initTimer)
    initTimer = null
  }
  if (pollTimer) {
    clearInterval(pollTimer)
    pollTimer = null
  }
  if (wakeupTimer) {
    clearTimeout(wakeupTimer)
    wakeupTimer = null
  }
  if (wakeupConfirmTimer) {
    clearTimeout(wakeupConfirmTimer)
    wakeupConfirmTimer = null
  }
  if (wakeupConfirmTicker) {
    clearInterval(wakeupConfirmTicker)
    wakeupConfirmTicker = null
  }
  if (activeScanner) {
    activeScanner.dispose()
    activeScanner = null
  }
  for (const d of activeDisposables) {
    try {
      d.dispose()
    } catch {
      // ignore
    }
  }
  activeDisposables = []
}
