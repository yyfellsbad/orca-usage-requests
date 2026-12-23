import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type {
  AgyProfileQuotaBucket,
  AgyProfileQuotaCache,
  AgyQuotaBucket,
  AgyQuotaGroup,
  AgyQuotaReading,
  AgySavedProfile,
} from '../protocol.ts'

const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s']
const RUN_TIMEOUT_MS = 30_000
const WAKEUP_TIMEOUT_MS = 45_000
const RETRY_DELAY_MS = 1500
const MAX_OUTPUT_BYTES = 512 * 1024
export const DEFAULT_WAKEUP_MODEL = 'gemini-4-hydrogen-low'

const TRANSIENT_NET_ERROR_RE =
  /\b(?:eof|unexpected eof|econnreset|connection reset|broken pipe|tls handshake|i\/o timeout|context deadline exceeded|temporarily unavailable|connection refused|proxyconnect)\b/i

const UNKNOWN_MODEL_ERROR_RE = /\b(?:unknown model|invalid model|model .* not found|unsupported model)\b/i

export function isTransientAgyNetworkError(error: string): boolean {
  return Boolean(error && TRANSIENT_NET_ERROR_RE.test(error))
}

function isThirdPartyGroupName(name: string, bucketId?: string): boolean {
  if (/claude|gpt|3p/i.test(name)) return true
  if (bucketId && bucketId.startsWith('3p-')) return true
  return false
}

export function findGeminiWeeklyBucket(reading: AgyQuotaReading | null): AgyQuotaBucket | null {
  if (!reading || !reading.groups.length) return null
  for (const g of reading.groups) {
    if (isThirdPartyGroupName(g.name)) continue
    const weekly = g.buckets.find((b) => b.window === 'weekly' || b.id === 'gemini-weekly')
    if (weekly) return weekly
  }
  return null
}

export interface WeeklyWakeupCheck {
  needed: boolean
  reason: 'unstarted' | 'expired' | null
  resetsAt: number | null
}

/**
 * Checks whether the Gemini 7-day quota bucket is either reset & idle (100% with no active reset timer)
 * or past its recorded reset timestamp and waiting to start the next 7-day cycle.
 */
export function needsWeeklyWakeup(reading: AgyQuotaReading | null, now = Date.now()): WeeklyWakeupCheck {
  const b = findGeminiWeeklyBucket(reading)
  if (!b) return { needed: false, reason: null, resetsAt: null }
  if (b.resetsAt === null && b.remainingPercent >= 100) {
    return { needed: true, reason: 'unstarted', resetsAt: null }
  }
  if (b.resetsAt !== null && b.resetsAt <= now) {
    return { needed: true, reason: 'expired', resetsAt: b.resetsAt }
  }
  return { needed: false, reason: null, resetsAt: b.resetsAt }
}

/**
 * Checks whether a saved (non-active) account's cached Gemini 7d quota has reset or is unstarted.
 */
export function profileNeedsWeeklyWakeup(cache: AgyProfileQuotaCache | undefined, now = Date.now()): boolean {
  if (!cache || !cache.buckets.length) return false
  const weekly = cache.buckets.find(
    (b) => !isThirdPartyGroupName(b.group, b.id) && (b.window === 'weekly' || b.id === 'gemini-weekly'),
  )
  if (!weekly) return false
  if (weekly.resetsAt === null && weekly.remainingPercent >= 100) return true
  return weekly.resetsAt !== null && weekly.resetsAt <= now
}

/**
 * Detects an unexpected external early reset on the active account (e.g. Google promotional/mid-week
 * reset before the previously recorded weekly `resetsAt`), transitioning from a ticking or partially
 * used bucket to a fresh unstarted `100% / resetsAt=null` state.
 */
export function detectExternalWeeklyReset(
  prev: AgyQuotaReading | null,
  next: AgyQuotaReading | null,
  now = Date.now(),
): boolean {
  const nextW = findGeminiWeeklyBucket(next)
  if (!nextW || nextW.resetsAt !== null || nextW.remainingPercent < 100) return false
  const prevW = findGeminiWeeklyBucket(prev)
  if (!prevW) return false
  if (prevW.remainingPercent < 100) return true
  return prevW.resetsAt !== null && prevW.resetsAt > now + 10 * 60_000
}

export interface WeeklyWakeupPlanInput {
  now: number
  activeEmail: string | null
  activeReading: AgyQuotaReading | null
  profiles: readonly AgySavedProfile[]
  accountQuotas: Readonly<Record<string, AgyProfileQuotaCache>>
  attemptByEmail: Readonly<Record<string, number>>
  lastAutoSwitchAt: number
  pendingExternalCheckEmails?: readonly string[]
  snoozeUntilByEmail?: Readonly<Record<string, number>>
  afterResetDelayMs?: number
  activeCooldownMs?: number
  crossAccountCooldownMs?: number
  globalSwitchCooldownMs?: number
}

export interface WeeklyWakeupPlan {
  email: string
  isCrossAccount: boolean
  dueNow: boolean
  runAt: number
  reason: 'unstarted' | 'expired' | 'scheduled' | 'external_reset_check'
  resetsAt: number | null
}

/**
 * Plans the single earliest upcoming 7d auto-wakeup across the active account and all other
 * Orca-managed accounts (`orcaManaged: true`), strictly enforcing:
 * - One-way low-frequency switching (never polls inactive accounts; only switches when a cached
 *   7d timer actually expires, is cached unstarted, or an external reset event was observed)
 * - Global cross-account switch cooldown (default 4h) and per-account cooldown (default 6h)
 */
export function planNextWeeklyWakeup(input: WeeklyWakeupPlanInput): WeeklyWakeupPlan | null {
  const {
    now,
    activeReading,
    profiles,
    accountQuotas,
    attemptByEmail,
    lastAutoSwitchAt,
    pendingExternalCheckEmails = [],
    snoozeUntilByEmail = {},
    afterResetDelayMs = 90_000,
    activeCooldownMs = 60 * 60 * 1000,
    crossAccountCooldownMs = 6 * 60 * 60 * 1000,
    globalSwitchCooldownMs = 4 * 60 * 60 * 1000,
  } = input

  const activeNorm = input.activeEmail?.trim().toLowerCase() || ''
  const pendingExtSet = new Set(pendingExternalCheckEmails.map((e) => e.trim().toLowerCase()).filter(Boolean))
  const candidates: WeeklyWakeupPlan[] = []

  // 1. Active account (in-place wakeup, no switch needed)
  const activeCheck = needsWeeklyWakeup(activeReading, now)
  const activeKey = activeNorm || 'active'
  if (activeCheck.needed) {
    const lastAttempt = attemptByEmail[activeKey] || 0
    const readyAt = lastAttempt > 0 ? lastAttempt + activeCooldownMs : 0
    if (now >= readyAt) {
      candidates.push({
        email: activeKey,
        isCrossAccount: false,
        dueNow: true,
        runAt: now + 1500,
        reason: activeCheck.reason || 'unstarted',
        resetsAt: activeCheck.resetsAt,
      })
    } else {
      candidates.push({
        email: activeKey,
        isCrossAccount: false,
        dueNow: false,
        runAt: Math.max(now + 60_000, readyAt),
        reason: activeCheck.reason || 'unstarted',
        resetsAt: activeCheck.resetsAt,
      })
    }
  } else if (activeCheck.resetsAt && activeCheck.resetsAt > now) {
    candidates.push({
      email: activeKey,
      isCrossAccount: false,
      dueNow: false,
      runAt: activeCheck.resetsAt + afterResetDelayMs,
      reason: 'scheduled',
      resetsAt: activeCheck.resetsAt,
    })
  }

  // 2. Inactive Orca-managed accounts (one-way switch only when genuinely due or after external reset)
  const seen = new Set<string>(activeNorm ? [activeNorm] : [])
  for (const p of profiles) {
    const email = p.email?.trim().toLowerCase()
    if (!email || seen.has(email) || !p.orcaManaged) continue
    seen.add(email)

    const cache = accountQuotas[email] || p.lastQuota
    const weekly = cache?.buckets?.find(
      (b) => !isThirdPartyGroupName(b.group, b.id) && (b.window === 'weekly' || b.id === 'gemini-weekly'),
    )
    const lastAttempt = attemptByEmail[email] || 0
    const globalReadyAt = lastAutoSwitchAt > 0 ? lastAutoSwitchAt + globalSwitchCooldownMs : 0
    const acctReadyAt = lastAttempt > 0 ? lastAttempt + crossAccountCooldownMs : 0
    const snoozeReadyAt = snoozeUntilByEmail[email] || 0
    const switchReadyAt = Math.max(globalReadyAt, acctReadyAt, snoozeReadyAt)

    if (pendingExtSet.has(email)) {
      if (now >= switchReadyAt) {
        candidates.push({
          email,
          isCrossAccount: true,
          dueNow: true,
          runAt: now + 15_000,
          reason: 'external_reset_check',
          resetsAt: weekly?.resetsAt ?? null,
        })
      } else {
        candidates.push({
          email,
          isCrossAccount: true,
          dueNow: false,
          runAt: Math.max(now + 60_000, switchReadyAt),
          reason: 'external_reset_check',
          resetsAt: weekly?.resetsAt ?? null,
        })
      }
      continue
    }

    if (!weekly) continue
    const isUnstarted = weekly.resetsAt === null && weekly.remainingPercent >= 100
    const isExpired = weekly.resetsAt !== null && weekly.resetsAt <= now

    if (isUnstarted || isExpired) {
      const targetAt = Math.max(
        switchReadyAt,
        weekly.resetsAt !== null ? weekly.resetsAt + afterResetDelayMs : 0,
      )
      if (now >= targetAt) {
        candidates.push({
          email,
          isCrossAccount: true,
          dueNow: true,
          runAt: now + 1500,
          reason: isUnstarted ? 'unstarted' : 'expired',
          resetsAt: weekly.resetsAt,
        })
      } else {
        candidates.push({
          email,
          isCrossAccount: true,
          dueNow: false,
          runAt: targetAt,
          reason: isUnstarted ? 'unstarted' : 'expired',
          resetsAt: weekly.resetsAt,
        })
      }
    } else if (weekly.resetsAt && weekly.resetsAt > now) {
      candidates.push({
        email,
        isCrossAccount: true,
        dueNow: false,
        runAt: Math.max(switchReadyAt, weekly.resetsAt + afterResetDelayMs),
        reason: 'scheduled',
        resetsAt: weekly.resetsAt,
      })
    }
  }

  if (!candidates.length) return null
  candidates.sort((a, b) => {
    if (a.runAt !== b.runAt) return a.runAt - b.runAt
    // Tie-break in favor of active account (no switch)
    if (a.isCrossAccount !== b.isCrossAccount) return a.isCrossAccount ? 1 : -1
    return a.email.localeCompare(b.email)
  })
  return candidates[0]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function readStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

function parseResetMs(raw: unknown): number | null {
  const s = readStr(raw)
  if (!s) return null
  const ms = Date.parse(s)
  // Ignore epoch-zero sentinel ("1970-01-01T00:00:00Z") when window is full/unstarted
  if (!Number.isFinite(ms) || ms <= 86_400_000) return null
  return ms
}

/**
 * Parses the official JSON envelope from `agy -p /usage --output-format json`.
 */
export function parseAgyUsageEnvelope(value: unknown): AgyQuotaReading | null {
  if (!isRecord(value) || readStr(value.status) !== 'SUCCESS') return null
  const cmd = value.command
  if (!isRecord(cmd) || readStr(cmd.name) !== 'usage') return null
  const data = cmd.data
  if (!isRecord(data) || !Array.isArray(data.groups)) return null

  const groups: AgyQuotaGroup[] = []
  for (const rawGroup of data.groups) {
    if (!isRecord(rawGroup)) continue
    const groupName = readStr(rawGroup.name)
    if (!groupName) continue
    const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : []
    const buckets: AgyQuotaBucket[] = []

    for (const raw of rawBuckets) {
      if (!isRecord(raw) || raw.disabled === true) continue
      const id = readStr(raw.id)
      const frac = raw.remaining_fraction
      if (!id || typeof frac !== 'number' || !Number.isFinite(frac)) continue

      const clamped = Math.max(0, Math.min(1, frac))
      const remainingPercent = Math.round(clamped * 100)
      const usedPercent = Math.max(0, Math.min(100, 100 - remainingPercent))
      const name = readStr(raw.name) || id
      const win = readStr(raw.window) || ''
      const desc = readStr(raw.description) || undefined

      const bucket: AgyQuotaBucket = {
        id,
        group: groupName,
        name,
        window: win,
        remainingPercent,
        usedPercent,
        resetsAt: parseResetMs(raw.reset_time),
      }
      if (desc) bucket.description = desc
      buckets.push(bucket)
    }

    if (buckets.length > 0) {
      const gDesc = readStr(rawGroup.description) || undefined
      const g: AgyQuotaGroup = { name: groupName, buckets }
      if (gDesc) g.description = gDesc
      groups.push(g)
    }
  }

  if (data.groups.length > 0 && groups.length === 0) return null
  const desc = readStr(data.description) || undefined
  return desc ? { description: desc, groups } : { groups }
}

export function parseAgyUsageStdout(stdout: string): AgyQuotaReading | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = parseAgyUsageEnvelope(JSON.parse(trimmed))
      if (parsed) return parsed
    } catch {
      // Ignore non-JSON log lines
    }
  }
  return null
}

export function parseAgyErrorStdout(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const obj = JSON.parse(trimmed)
      if (isRecord(obj) && readStr(obj.status) === 'ERROR') {
        return readStr(obj.error) || readStr(obj.response) || 'Antigravity CLI returned an error'
      }
    } catch {
      // Ignore
    }
  }
  return null
}

export function toProfileQuotaCache(reading: AgyQuotaReading, updatedAt = Date.now()): AgyProfileQuotaCache {
  const buckets: AgyProfileQuotaBucket[] = []
  for (const g of reading.groups) {
    for (const b of g.buckets) {
      buckets.push({
        id: b.id,
        group: g.name,
        window: b.window,
        remainingPercent: b.remainingPercent,
        usedPercent: b.usedPercent,
        resetsAt: b.resetsAt,
      })
    }
  }
  return { buckets, updatedAt }
}

export function summarizeAgyQuota(reading: AgyQuotaReading | null): string {
  if (!reading || !reading.groups.length) return ''
  const parts: string[] = []
  for (const g of reading.groups) {
    const shortGroup = g.name.replace(/\s+models?$/i, '')
    for (const b of g.buckets) {
      const win = b.window === 'weekly' ? '7d' : b.window === '5h' ? '5h' : b.window || b.name
      parts.push(`${shortGroup} ${win} ${b.remainingPercent}%`)
    }
  }
  return parts.join(' · ')
}

/**
 * Compact status-bar label showing the tightest remaining quota across groups
 * for the 5h and 7d windows (e.g. "AG 5h 84% · 7d 55%").
 */
export function statusBarQuotaText(reading: AgyQuotaReading | null, error?: string | null): string {
  if (!reading || !reading.groups.length) {
    return error ? 'AG !' : 'AG ...'
  }
  let min5h: number | null = null
  let min7d: number | null = null
  let minAny: number | null = null

  for (const g of reading.groups) {
    for (const b of g.buckets) {
      if (minAny === null || b.remainingPercent < minAny) minAny = b.remainingPercent
      if (b.window === '5h' && (min5h === null || b.remainingPercent < min5h)) min5h = b.remainingPercent
      if (b.window === 'weekly' && (min7d === null || b.remainingPercent < min7d)) min7d = b.remainingPercent
    }
  }

  const parts: string[] = []
  if (min5h !== null) parts.push(`5h ${min5h}%`)
  if (min7d !== null) parts.push(`7d ${min7d}%`)
  if (parts.length > 0) return `AG ${parts.join(' · ')}`
  return minAny !== null ? `AG ${minAny}%` : 'AG ...'
}

export function statusBarQuotaTone(reading: AgyQuotaReading | null): 'neutral' | 'warning' | 'danger' {
  if (!reading || !reading.groups.length) return 'neutral'
  let maxUsed = 0
  for (const g of reading.groups) {
    for (const b of g.buckets) {
      if (b.usedPercent > maxUsed) maxUsed = b.usedPercent
    }
  }
  if (maxUsed >= 90) return 'danger'
  if (maxUsed >= 75) return 'warning'
  return 'neutral'
}

export type AgyQuotaQueryResult = { ok: true; reading: AgyQuotaReading } | { ok: false; error: string }

function runAgyQuotaOnce(agyPath: string): Promise<AgyQuotaQueryResult> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(agyPath || 'agy', USAGE_ARGS, {
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({ ok: false, error: `无法启动 agy: ${err instanceof Error ? err.message : String(err)}` })
      return
    }

    let settled = false
    let stdout = ''
    let stderr = ''
    let bytes = 0

    const finish = (res: AgyQuotaQueryResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(res)
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish({ ok: false, error: '查询 agy 额度超时 (30s)' })
    }, RUN_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        finish({ ok: false, error: `未找到命令 "${agyPath || 'agy'}"，可在插件设置中配置 agyPath` })
      } else {
        finish({ ok: false, error: `启动 agy 失败: ${err.message}` })
      }
    })

    child.on('close', (code) => {
      const parsed = parseAgyUsageStdout(stdout)
      if (parsed) {
        finish({ ok: true, reading: parsed })
        return
      }
      const cliErr = parseAgyErrorStdout(stdout)
      if (cliErr) {
        finish({ ok: false, error: cliErr })
        return
      }
      const tail = stderr.trim().split(/\r?\n/).pop() || ''
      finish({
        ok: false,
        error: tail || `agy 退出码 ${code ?? 'unknown'}，未返回有效额度数据`,
      })
    })
  })
}

/**
 * Runs the official compliant `agy -p /usage --output-format json --print-timeout 20s` command.
 * Automatically retries once after a brief delay on transient proxy/network errors (e.g. EOF).
 */
export async function fetchAgyQuota(agyPath = 'agy'): Promise<AgyQuotaQueryResult> {
  const first = await runAgyQuotaOnce(agyPath)
  if (first.ok || !isTransientAgyNetworkError(first.error)) {
    return first
  }
  await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
  return runAgyQuotaOnce(agyPath)
}

export interface AgyWakeupExecResult {
  ok: boolean
  modelUsed: string
  error?: string
}

function getEmptyWakeupCwd(): string {
  const dir = path.join(os.tmpdir(), 'orca-usage-wakeup-cwd')
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch {
    // Fallback to tmpdir itself
    return os.tmpdir()
  }
  return dir
}

function parseAgyWakeupStdout(stdout: string): { ok: boolean; error?: string } {
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const obj = JSON.parse(trimmed)
      if (!isRecord(obj)) continue
      const st = readStr(obj.status)
      if (st === 'SUCCESS') return { ok: true }
      if (st === 'ERROR') {
        return { ok: false, error: readStr(obj.error) || readStr(obj.response) || 'Antigravity CLI returned an error' }
      }
    } catch {
      // Ignore non-JSON lines
    }
  }
  return { ok: false }
}

function runAgyWakeupOnce(agyPath: string, model: string): Promise<AgyWakeupExecResult> {
  return new Promise((resolve) => {
    const args = ['-p', 'Reply OK']
    const trimmedModel = model.trim()
    if (trimmedModel) {
      args.push('--model', trimmedModel)
      if (!/-(?:low|medium|high|xhigh|max)$/i.test(trimmedModel)) {
        args.push('--effort', 'low')
      }
    } else {
      args.push('--effort', 'low')
    }
    args.push('--disable-slash-commands', '--output-format', 'json', '--print-timeout', '30s')

    let child
    try {
      child = spawn(agyPath || 'agy', args, {
        cwd: getEmptyWakeupCwd(),
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({
        ok: false,
        modelUsed: model || 'default',
        error: `无法启动 agy: ${err instanceof Error ? err.message : String(err)}`,
      })
      return
    }

    let settled = false
    let stdout = ''
    let stderr = ''
    let bytes = 0

    const finish = (res: AgyWakeupExecResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(res)
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish({ ok: false, modelUsed: model || 'default', error: '7d 唤醒请求超时 (45s)' })
    }, WAKEUP_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8')
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        finish({ ok: false, modelUsed: model || 'default', error: `未找到命令 "${agyPath || 'agy'}"` })
      } else {
        finish({ ok: false, modelUsed: model || 'default', error: `启动 agy 失败: ${err.message}` })
      }
    })

    child.on('close', (code) => {
      const parsed = parseAgyWakeupStdout(stdout)
      if (parsed.ok) {
        finish({ ok: true, modelUsed: model || 'default' })
        return
      }
      if (parsed.error) {
        finish({ ok: false, modelUsed: model || 'default', error: parsed.error })
        return
      }
      if (code === 0) {
        finish({ ok: true, modelUsed: model || 'default' })
        return
      }
      const tail = stderr.trim().split(/\r?\n/).pop() || ''
      finish({
        ok: false,
        modelUsed: model || 'default',
        error: tail || `agy 唤醒退出码 ${code ?? 'unknown'}`,
      })
    })
  })
}

/**
 * Sends a single minimal prompt via the official `agy` CLI in an empty temp directory
 * using the lightest Gemini model (`--effort none --disable-slash-commands`) to start the next 7d cycle.
 */
export async function wakeAgyWeeklyCycle(
  agyPath = 'agy',
  model = DEFAULT_WAKEUP_MODEL,
): Promise<AgyWakeupExecResult> {
  const targetModel = (model || DEFAULT_WAKEUP_MODEL).trim()
  let res = await runAgyWakeupOnce(agyPath, targetModel)
  if (!res.ok && res.error && isTransientAgyNetworkError(res.error)) {
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
    res = await runAgyWakeupOnce(agyPath, targetModel)
  }
  if (!res.ok && targetModel && res.error && UNKNOWN_MODEL_ERROR_RE.test(res.error)) {
    // Graceful fallback if the configured model ID is ever renamed/retired
    res = await runAgyWakeupOnce(agyPath, '')
  }
  return res
}
