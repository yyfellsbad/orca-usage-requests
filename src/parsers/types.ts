export interface ParsedCall {
  id: string
  t: string
  ts: number
  agent: string
  agentName: string
  provider: string
  providerName: string
  /** Optional authenticated account email (e.g. Antigravity Google email). */
  account?: string
  req: string
  model: string
  served: string
  swapped?: boolean
  effort?: string
  tier?: string
  in: number
  out: number
  cache_read: number
  cache_write: number
  cache_write_5m?: number
  cache_write_1h?: number
  cache_unknown?: boolean
  reasoning: number
  /** Reported USD cost from the session file itself, if present (e.g. Pi, OpenCode). */
  reportedCost?: number
  ms: number
  approx_ms?: boolean
  ttft_ms: number
  first_text_ms?: number
  first_reasoning_ms?: number
  status: number
  failed: boolean
  canceled?: boolean
  err?: string
  err_type?: string
  stop?: string
  session: string
  rid?: string
  cwd?: string
  sourceFile?: string
  subagent?: boolean
}

export interface DiscoveredFile {
  agent: string
  path: string
  mtimeMs: number
  size: number
  /** Optional sibling files whose mtime/size also invalidate cache (e.g. agy conversations/<id>.db). */
  extraFingerprint?: string
}

export const AGENT_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity CLI',
  pi: 'Pi',
  omp: 'OMP',
  dsh: 'DeepSeek Harness',
  opencode: 'OpenCode',
}

export function agentDisplayName(agent: string): string {
  return AGENT_NAMES[agent] || agent
}

export function normalizeProvider(raw?: string): { id: string; name: string } {
  const trimmed = (raw || '').trim()
  if (!trimmed) {
    return { id: 'local', name: 'Local session' }
  }
  const lower = trimmed.toLowerCase()
  const known: Record<string, string> = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    google: 'Google',
    gemini: 'Google Gemini',
    deepseek: 'DeepSeek',
    'deepseek-official': 'DeepSeek',
    openrouter: 'OpenRouter',
    xai: 'xAI',
    groq: 'Groq',
    mistral: 'Mistral',
    bedrock: 'AWS Bedrock',
    vertex: 'Google Vertex',
    azure: 'Azure OpenAI',
    qwen: 'Qwen',
    dashscope: 'DashScope',
    moonshot: 'Moonshot',
    kimi: 'Kimi',
    zhipu: 'Zhipu',
    glm: 'GLM',
    minimax: 'MiniMax',
    xiaomi: 'Xiaomi',
  }
  for (const [k, label] of Object.entries(known)) {
    if (lower === k) return { id: lower, name: label }
  }
  return { id: lower, name: trimmed }
}

export function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Seconds vs milliseconds heuristic
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return ms
  }
  return 0
}

export function safeNum(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  return 0
}

export function hasNonZeroUsage(c: Pick<ParsedCall, 'in' | 'out' | 'cache_read' | 'cache_write' | 'failed'>): boolean {
  return c.in > 0 || c.out > 0 || c.cache_read > 0 || c.cache_write > 0 || c.failed
}
