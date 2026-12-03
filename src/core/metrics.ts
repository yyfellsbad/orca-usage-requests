import type { UsageRecord } from '../protocol.ts'

/** Minimum output tokens required for a request to qualify for speed rankings (matches Magpie). */
export const SPEED_MIN_TOKENS = 100
const CODEX_WINDOW_MS = 1000
const CODEX_BODY_TOKENS = 100
const FLOOR_AGENTS = new Set(['claude', 'claude-desktop', 'codex', 'agy'])

export function allTokensOf(x: { input?: number; in?: number; output?: number; out?: number; cache_read?: number; cache_write?: number }): number {
  return (x.input ?? x.in ?? 0) + (x.output ?? x.out ?? 0) + (x.cache_read || 0) + (x.cache_write || 0)
}

/**
 * Cache hit rate: `cache_read / (input + cache_read + cache_write)`.
 * Returns `null` when the vendor doesn't report cache or prompt tokens are 0.
 */
export function cacheHitRate(x: {
  input?: number
  in?: number
  cache_read?: number
  cache_write?: number
  cache_unknown?: boolean | number
}): number | null {
  if (x.cache_unknown === true) return null
  const input = x.input ?? x.in ?? 0
  const cr = x.cache_read || 0
  const cw = x.cache_write || 0
  const prompt = input + cr + cw
  if (prompt <= 0) return null
  return cr / prompt
}

function heldShort(windowMs: number, waitMs: number): boolean {
  return windowMs < 1000 && waitMs > 4 * windowMs
}

export interface DecodeSpan {
  tokens: number
  windowMs: number
  answerOnly: boolean
}

/**
 * Computes qualifying streamed decode window (`tokens`, `windowMs`) for a request,
 * mirroring Magpie's `ledDecode` anti-burst rules.
 */
export function decodeSpan(r: UsageRecord): DecodeSpan | null {
  if (r.failed || r.canceled || !(r.ttft_ms > 0) || !(r.ms > 0) || !(r.out > 0)) return null
  const start = r.first_reasoning_ms && r.first_reasoning_ms < r.ttft_ms ? r.first_reasoning_ms : r.ttft_ms
  const windowMs = r.ms - start
  const tokens = r.out
  if (windowMs < 100 || tokens * 1000 > 10_000 * windowMs) return null
  if (heldShort(windowMs, start)) return null
  if (r.agent === 'codex' && (windowMs < CODEX_WINDOW_MS || tokens < CODEX_BODY_TOKENS)) return null
  return { tokens, windowMs, answerOnly: false }
}

/** Streamed output speed in tok/s, or 0 if not measurable. */
export function rowSpeed(r: UsageRecord): number {
  const span = decodeSpan(r)
  return span ? span.tokens / (span.windowMs / 1000) : 0
}

/**
 * Whole-request floor speed (`≥N tok/s`) when TTFT isn't recorded in local logs,
 * requiring at least 1,000 output tokens and 1,000 ms (matches Magpie `ledFloor_`).
 */
export function rowFloorSpeed(r: UsageRecord): number {
  if (r.failed || r.canceled || rowSpeed(r) > 0) return 0
  if (!FLOOR_AGENTS.has(r.agent)) return 0
  if (r.out >= 1000 && r.ms >= 1000 && r.out * 1000 <= 10_000 * r.ms) {
    return r.out / (r.ms / 1000)
  }
  return 0
}

export function noSpeedReason(r: UsageRecord): string {
  if (r.failed) return 'Failed request has no speed'
  if (r.canceled) return 'Canceled request has no speed'
  if (!(r.ms > 0)) return 'No duration recorded in local session log'
  if (!(r.out > 0)) return 'No output tokens recorded'
  if (!(r.ttft_ms > 0)) return 'Session log has no first-token timestamp (TTFT)'
  const w = r.ms - r.ttft_ms
  if (w < 100) return 'Generation window after TTFT was too short (<100ms)'
  if (heldShort(w, r.ttft_ms)) return 'Reply arrived in a single burst after a long wait'
  if (r.out * 1000 > 10_000 * w) return 'Burst output exceeded 10,000 tok/s sanity bound'
  return 'Too few tokens after first token to time reliably'
}

export function median(values: number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
