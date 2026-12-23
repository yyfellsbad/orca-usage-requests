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

interface ClaudeRawLine {
  type?: string
  timestamp?: string | number
  sessionId?: string
  cwd?: string
  requestId?: string
  requestRef?: string
  isSidechain?: boolean
  isApiErrorMessage?: boolean
  thinkingDurationMs?: number
  message?: {
    id?: string
    role?: string
    model?: string
    stop_reason?: string | null
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
      service_tier?: string
      output_tokens_details?: {
        thinking_tokens?: number
        reasoning_tokens?: number
      }
      cache_creation?: {
        ephemeral_5m_input_tokens?: number
        ephemeral_1h_input_tokens?: number
      }
    }
    content?: unknown
  }
}

interface PendingEntry {
  key: string
  call: ParsedCall
}

function createClaudeLineCollector(filePath: string) {
  const sessionFallback = path.basename(filePath, '.jsonl')
  const isSubagent = filePath.includes(`${path.sep}subagents${path.sep}`) || filePath.includes('/subagents/')
  const byKey = new Map<string, PendingEntry>()
  const anonymous: ParsedCall[] = []

  let lastUserTs = 0
  let sessionId = sessionFallback
  let lastCwd = ''
  let anonIdx = 0

  const onLine = (rawLine: string, i: number) => {
    if (!rawLine) return
    // Fast pre-filter before trim & JSON.parse
    const hasUsage = rawLine.includes('"usage"')
    const isUser = rawLine.includes('"role":"user"') || rawLine.includes('"type":"user"')
    if (!hasUsage && !isUser && !rawLine.includes('"sessionId"')) return
    const line = rawLine.trim()
    if (!line) return

    let obj: ClaudeRawLine
    try {
      obj = JSON.parse(line) as ClaudeRawLine
    } catch {
      return
    }

    if (obj.sessionId && typeof obj.sessionId === 'string') {
      sessionId = obj.sessionId
    }
    if (obj.cwd && typeof obj.cwd === 'string') {
      lastCwd = obj.cwd
    }

    const ts = parseTimestampMs(obj.timestamp)
    if (obj.type === 'user' || obj.message?.role === 'user') {
      if (ts > 0) lastUserTs = ts
      return
    }

    const msg = obj.message
    if (!msg || msg.role !== 'assistant' || !msg.usage) return

    const u = msg.usage
    const model = (msg.model || '').trim()
    if (!model || model === '<synthetic>') return

    const input = safeNum(u.input_tokens)
    const output = safeNum(u.output_tokens)
    const cacheRead = safeNum(u.cache_read_input_tokens)
    const cacheWrite = safeNum(u.cache_creation_input_tokens)
    const cache5m = safeNum(u.cache_creation?.ephemeral_5m_input_tokens)
    const cache1h = safeNum(u.cache_creation?.ephemeral_1h_input_tokens)
    const reasoning = safeNum(u.output_tokens_details?.thinking_tokens) || safeNum(u.output_tokens_details?.reasoning_tokens)

    const failed = Boolean(obj.isApiErrorMessage)
    if (!hasNonZeroUsage({ in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite, failed })) {
      return
    }

    const callTs = ts > 0 ? ts : Date.now()
    const rid = (obj.requestId || obj.requestRef || '').trim()
    const msgId = (msg.id || '').trim()

    // Approximate duration from previous user/tool_result turn if reasonable (< 10m)
    let ms = 0
    if (lastUserTs > 0 && callTs > lastUserTs && callTs - lastUserTs <= 600_000) {
      ms = callTs - lastUserTs
    } else if (safeNum(obj.thinkingDurationMs) > 0) {
      ms = Math.round(safeNum(obj.thinkingDurationMs))
    }

    const prov = normalizeProvider(model.startsWith('claude') ? 'anthropic' : undefined)

    const key = msgId || rid ? `${sessionId}:${msgId}:${rid}` : ''
    const call: ParsedCall = {
      id: key ? `claude:${key}` : `claude:${sessionId}:line:${i}:${anonIdx++}`,
      t: new Date(callTs).toISOString(),
      ts: callTs,
      agent: 'claude',
      agentName: agentDisplayName('claude'),
      provider: prov.id,
      providerName: prov.name,
      req: model,
      model,
      served: model,
      tier: u.service_tier || undefined,
      in: input,
      out: output,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      cache_write_5m: cache5m || undefined,
      cache_write_1h: cache1h || undefined,
      reasoning,
      ms,
      approx_ms: ms > 0 ? true : undefined,
      ttft_ms: 0,
      status: failed ? 500 : 0,
      failed,
      stop: msg.stop_reason || undefined,
      session: sessionId,
      rid: rid || msgId || undefined,
      cwd: lastCwd || undefined,
      sourceFile: filePath,
      subagent: isSubagent || Boolean(obj.isSidechain) || undefined,
    }

    if (!key) {
      anonymous.push(call)
      return
    }

    const existing = byKey.get(key)
    if (!existing) {
      byKey.set(key, { key, call })
    } else {
      const prev = existing.call
      const prevTotal = prev.in + prev.out + prev.cache_read + prev.cache_write
      const nextTotal = call.in + call.out + call.cache_read + call.cache_write
      if (nextTotal > prevTotal || (nextTotal === prevTotal && call.ts >= prev.ts)) {
        if (prev.ms > call.ms && call.ts >= prev.ts) {
          call.ms = call.ts - (prev.ts - prev.ms)
        }
        existing.call = call
      }
    }
  }

  return {
    onLine,
    finish: () => [...Array.from(byKey.values(), (e) => e.call), ...anonymous],
  }
}

/**
 * Parses a Claude Code session JSONL file (`~/.claude/projects/<proj>/<session>.jsonl`
 * and `<session>/subagents/*.jsonl`).
 *
 * Follows Magpie's `claude_usage.go` revision rule: multiple streaming chunks for the
 * same `(message.id, requestId)` collapse into a single call keeping the latest revision.
 */
export function parseClaudeJsonl(content: string, filePath: string): ParsedCall[] {
  const { onLine, finish } = createClaudeLineCollector(filePath)
  forEachStringLine(content, onLine)
  return finish()
}

export function readClaudeFile(filePath: string): ParsedCall[] {
  try {
    const { onLine, finish } = createClaudeLineCollector(filePath)
    forEachFileLine(filePath, onLine)
    return finish()
  } catch {
    return []
  }
}
