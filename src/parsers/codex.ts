import path from 'node:path'
import { forEachFileLine, forEachStringLine } from './line-reader.ts'
import {
  agentDisplayName,
  hasNonZeroUsage,
  normalizeProvider,
  parseTimestampMs,
  safeNum,
  type ParsedCall,
} from './types.ts'

interface CodexTokenUsage {
  input_tokens?: number
  cached_input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

interface CodexRawLine {
  timestamp?: string | number
  type?: string
  payload?: {
    type?: string
    id?: string
    cwd?: string
    model?: string
    model_provider?: string
    effort?: string
    reasoning_effort?: string
    response_id?: string
    turn_id?: string
    info?: {
      last_token_usage?: CodexTokenUsage
      total_token_usage?: CodexTokenUsage
    }
    usage?: CodexTokenUsage
    latest_token_usage_record?: {
      response_id?: string
      turn_id?: string
      usage?: CodexTokenUsage
    }
  }
}

function normalizeCodexTokens(u: CodexTokenUsage) {
  const rawIn = safeNum(u.input_tokens)
  const cached = safeNum(u.cached_input_tokens) || safeNum(u.cache_read_input_tokens)
  // Codex's input_tokens includes cached_input_tokens
  const uncachedIn = Math.max(0, rawIn - cached)
  const out = safeNum(u.output_tokens)
  const cacheWrite = safeNum(u.cache_creation_input_tokens)
  const reasoning = safeNum(u.reasoning_output_tokens)
  return { in: uncachedIn, out, cache_read: cached, cache_write: cacheWrite, reasoning }
}

function createCodexLineCollector(filePath: string) {
  const calls: ParsedCall[] = []
  const seenResponseIds = new Set<string>()

  let sessionId = path.basename(filePath, '.jsonl')
  let cwd = ''
  let providerRaw = ''
  let currentModel = ''
  let currentEffort = ''
  let lastTurnStartTs = 0

  let prevTotalKey = ''
  let prevTotal: { in: number; out: number; cache_read: number; cache_write: number; reasoning: number } | null = null
  let seq = 0

  const onLine = (rawLine: string) => {
    if (!rawLine) return
    const interesting =
      rawLine.includes('"session_meta"') ||
      rawLine.includes('"turn_context"') ||
      rawLine.includes('"token_count"') ||
      rawLine.includes('"response_usage"') ||
      rawLine.includes('"task_started"') ||
      rawLine.includes('"latest_token_usage_record"')
    if (!interesting) return
    const line = rawLine.trim()
    if (!line) return

    let obj: CodexRawLine
    try {
      obj = JSON.parse(line) as CodexRawLine
    } catch {
      return
    }

    const ts = parseTimestampMs(obj.timestamp)
    const p = obj.payload

    if (obj.type === 'session_meta' && p) {
      if (p.id) sessionId = p.id
      if (p.cwd) cwd = p.cwd
      if (p.model_provider) providerRaw = p.model_provider
      if (p.model) currentModel = p.model
      return
    }

    if (obj.type === 'turn_context' && p) {
      if (p.model) currentModel = p.model
      if (p.cwd) cwd = p.cwd
      const eff = p.effort || p.reasoning_effort
      if (eff) currentEffort = eff
      if (ts > 0) lastTurnStartTs = ts
      return
    }

    if (obj.type === 'event_msg' && p?.type === 'task_started') {
      if (ts > 0) lastTurnStartTs = ts
      return
    }

    if ((obj.type === 'response_usage' || p?.type === 'response_usage') && (p?.usage || p?.latest_token_usage_record?.usage)) {
      const rec = p?.latest_token_usage_record
      const u = rec?.usage || p?.usage
      if (!u) return
      const rid = (rec?.response_id || p?.response_id || '').trim()
      if (rid && seenResponseIds.has(rid)) return
      if (rid) seenResponseIds.add(rid)

      const tok = normalizeCodexTokens(u)
      if (!hasNonZeroUsage({ ...tok, failed: false })) return
      const callTs = ts > 0 ? ts : Date.now()
      const ms = lastTurnStartTs > 0 && callTs > lastTurnStartTs && callTs - lastTurnStartTs <= 600_000 ? callTs - lastTurnStartTs : 0
      const model = currentModel || 'codex'
      const prov = normalizeProvider(providerRaw || 'openai')

      calls.push({
        id: rid ? `codex:${sessionId}:${rid}` : `codex:${sessionId}:ru:${seq++}`,
        t: new Date(callTs).toISOString(),
        ts: callTs,
        agent: 'codex',
        agentName: agentDisplayName('codex'),
        provider: prov.id,
        providerName: prov.name,
        req: model,
        model,
        served: model,
        effort: currentEffort || undefined,
        ...tok,
        ms,
        approx_ms: ms > 0 ? true : undefined,
        ttft_ms: 0,
        status: 0,
        failed: false,
        session: sessionId,
        rid: rid || undefined,
        cwd: cwd || undefined,
        sourceFile: filePath,
      })
      return
    }

    if (obj.type === 'event_msg' && p?.type === 'token_count' && p.info) {
      const totRaw = p.info.total_token_usage
      const lastRaw = p.info.last_token_usage

      if (totRaw) {
        const totKey = `${totRaw.input_tokens || 0}:${totRaw.cached_input_tokens || 0}:${totRaw.output_tokens || 0}:${totRaw.reasoning_output_tokens || 0}`
        if (totKey === prevTotalKey) return
        prevTotalKey = totKey
      }

      let tok: { in: number; out: number; cache_read: number; cache_write: number; reasoning: number } | null = null
      if (totRaw && prevTotal) {
        const curTot = normalizeCodexTokens(totRaw)
        const dIn = curTot.in - prevTotal.in
        const dOut = curTot.out - prevTotal.out
        const dCr = curTot.cache_read - prevTotal.cache_read
        const dCw = curTot.cache_write - prevTotal.cache_write
        const dReas = curTot.reasoning - prevTotal.reasoning
        if (dIn >= 0 && dOut >= 0 && dCr >= 0 && dCw >= 0) {
          tok = { in: dIn, out: dOut, cache_read: dCr, cache_write: dCw, reasoning: Math.max(0, dReas) }
        }
        prevTotal = curTot
      } else if (totRaw) {
        prevTotal = normalizeCodexTokens(totRaw)
      }

      if (!tok && lastRaw) {
        tok = normalizeCodexTokens(lastRaw)
      } else if (!tok && prevTotal) {
        tok = prevTotal
      }

      if (!tok || !hasNonZeroUsage({ ...tok, failed: false })) return
      const callTs = ts > 0 ? ts : Date.now()
      const ms = lastTurnStartTs > 0 && callTs > lastTurnStartTs && callTs - lastTurnStartTs <= 600_000 ? callTs - lastTurnStartTs : 0
      const model = currentModel || 'codex'
      const prov = normalizeProvider(providerRaw || 'openai')

      calls.push({
        id: `codex:${sessionId}:tc:${seq++}:${callTs}`,
        t: new Date(callTs).toISOString(),
        ts: callTs,
        agent: 'codex',
        agentName: agentDisplayName('codex'),
        provider: prov.id,
        providerName: prov.name,
        req: model,
        model,
        served: model,
        effort: currentEffort || undefined,
        ...tok,
        ms,
        approx_ms: ms > 0 ? true : undefined,
        ttft_ms: 0,
        status: 0,
        failed: false,
        session: sessionId,
        cwd: cwd || undefined,
        sourceFile: filePath,
      })
    }
  }

  return { calls, onLine }
}

/**
 * Parses a Codex rollout JSONL file (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`).
 *
 * Handles both:
 * 1. `event_msg` with `payload.type === "token_count"` (deduplicating repeated cumulative snapshots
 *    and preferring `last_token_usage` or computing delta from `total_token_usage`).
 * 2. Newer `response_usage` / compaction records with explicit `response_id`.
 */
export function parseCodexJsonl(content: string, filePath: string): ParsedCall[] {
  const { calls, onLine } = createCodexLineCollector(filePath)
  forEachStringLine(content, onLine)
  return calls
}

export function readCodexFile(filePath: string): ParsedCall[] {
  try {
    const { calls, onLine } = createCodexLineCollector(filePath)
    forEachFileLine(filePath, onLine)
    return calls
  } catch {
    return []
  }
}
