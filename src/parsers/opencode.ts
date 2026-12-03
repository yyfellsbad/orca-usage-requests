import fs from 'node:fs'
import path from 'node:path'
import {
  agentDisplayName,
  hasNonZeroUsage,
  normalizeProvider,
  parseTimestampMs,
  safeNum,
  type ParsedCall,
} from './types.ts'

interface OpenCodeMessage {
  id?: string
  sessionID?: string
  role?: string
  modelID?: string
  providerID?: string
  cost?: number
  time?: {
    created?: number
    completed?: number
  }
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: {
      read?: number
      write?: number
    }
  }
  error?: {
    name?: string
    data?: {
      message?: string
      statusCode?: number
    }
  }
  path?: {
    cwd?: string
  }
}

/**
 * Parses a single OpenCode message JSON file
 * (`~/.local/share/opencode/storage/message/<session>/<msg>.json`).
 */
export function parseOpenCodeJson(content: string, filePath: string): ParsedCall[] {
  let obj: OpenCodeMessage
  try {
    obj = JSON.parse(content) as OpenCodeMessage
  } catch {
    return []
  }

  if (obj.role !== 'assistant') return []
  const model = (obj.modelID || '').trim()
  if (!model) return []

  const created = parseTimestampMs(obj.time?.created)
  const completed = parseTimestampMs(obj.time?.completed)
  const ts = completed || created
  if (ts <= 0) return []

  const t = obj.tokens
  const input = safeNum(t?.input)
  const output = safeNum(t?.output)
  const reasoning = safeNum(t?.reasoning)
  const cacheRead = safeNum(t?.cache?.read)
  const cacheWrite = safeNum(t?.cache?.write)
  const failed = Boolean(obj.error)

  if (!hasNonZeroUsage({ in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite, failed })) {
    return []
  }

  const ms = created > 0 && completed > created && completed - created < 3_600_000 ? completed - created : 0
  const prov = normalizeProvider(obj.providerID)
  const sessionId = obj.sessionID || path.basename(path.dirname(filePath))
  const msgId = obj.id || path.basename(filePath, '.json')
  const reportedCost = typeof obj.cost === 'number' && Number.isFinite(obj.cost) && obj.cost > 0 ? obj.cost : undefined

  return [
    {
      id: `opencode:${sessionId}:${msgId}`,
      t: new Date(ts).toISOString(),
      ts,
      agent: 'opencode',
      agentName: agentDisplayName('opencode'),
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
      reportedCost,
      ms,
      ttft_ms: 0,
      status: obj.error?.data?.statusCode || (failed ? 500 : 0),
      failed,
      err: obj.error?.data?.message || obj.error?.name || undefined,
      err_type: obj.error?.name || undefined,
      session: sessionId,
      rid: msgId,
      cwd: obj.path?.cwd || undefined,
      sourceFile: filePath,
    },
  ]
}

export function readOpenCodeFile(filePath: string): ParsedCall[] {
  try {
    const content = fs.readFileSync(filePath, 'utf8')
    return parseOpenCodeJson(content, filePath)
  } catch {
    return []
  }
}
