import type { ParsedCall } from '../parsers/types.ts'
import type { UsageRecord } from '../protocol.ts'

export interface ModelPrice {
  /** Canonical pricing reference key */
  ref: string
  /** USD per 1M uncached input tokens */
  input: number
  /** USD per 1M output tokens (including reasoning) */
  output: number
  /** USD per 1M cache read tokens */
  cacheRead: number
  /** USD per 1M cache write (5m / default) tokens */
  cacheWrite: number
  /** Optional USD per 1M 1-hour cache write tokens */
  cacheWrite1h?: number
}

interface PriceRule {
  match: RegExp
  price: ModelPrice
}

/**
 * Curated per-million-token USD pricing catalog covering major coding agent models.
 * Rules are evaluated in order (more specific patterns first).
 */
const PRICE_RULES: PriceRule[] = [
  // --- Anthropic Claude ---
  {
    match: /^claude-(opus-4|4-opus)/,
    price: { ref: 'claude-opus-4', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75, cacheWrite1h: 30 },
  },
  {
    match: /^claude-(sonnet-4|4-sonnet|3-7-sonnet|3\.7-sonnet|3-5-sonnet|3\.5-sonnet)/,
    price: { ref: 'claude-sonnet-4', input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  },
  {
    match: /^claude-(haiku-4|4-haiku|3-5-haiku|3\.5-haiku)/,
    price: { ref: 'claude-haiku-4', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2 },
  },
  {
    match: /^claude-3-haiku/,
    price: { ref: 'claude-3-haiku', input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: /^claude-3-opus/,
    price: { ref: 'claude-3-opus', input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  },

  // --- Google Gemini ---
  {
    match: /^gemini-4-carbon/,
    price: { ref: 'gemini-4-carbon', input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 2.5 },
  },
  {
    match: /^gemini-4-neon/,
    price: { ref: 'gemini-4-neon', input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2 },
  },
  {
    match: /^gemini-4-hydrogen/,
    price: { ref: 'gemini-4-hydrogen', input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.5 },
  },
  {
    match: /^gemini-4-argon/,
    price: { ref: 'gemini-4-argon', input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0.15 },
  },
  {
    match: /^gemini-(3|2\.5)-pro/,
    price: { ref: 'gemini-2.5-pro', input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  },
  {
    match: /^gemini-(3|2\.5)-flash-lite/,
    price: { ref: 'gemini-2.5-flash-lite', input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.1 },
  },
  {
    match: /^gemini-(3|2\.5)-flash/,
    price: { ref: 'gemini-2.5-flash', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: /^gemini-2\.0-flash/,
    price: { ref: 'gemini-2.0-flash', input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  },

  // --- OpenAI GPT / Codex / o-series ---
  {
    match: /^gpt-6(\.\d+)?-sol/,
    price: { ref: 'gpt-6-sol', input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  },
  {
    match: /^gpt-5(\.\d+)?-(codex-)?mini/,
    price: { ref: 'gpt-5-mini', input: 0.25, output: 2, cacheRead: 0.025, cacheWrite: 0.25 },
  },
  {
    match: /^gpt-5(\.\d+)?-nano/,
    price: { ref: 'gpt-5-nano', input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite: 0.05 },
  },
  {
    match: /^gpt-5(\.\d+)?-pro/,
    price: { ref: 'gpt-5-pro', input: 15, output: 120, cacheRead: 1.5, cacheWrite: 15 },
  },
  {
    match: /^gpt-5/,
    price: { ref: 'gpt-5', input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  },
  {
    match: /^codex/,
    price: { ref: 'codex-mini', input: 1.5, output: 6, cacheRead: 0.375, cacheWrite: 1.5 },
  },
  {
    match: /^gpt-4\.1-mini/,
    price: { ref: 'gpt-4.1-mini', input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  },
  {
    match: /^gpt-4\.1-nano/,
    price: { ref: 'gpt-4.1-nano', input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
  },
  {
    match: /^gpt-4\.1/,
    price: { ref: 'gpt-4.1', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
  {
    match: /^gpt-4o-mini/,
    price: { ref: 'gpt-4o-mini', input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  },
  {
    match: /^gpt-4o/,
    price: { ref: 'gpt-4o', input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
  },
  {
    match: /^o3-pro/,
    price: { ref: 'o3-pro', input: 20, output: 80, cacheRead: 5, cacheWrite: 20 },
  },
  {
    match: /^o3-mini/,
    price: { ref: 'o3-mini', input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  },
  {
    match: /^o3/,
    price: { ref: 'o3', input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 },
  },
  {
    match: /^o4-mini/,
    price: { ref: 'o4-mini', input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
  },

  // --- DeepSeek ---
  {
    match: /^deepseek-(r1|reasoner)/,
    price: { ref: 'deepseek-reasoner', input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 },
  },
  {
    match: /^deepseek-(v4|v3|chat)/,
    price: { ref: 'deepseek-chat', input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0.28 },
  },
  {
    match: /^deepseek-flash/,
    price: { ref: 'deepseek-flash', input: 0.14, output: 0.28, cacheRead: 0.014, cacheWrite: 0.14 },
  },

  // --- Qwen / GLM / Kimi / MiniMax / Grok / MiMo ---
  {
    match: /^qwen-?3(\.\d+)?-coder/,
    price: { ref: 'qwen3-coder', input: 0.3, output: 1.5, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: /^qwen/,
    price: { ref: 'qwen', input: 0.4, output: 1.2, cacheRead: 0.04, cacheWrite: 0.4 },
  },
  {
    match: /^glm-?5/,
    price: { ref: 'glm-5', input: 0.6, output: 2.2, cacheRead: 0.12, cacheWrite: 0.6 },
  },
  {
    match: /^glm-?4/,
    price: { ref: 'glm-4', input: 0.5, output: 1.8, cacheRead: 0.1, cacheWrite: 0.5 },
  },
  {
    match: /^kimi-?k2/,
    price: { ref: 'kimi-k2', input: 0.6, output: 2.5, cacheRead: 0.15, cacheWrite: 0.6 },
  },
  {
    match: /^minimax-?m2/,
    price: { ref: 'minimax-m2', input: 0.3, output: 1.2, cacheRead: 0.03, cacheWrite: 0.3 },
  },
  {
    match: /^grok-?(3|4)-mini/,
    price: { ref: 'grok-mini', input: 0.3, output: 0.5, cacheRead: 0.075, cacheWrite: 0.3 },
  },
  {
    match: /^grok-?(3|4)/,
    price: { ref: 'grok', input: 3, output: 15, cacheRead: 0.75, cacheWrite: 3 },
  },
  {
    match: /^mimo-/,
    price: { ref: 'mimo-pro', input: 0.2, output: 0.8, cacheRead: 0.02, cacheWrite: 0.2 },
  },
]

export function normalizeModelKey(raw: string): string {
  let s = (raw || '').trim().toLowerCase()
  if (!s) return ''
  // Strip provider prefix (e.g. "anthropic/claude-sonnet-4", "openrouter/google/gemini-2.5-pro")
  const slash = s.lastIndexOf('/')
  if (slash >= 0) s = s.slice(slash + 1)
  // Strip Bedrock/Vertex prefixes
  s = s.replace(/^(us|eu|ap|global)\.(anthropic|amazon|meta)\./, '')
  // Strip tag suffix (:free, :thinking, @date)
  s = s.replace(/[:@].*$/, '')
  // Strip common effort/variant suffixes
  s = s.replace(/-(high|medium|low|max|minimal|thinking|preview|latest)$/, '')
  // Strip 8-digit date suffix (-20250514) or YYYY-MM-DD suffix
  s = s.replace(/-\d{8}$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '')
  return s
}

export function lookupModelPrice(model: string): ModelPrice | null {
  const key = normalizeModelKey(model)
  if (!key) return null
  for (const rule of PRICE_RULES) {
    if (rule.match.test(key)) return rule.price
  }
  return null
}

export function priceCall(call: ParsedCall): UsageRecord {
  let cost = 0
  let priced = false
  let pricingModel: string | undefined

  if (call.reportedCost !== undefined && Number.isFinite(call.reportedCost) && call.reportedCost > 0) {
    cost = call.reportedCost
    priced = true
  } else {
    const p = lookupModelPrice(call.served || call.model)
    if (p) {
      const cw1h = call.cache_write_1h || 0
      const cw5m = call.cache_write_5m != null ? call.cache_write_5m : Math.max(0, call.cache_write - cw1h)
      const writeCost = (cw5m * p.cacheWrite + cw1h * (p.cacheWrite1h ?? p.cacheWrite)) / 1e6
      cost = (call.in * p.input + call.out * p.output + call.cache_read * p.cacheRead) / 1e6 + writeCost
      priced = true
      pricingModel = p.ref
    }
  }

  const rec: UsageRecord = {
    id: call.id,
    t: call.t,
    ts: call.ts,
    agent: call.agent,
    agentName: call.agentName,
    provider: call.provider,
    providerName: call.providerName,
    req: call.req,
    model: call.model,
    served: call.served,
    in: call.in,
    out: call.out,
    cache_read: call.cache_read,
    cache_write: call.cache_write,
    reasoning: call.reasoning,
    cost,
    priced,
    ms: call.ms,
    ttft_ms: call.ttft_ms,
    status: call.status,
    failed: call.failed,
    session: call.session,
    source: 'log',
  }
  if (call.account) rec.account = call.account
  if (call.swapped) rec.swapped = call.swapped
  if (call.effort) rec.effort = call.effort
  if (call.tier) rec.tier = call.tier
  if (call.cache_write_5m) rec.cache_write_5m = call.cache_write_5m
  if (call.cache_write_1h) rec.cache_write_1h = call.cache_write_1h
  if (call.cache_unknown) rec.cache_unknown = call.cache_unknown
  if (pricingModel) rec.pricing_model = pricingModel
  if (call.approx_ms) rec.approx_ms = call.approx_ms
  if (call.first_text_ms) rec.first_text_ms = call.first_text_ms
  if (call.first_reasoning_ms) rec.first_reasoning_ms = call.first_reasoning_ms
  if (call.canceled) rec.canceled = call.canceled
  if (call.err) rec.err = call.err
  if (call.err_type) rec.err_type = call.err_type
  if (call.stop) rec.stop = call.stop
  if (call.rid) rec.rid = call.rid
  if (call.cwd) rec.cwd = call.cwd
  if (call.sourceFile) rec.sourceFile = call.sourceFile
  if (call.subagent) rec.subagent = call.subagent
  return rec
}
