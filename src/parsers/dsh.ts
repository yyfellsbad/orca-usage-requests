import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  agentDisplayName,
  hasNonZeroUsage,
  normalizeProvider,
  parseTimestampMs,
  safeNum,
  type ParsedCall,
} from './types.ts'

interface DshHeader {
  type?: string
  id?: string
  version?: number
  isSeeded?: boolean
  is_seeded?: boolean
  seedLength?: number
  seed_length?: number
  delegationDepth?: number
  parentSession?: string
  cwd?: string
}

interface DshStreamEntry {
  type?: string
  time?: number
  time0?: number
}

interface DshEvent {
  type?: string
  seq?: number
  time?: number | string
  data?: {
    inherited?: boolean
    usage?: {
      inputTokens?: number
      outputTokens?: number
      cacheReadTokens?: number
      cacheWriteTokens?: number
      reasoningTokens?: number
      // Legacy fallback keys
      input?: number
      output?: number
      cache_read?: number
      cache_write?: number
      reasoning?: number
    }
    stream?: DshStreamEntry[]
    message?: {
      id?: string
      source?: {
        model?: string
        provider?: string
        replayState?: {
          response?: {
            model?: string
            responseModel?: string
            responseId?: string
            provider?: string
          }
        }
        replay_state?: {
          response?: {
            model?: string
            response_model?: string
            provider?: string
          }
        }
      }
    }
  }
}

const ZSTD_MAGIC = 0xfd2fb528

/**
 * Decompresses concatenated multi-frame zstd files written by DeepSeek Harness
 * (`session.v4.jsonl.zstd`). Node's single-call `zlib.zstdDecompressSync` stops
 * after frame 1, so we explicitly split on zstd frame magic `0xFD2FB528` and
 * extend across any rare in-payload magic collisions.
 */
export function decompressZstdFrames(buf: Buffer): string {
  const fn = (zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer }).zstdDecompressSync
  if (typeof fn !== 'function' || buf.length < 4) return ''

  const offsets: number[] = []
  for (let i = 0; i <= buf.length - 4; i++) {
    if (buf.readUInt32LE(i) === ZSTD_MAGIC) {
      offsets.push(i)
    }
  }
  if (!offsets.length) return ''

  const chunks: Buffer[] = []
  for (let k = 0; k < offsets.length; k++) {
    const start = offsets[k]
    let decompressed: Buffer | null = null
    let nextK = k

    // Try up to 4 subsequent magic boundaries in case 0xFD2FB528 occurs inside compressed payload
    const maxJ = Math.min(offsets.length, k + 5)
    for (let j = k + 1; j <= maxJ; j++) {
      const end = j < offsets.length ? offsets[j] : buf.length
      try {
        decompressed = fn(buf.subarray(start, end))
        nextK = j - 1
        break
      } catch {
        // Keep extending frame boundary
      }
    }

    if (decompressed) {
      chunks.push(decompressed)
      k = nextK
    }
  }

  return Buffer.concat(chunks).toString('utf8')
}

function firstStreamTime(stream?: DshStreamEntry[]): number {
  if (!Array.isArray(stream) || !stream.length) return 0
  for (const item of stream) {
    const t = safeNum(item?.time) || safeNum(item?.time0)
    if (t > 0) return t
  }
  return 0
}

/**
 * Parses a DeepSeek Harness (`dsh`) session JSONL string (`~/.dsh/sessions/.../session(.vN).jsonl(.zstd)`).
 * Respects `session/end-seed` (v2+) and `seedLength` (v1) so forked sessions never double-count.
 */
export function parseDshJsonl(content: string, filePath: string): ParsedCall[] {
  let calls: ParsedCall[] = []
  let header: DshHeader | null = null
  let sessionId = path.basename(path.dirname(filePath)) || path.basename(filePath)
  let lastTriggerTs = 0

  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue

    if (!header) {
      try {
        const h = JSON.parse(line) as DshHeader
        if (h.type !== 'session') return []
        header = h
        if (h.id) sessionId = h.id
      } catch {
        return []
      }
      continue
    }

    const isAssistant = line.includes('"assistant/message"')
    const isEndSeed = line.includes('"session/end-seed"')
    const isTrigger = line.includes('"user/message"') || line.includes('"tool/result"') || line.includes('"turn/start"')
    if (!isAssistant && !isEndSeed && !isTrigger) {
      continue
    }

    let ev: DshEvent
    try {
      ev = JSON.parse(line) as DshEvent
    } catch {
      continue
    }

    const ts = parseTimestampMs(ev.time)

    if (ev.type === 'user/message' || ev.type === 'tool/result' || ev.type === 'turn/start') {
      if (ts > 0) lastTriggerTs = ts
      continue
    }

    const isSeeded = Boolean(header.isSeeded ?? header.is_seeded)
    const seedLength = header.seedLength ?? header.seed_length

    if (ev.type === 'session/end-seed') {
      if (ev.data?.inherited && (header.version || 0) >= 2 && isSeeded) {
        calls = []
      }
      continue
    }

    if (ev.type !== 'assistant/message') continue
    if ((header.version || 0) < 2 && typeof ev.seq === 'number' && typeof seedLength === 'number' && ev.seq < seedLength) {
      continue
    }

    const u = ev.data?.usage
    if (!u || ts <= 0) continue

    const src = ev.data?.message?.source
    const reqModel = (src?.model || '').trim()
    const resp = src?.replayState?.response
    const legacyResp = src?.replay_state?.response
    const respModel = (resp?.responseModel || resp?.model || legacyResp?.response_model || legacyResp?.model || '').trim()
    const served = respModel || reqModel || 'deepseek'
    const swapped = Boolean(respModel && reqModel && respModel !== reqModel)
    const provRaw = src?.provider || resp?.provider || legacyResp?.provider || 'deepseek'
    const prov = normalizeProvider(provRaw)

    const input = safeNum(u.inputTokens ?? u.input)
    const output = safeNum(u.outputTokens ?? u.output)
    const cacheRead = safeNum(u.cacheReadTokens ?? u.cache_read)
    const cacheWrite = safeNum(u.cacheWriteTokens ?? u.cache_write)
    const reasoning = safeNum(u.reasoningTokens ?? u.reasoning)

    if (!hasNonZeroUsage({ in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite, failed: false })) {
      continue
    }

    // Timing: derive duration & TTFT from trigger timestamp and stream chunk start when available
    const streamStart = firstStreamTime(ev.data?.stream)
    let ms = 0
    let ttftMs = 0
    let approxMs = false

    if (lastTriggerTs > 0 && ts > lastTriggerTs && ts - lastTriggerTs <= 600_000) {
      ms = ts - lastTriggerTs
      approxMs = true
      if (streamStart >= lastTriggerTs && streamStart <= ts) {
        ttftMs = Math.max(1, streamStart - lastTriggerTs)
      }
    } else if (streamStart > 0 && ts > streamStart && ts - streamStart <= 600_000) {
      // Only stream-tail duration known (no pre-stream wait)
      ms = ts - streamStart
      approxMs = true
    }

    lastTriggerTs = ts

    const rid = resp?.responseId || ev.data?.message?.id || undefined
    const subagent = (header.delegationDepth || 0) > 0 || Boolean(header.parentSession)

    calls.push({
      id: `dsh:${sessionId}:${ev.seq ?? i}:${ts}`,
      t: new Date(ts).toISOString(),
      ts,
      agent: 'dsh',
      agentName: agentDisplayName('dsh'),
      provider: prov.id,
      providerName: prov.name,
      req: reqModel || served,
      model: reqModel || served,
      served,
      swapped: swapped || undefined,
      in: input,
      out: output,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      reasoning,
      ms,
      approx_ms: approxMs || undefined,
      ttft_ms: ttftMs,
      status: 0,
      failed: false,
      session: sessionId,
      rid,
      cwd: header.cwd || undefined,
      sourceFile: filePath,
      subagent: subagent || undefined,
    })
  }

  return calls
}

export function readDshFile(filePath: string): ParsedCall[] {
  try {
    if (filePath.endsWith('.zstd') || filePath.endsWith('.zst')) {
      const buf = fs.readFileSync(filePath)
      const text = decompressZstdFrames(buf)
      if (!text) return []
      return parseDshJsonl(text, filePath)
    }
    const text = fs.readFileSync(filePath, 'utf8')
    return parseDshJsonl(text, filePath)
  } catch {
    return []
  }
}
