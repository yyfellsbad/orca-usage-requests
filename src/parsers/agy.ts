import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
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

export function agyConversationDbPath(transcriptPath: string): string {
  // <root>/brain/<convId>/.system_generated/logs/transcript*.jsonl -> <root>/conversations/<convId>.db
  const logsDir = path.dirname(transcriptPath)
  const sysGenDir = path.dirname(logsDir)
  const convDir = path.dirname(sysGenDir)
  const brainDir = path.dirname(convDir)
  const rootDir = path.dirname(brainDir)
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

/**
 * Parses an Antigravity CLI (`agy`) transcript JSONL file, optionally enriched with
 * `conversations/<id>.db` timing and model metadata.
 */
export function parseAgyJsonl(
  content: string,
  filePath: string,
  stepMeta?: Map<number, AgyStepMeta>,
): ParsedCall[] {
  const calls: ParsedCall[] = []
  const logsDir = path.dirname(filePath)
  const convId = path.basename(path.dirname(path.dirname(logsDir))) || path.basename(filePath, '.jsonl')

  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || !line.includes('"MODEL"')) continue

    let obj: AgyTranscriptLine
    try {
      obj = JSON.parse(line) as AgyTranscriptLine
    } catch {
      continue
    }

    if (obj.source !== 'MODEL') continue
    if (obj.input_tokens == null && obj.output_tokens == null && !obj.error) continue

    const ts = parseTimestampMs(obj.created_at)
    if (ts <= 0) continue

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
      continue
    }

    const ms = safeNum(obj.duration_ms) || safeNum(meta?.ms)
    const ttft = safeNum(obj.ttft_ms) || safeNum(meta?.ttftMs)
    const prov = normalizeProvider(model.startsWith('gemini') ? 'google' : undefined)

    calls.push({
      id: `agy:${convId}:step:${stepIdx}`,
      t: new Date(ts).toISOString(),
      ts,
      agent: 'agy',
      agentName: agentDisplayName('agy'),
      provider: prov.id,
      providerName: prov.name,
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

  return calls
}

export function readAgyFile(filePath: string): ParsedCall[] {
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    const dbPath = agyConversationDbPath(filePath)
    const meta = readAgyDbSteps(dbPath)
    return parseAgyJsonl(content, filePath, meta)
  } catch {
    return []
  }
}
