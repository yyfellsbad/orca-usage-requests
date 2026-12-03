import { spawn } from 'node:child_process'
import type {
  AgyProfileQuotaBucket,
  AgyProfileQuotaCache,
  AgyQuotaBucket,
  AgyQuotaGroup,
  AgyQuotaReading,
} from '../protocol.ts'

const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s']
const RUN_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 512 * 1024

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

/**
 * Runs the official compliant `agy -p /usage --output-format json --print-timeout 20s` command.
 */
export function fetchAgyQuota(agyPath = 'agy'): Promise<AgyQuotaQueryResult> {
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
