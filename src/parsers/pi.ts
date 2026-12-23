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

interface PiUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  cost?: {
    total?: number
  }
}

interface PiLine {
  type?: string
  id?: string
  timestamp?: string | number
  cwd?: string
  parentSession?: string
  provider?: string
  modelId?: string
  model?: string
  usage?: PiUsage
  message?: {
    role?: string
    provider?: string
    model?: string
    usage?: PiUsage
    durationMs?: number
    duration?: number
    ttft?: number
    stopReason?: string
    errorMessage?: string
    thinkingLevel?: string
    responseId?: string
  }
}

function createPiLineCollector(filePath: string, agent: 'pi' | 'omp') {
  const calls: ParsedCall[] = []
  const sessionId = path.basename(filePath, '.jsonl')

  let headerSeen = false
  let cwd = ''
  let forkSince = 0
  let activeProvider = ''
  let activeModel = ''

  const onLine = (rawLine: string, i: number) => {
    if (!rawLine) return
    if (
      !rawLine.includes('"usage"') &&
      !rawLine.includes('"session"') &&
      !rawLine.includes('"model_change"') &&
      !rawLine.includes('"errorMessage"')
    ) {
      return
    }
    const line = rawLine.trim()
    if (!line) return

    let obj: PiLine
    try {
      obj = JSON.parse(line) as PiLine
    } catch {
      return
    }

    if (obj.type === 'session') {
      if (!headerSeen) {
        headerSeen = true
        if (obj.cwd) cwd = obj.cwd
        if (obj.parentSession) {
          forkSince = parseTimestampMs(obj.timestamp)
        }
      }
      return
    }

    if (obj.type === 'model_change') {
      let prov = obj.provider || ''
      let modelId = obj.modelId || ''
      if (!modelId && obj.model) {
        const slash = obj.model.indexOf('/')
        if (slash > 0) {
          prov = obj.model.slice(0, slash)
          modelId = obj.model.slice(slash + 1)
        } else {
          modelId = obj.model
        }
      }
      if (modelId) {
        activeProvider = prov
        activeModel = modelId
      }
      return
    }

    let u: PiUsage | undefined
    let provider = activeProvider
    let model = activeModel
    let ms = 0
    let ttft = 0
    let stop: string | undefined
    let err: string | undefined
    let effort: string | undefined
    let rid: string | undefined
    let failed = false

    if (obj.type === 'message' && obj.message) {
      const m = obj.message
      if (m.role !== 'assistant') return
      if (m.model) {
        activeModel = m.model
        model = m.model
      }
      if (m.provider) {
        activeProvider = m.provider
        provider = m.provider
      }
      u = m.usage
      ms = Math.round(Math.max(safeNum(m.durationMs), safeNum(m.duration)))
      ttft = Math.round(safeNum(m.ttft))
      stop = m.stopReason || undefined
      err = m.errorMessage || undefined
      effort = m.thinkingLevel || undefined
      rid = m.responseId || undefined
      failed = m.stopReason === 'error' || Boolean(m.errorMessage)
    } else if (obj.type === 'usage' || obj.type === 'model_usage') {
      u = obj.usage
      if (obj.provider) provider = obj.provider
      if (obj.model) model = obj.model
    } else if (obj.type === 'compaction' || obj.type === 'branch_summary') {
      u = obj.usage
    } else {
      return
    }

    if (!model) return
    const ts = parseTimestampMs(obj.timestamp)
    if (ts <= 0 || (forkSince > 0 && ts < forkSince)) return

    const input = safeNum(u?.input)
    const output = safeNum(u?.output)
    const cacheRead = safeNum(u?.cacheRead)
    const cacheWrite = safeNum(u?.cacheWrite)
    const reasoning = safeNum(u?.reasoning)
    const reportedCost =
      u?.cost && typeof u.cost.total === 'number' && Number.isFinite(u.cost.total) && u.cost.total > 0
        ? u.cost.total
        : undefined

    if (!hasNonZeroUsage({ in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite, failed })) {
      return
    }

    const statusMatch = err ? /^(\d{3})\b/.exec(err) : null
    const status = statusMatch ? Number.parseInt(statusMatch[1], 10) : failed ? 500 : 0
    const prov = normalizeProvider(provider)

    calls.push({
      id: obj.id ? `${agent}:${obj.id}:${ts}` : `${agent}:${sessionId}:line:${i}`,
      t: new Date(ts).toISOString(),
      ts,
      agent,
      agentName: agentDisplayName(agent),
      provider: prov.id,
      providerName: prov.name,
      req: model,
      model,
      served: model,
      effort,
      in: input,
      out: output,
      cache_read: cacheRead,
      cache_write: cacheWrite,
      reasoning,
      reportedCost,
      ms,
      ttft_ms: ttft,
      status,
      failed,
      err,
      stop,
      session: sessionId,
      rid,
      cwd: cwd || undefined,
      sourceFile: filePath,
    })
  }

  return { calls, onLine }
}

/**
 * Parses Pi (`~/.pi/agent/sessions/<dir>/<file>.jsonl`) and OMP (`~/.omp/agent/sessions/<dir>/<file>.jsonl`)
 * session files. Handles `--fork` (`parentSession` timestamp cutoff) to avoid double counting.
 */
export function parsePiJsonl(content: string, filePath: string, agent: 'pi' | 'omp' = 'pi'): ParsedCall[] {
  const { calls, onLine } = createPiLineCollector(filePath, agent)
  forEachStringLine(content, onLine)
  return calls
}

export function readPiFile(filePath: string, agent: 'pi' | 'omp' = 'pi'): ParsedCall[] {
  try {
    const { calls, onLine } = createPiLineCollector(filePath, agent)
    forEachFileLine(filePath, onLine)
    return calls
  } catch {
    return []
  }
}
