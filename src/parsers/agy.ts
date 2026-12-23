import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { forEachFileLine, forEachStringLine } from './line-reader.ts'
import {
  agentDisplayName,
  hasNonZeroUsage,
  normalizeProvider,
  parseTimestampMs,
  safeNum,
  type ParsedCall,
} from './types.ts'

interface AgyTranscriptLine {
  step_index?: number
  source?: string
  type?: string
  status?: string
  created_at?: string | number
  model?: string
  input_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  output_tokens?: number
  reasoning_tokens?: number
  duration_ms?: number
  ttft_ms?: number
  error?: string
}

interface AgyStepMeta {
  model?: string
  ms?: number
  ttftMs?: number
}

// --- Minimal protobuf wire walker (for optional conversations/<id>.db enrichment) ---

function pbWalk(buf: Uint8Array, onField: (fieldNum: number, varint: number, bytes: Uint8Array | null) => void): void {
  let i = 0
  const len = buf.length
  while (i < len) {
    // Read tag varint
    let tag = 0
    let shift = 0
    while (i < len && shift < 35) {
      const b = buf[i++]
      tag += (b & 0x7f) * 2 ** shift
      if ((b & 0x80) === 0) break
      shift += 7
    }
    const wire = tag & 7
    const fieldNum = Math.floor(tag / 8)
    if (fieldNum <= 0) return

    if (wire === 0) {
      // varint
      let val = 0
      let s = 0
      while (i < len && s < 64) {
        const b = buf[i++]
        if (s < 53) val += (b & 0x7f) * 2 ** s
        if ((b & 0x80) === 0) break
        s += 7
      }
      onField(fieldNum, val, null)
    } else if (wire === 1) {
      if (i + 8 > len) return
      i += 8
    } else if (wire === 2) {
      let n = 0
      let s = 0
      while (i < len && s < 35) {
        const b = buf[i++]
        n += (b & 0x7f) * 2 ** s
        if ((b & 0x80) === 0) break
        s += 7
      }
      if (n < 0 || i + n > len) return
      onField(fieldNum, 0, buf.subarray(i, i + n))
      i += n
    } else if (wire === 5) {
      if (i + 4 > len) return
      i += 4
    } else {
      return
    }
  }
}

function pbReadTimestampMs(buf: Uint8Array): number {
  let seconds = 0
  let nanos = 0
  pbWalk(buf, (num, v, bytes) => {
    if (bytes !== null) return
    if (num === 1) seconds = v
    else if (num === 2) nanos = v
  })
  if (seconds <= 0) return 0
  return seconds * 1000 + Math.round(nanos / 1e6)
}

function pbExtractGenModelAndStep(buf: Uint8Array): { model: string; stepIndex?: number } {
  let model = ''
  let stepIndex: number | undefined
  pbWalk(buf, (num, _v, bytes) => {
    if (num !== 1 || !bytes) return
    pbWalk(bytes, (n, _v2, d) => {
      if (!d) return
      if (n === 19) {
        const s = Buffer.from(d).toString('utf8').trim()
        if (s && /^[\x20-\x7e]+$/.test(s)) model = s
      } else if (n === 20) {
        let key = ''
        let val = ''
        pbWalk(d, (k, _v3, kv) => {
          if (!kv) return
          if (k === 1) key = Buffer.from(kv).toString('utf8')
          else if (k === 2) val = Buffer.from(kv).toString('utf8')
        })
        if (key === 'last_step_index') {
          const parsed = Number.parseInt(val, 10)
          if (Number.isFinite(parsed)) stepIndex = parsed + 1
        }
      }
    })
  })
  return { model, stepIndex }
}

function pbExtractStepMeta(buf: Uint8Array): { genIdx: number; ms: number; ttftMs: number } {
  let genIdx = 0
  let createdMs = 0
  let completedMs = 0
  let firstTokenMs = 0

  pbWalk(buf, (num, _v, bytes) => {
    if (!bytes) return
    if (num === 1) {
      createdMs = pbReadTimestampMs(bytes)
    } else if (num === 6) {
      firstTokenMs = pbReadTimestampMs(bytes)
    } else if (num === 7) {
      completedMs = pbReadTimestampMs(bytes)
    } else if (num === 20) {
      pbWalk(bytes, (n, v2, d2) => {
        if (n === 3 && d2 === null) genIdx = v2
      })
    }
  })

  const ms = createdMs > 0 && completedMs > createdMs && completedMs - createdMs < 3_600_000 ? completedMs - createdMs : 0
  const ttftMs =
    createdMs > 0 && firstTokenMs > createdMs && firstTokenMs - createdMs < 600_000 ? firstTokenMs - createdMs : 0
  return { genIdx, ms, ttftMs }
}

let cachedSqliteMod: { DatabaseSync: new (p: string, opts?: { readOnly?: boolean }) => { prepare(sql: string): { all(): unknown[] }; close(): void } } | null | undefined

function loadNodeSqlite() {
  if (cachedSqliteMod !== undefined) return cachedSqliteMod
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite')
    cachedSqliteMod = mod && typeof mod.DatabaseSync === 'function' ? mod : null
  } catch {
    cachedSqliteMod = null
  }
  return cachedSqliteMod
}

const AGY_AUTH_EMAIL_RE = /applyAuthResult:\s+email=([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g
const AGY_LOG_FILENAME_TS_RE = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/

export interface AgyAuthEvent {
  ts: number
  email: string
}

function parseLogFilenameTs(name: string): number {
  const m = AGY_LOG_FILENAME_TS_RE.exec(name)
  if (!m) return 0
  const [, y, mo, d, h, mi, s] = m
  const ms = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)).getTime()
  return Number.isFinite(ms) ? ms : 0
}

function extractLastEmailFromLogFile(fullPath: string, size: number): string | null {
  try {
    const fd = fs.openSync(fullPath, 'r')
    try {
      // Auth result is typically near the start of each CLI/ACP log, and may re-appear near the tail after refresh
      const headLen = Math.min(size, 16 * 1024)
      const headBuf = Buffer.alloc(headLen)
      fs.readSync(fd, headBuf, 0, headLen, 0)
      let found: string | null = null
      AGY_AUTH_EMAIL_RE.lastIndex = 0
      let m: RegExpExecArray | null
      const headText = headBuf.toString('utf8')
      while ((m = AGY_AUTH_EMAIL_RE.exec(headText)) !== null) {
        found = m[1].trim().toLowerCase()
      }
      if (size > headLen) {
        const tailLen = Math.min(size - headLen, 64 * 1024)
        const tailBuf = Buffer.alloc(tailLen)
        fs.readSync(fd, tailBuf, 0, tailLen, size - tailLen)
        AGY_AUTH_EMAIL_RE.lastIndex = 0
        const tailText = tailBuf.toString('utf8')
        while ((m = AGY_AUTH_EMAIL_RE.exec(tailText)) !== null) {
          found = m[1].trim().toLowerCase()
        }
      }
      return found
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

interface AuthLogFileCache {
  mtimeMs: number
  size: number
  ts: number
  email: string | null
}

const authLogFileCache = new Map<string, AuthLogFileCache>()

/**
 * Builds a chronological auth-identity timeline from `<rootDir>/log/*.log`.
 * Caches each `.log` file's extracted email by `(mtimeMs, size)` so incremental rescans
 * only read newly appended or created logs in < 1ms.
 */
export function readAgyRootAuthTimeline(rootDir: string): AgyAuthEvent[] {
  const logDir = path.join(rootDir, 'log')
  const events: AgyAuthEvent[] = []
  try {
    if (!fs.existsSync(logDir)) return events
    for (const d of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith('.log')) continue
      const full = path.join(logDir, d.name)
      try {
        const st = fs.statSync(full)
        if (st.size === 0) continue
        const prev = authLogFileCache.get(full)
        let email: string | null
        let ts: number
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
          email = prev.email
          ts = prev.ts
        } else {
          email = extractLastEmailFromLogFile(full, st.size)
          ts = parseLogFilenameTs(d.name) || Math.round(st.mtimeMs)
          authLogFileCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, ts, email })
        }
        if (!email) continue
        events.push({ ts, email })
      } catch {
        // Skip unreadable log
      }
    }
  } catch {
    // Ignore missing log dir
  }
  events.sort((a, b) => a.ts - b.ts)
  return events
}

/** Stable compact signature for a root's auth timeline so we only re-attribute when identity changes. */
export function agyAuthTimelineSignature(timeline: readonly AgyAuthEvent[]): string {
  if (!timeline.length) return ''
  const firstEmail = timeline[0].email
  let single = true
  for (let i = 1; i < timeline.length; i++) {
    if (timeline[i].email !== firstEmail) {
      single = false
      break
    }
  }
  if (single) return `1:${firstEmail}`
  const last = timeline[timeline.length - 1]
  return `${timeline.length}:${timeline[0].ts}:${last.ts}:${last.email}`
}

/**
 * Resolves which Antigravity account email owns a call at `callTs` given its root's auth timeline.
 * Single-account roots (such as Orca isolated `agy-sessions/<hash>`) match unambiguously in O(1);
 * multi-account roots binary-search the nearest preceding auth event.
 */
export function resolveAgyAccountAt(timeline: readonly AgyAuthEvent[], callTs: number): string | undefined {
  if (!timeline.length) return undefined
  const firstEmail = timeline[0].email
  let single = true
  for (let i = 1; i < timeline.length; i++) {
    if (timeline[i].email !== firstEmail) {
      single = false
      break
    }
  }
  if (single) return firstEmail

  // Binary search for latest auth event at or shortly after callTs (+2m clock/start slack)
  const target = callTs + 120_000
  let lo = 0
  let hi = timeline.length - 1
  let best = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (timeline[mid].ts <= target) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (best >= 0) return timeline[best].email
  // Slightly before the earliest retained log in this root (within 24h)
  if (timeline[0].ts - callTs <= 86_400_000) return timeline[0].email
  return undefined
}

export function agyRootDirFromTranscript(transcriptPath: string): string {
  // <root>/brain/<convId>/.system_generated/logs/transcript*.jsonl -> <root>
  const logsDir = path.dirname(transcriptPath)
  const sysGenDir = path.dirname(logsDir)
  const convDir = path.dirname(sysGenDir)
  const brainDir = path.dirname(convDir)
  return path.dirname(brainDir)
}

export function agyConversationDbPath(transcriptPath: string): string {
  // <root>/brain/<convId>/.system_generated/logs/transcript*.jsonl -> <root>/conversations/<convId>.db
  const logsDir = path.dirname(transcriptPath)
  const sysGenDir = path.dirname(logsDir)
  const convDir = path.dirname(sysGenDir)
  const rootDir = agyRootDirFromTranscript(transcriptPath)
  return path.join(rootDir, 'conversations', `${path.basename(convDir)}.db`)
}

function readAgyDbSteps(dbPath: string): Map<number, AgyStepMeta> {
  const result = new Map<number, AgyStepMeta>()
  const sqlite = loadNodeSqlite()
  if (!sqlite || !fs.existsSync(dbPath)) return result

  let db: { prepare(sql: string): { all(): unknown[] }; close(): void } | null = null
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    const gens = new Map<number, string>()

    try {
      const genRows = db.prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL').all() as {
        idx: number
        data: Uint8Array
      }[]
      for (const row of genRows) {
        if (!row.data) continue
        const { model, stepIndex } = pbExtractGenModelAndStep(row.data)
        if (!model) continue
        gens.set(Number(row.idx), model)
        if (stepIndex !== undefined) {
          const prev = result.get(stepIndex) || {}
          prev.model = model
          result.set(stepIndex, prev)
        }
      }
    } catch {
      // Table may not exist in older versions
    }

    try {
      const stepRows = db.prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL').all() as {
        idx: number
        metadata: Uint8Array
      }[]
      for (const row of stepRows) {
        if (!row.metadata) continue
        const { genIdx, ms, ttftMs } = pbExtractStepMeta(row.metadata)
        const idx = Number(row.idx)
        const entry = result.get(idx) || {}
        const genModel = gens.get(genIdx)
        if (genModel) entry.model = genModel
        if (ms > 0) entry.ms = ms
        if (ttftMs > 0) entry.ttftMs = ttftMs
        result.set(idx, entry)
      }
    } catch {
      // Ignore missing steps table
    }
  } catch {
    // Gracefully degrade when DB is locked or unreadable
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }

  return result
}

function createAgyLineCollector(
  filePath: string,
  stepMeta?: Map<number, AgyStepMeta>,
  authTimeline?: readonly AgyAuthEvent[],
) {
  const calls: ParsedCall[] = []
  const logsDir = path.dirname(filePath)
  const convId = path.basename(path.dirname(path.dirname(logsDir))) || path.basename(filePath, '.jsonl')

  const onLine = (rawLine: string, i: number) => {
    if (!rawLine || !rawLine.includes('"MODEL"')) return
    const line = rawLine.trim()
    if (!line) return

    let obj: AgyTranscriptLine
    try {
      obj = JSON.parse(line) as AgyTranscriptLine
    } catch {
      return
    }

    if (obj.source !== 'MODEL') return
    if (obj.input_tokens == null && obj.output_tokens == null && !obj.error) return

    const ts = parseTimestampMs(obj.created_at)
    if (ts <= 0) return

    const stepIdx = typeof obj.step_index === 'number' ? obj.step_index : i
    const meta = stepMeta?.get(stepIdx)

    const rawModel = (obj.model || meta?.model || '').trim()
    const model = rawModel || 'antigravity-unknown'
    const input = safeNum(obj.input_tokens)
    const output = safeNum(obj.output_tokens)
    const cacheRead = safeNum(obj.cache_read_tokens)
    const cacheWrite = safeNum(obj.cache_write_tokens)
    const reasoning = safeNum(obj.reasoning_tokens)
    const failed = obj.status === 'ERROR' || obj.status === 'FAILED' || Boolean(obj.error)
    const canceled = obj.status === 'CANCELED' || obj.status === 'CANCELLED'

    if (!hasNonZeroUsage({ in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite, failed })) {
      return
    }

    const ms = safeNum(obj.duration_ms) || safeNum(meta?.ms)
    const ttft = safeNum(obj.ttft_ms) || safeNum(meta?.ttftMs)
    const prov = normalizeProvider(model.startsWith('gemini') ? 'google' : undefined)
    const account = authTimeline?.length ? resolveAgyAccountAt(authTimeline, ts) : undefined

    calls.push({
      id: `agy:${convId}:step:${stepIdx}`,
      t: new Date(ts).toISOString(),
      ts,
      agent: 'agy',
      agentName: agentDisplayName('agy'),
      provider: prov.id,
      providerName: prov.name,
      account,
      req: model,
      model,
      served: model,
      in: input,
      out: output,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      reasoning,
      ms,
      ttft_ms: ttft,
      status: failed ? 500 : 0,
      failed,
      canceled: canceled || undefined,
      err: obj.error || undefined,
      session: convId,
      sourceFile: filePath,
    })
  }

  return { calls, onLine }
}

/**
 * Parses an Antigravity CLI (`agy`) transcript JSONL string, optionally enriched with
 * `conversations/<id>.db` timing and model metadata.
 */
export function parseAgyJsonl(
  content: string,
  filePath: string,
  stepMeta?: Map<number, AgyStepMeta>,
  authTimeline?: readonly AgyAuthEvent[],
): ParsedCall[] {
  const { calls, onLine } = createAgyLineCollector(filePath, stepMeta, authTimeline)
  forEachStringLine(content, onLine)
  return calls
}

export function readAgyFile(filePath: string, authTimeline?: readonly AgyAuthEvent[]): ParsedCall[] {
  try {
    const dbPath = agyConversationDbPath(filePath)
    const meta = readAgyDbSteps(dbPath)
    const timeline = authTimeline ?? readAgyRootAuthTimeline(agyRootDirFromTranscript(filePath))
    const { calls, onLine } = createAgyLineCollector(filePath, meta, timeline)
    forEachFileLine(filePath, onLine)
    return calls
  } catch {
    return []
  }
}
