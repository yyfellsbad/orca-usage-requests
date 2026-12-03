import type { PluginConfig } from '../protocol.ts'

export function fmtCompact(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '0'
  const abs = Math.abs(n)
  if (abs >= 1e9) return `${(n / 1e9).toFixed(abs >= 1e10 ? 1 : 2)}B`
  if (abs >= 1e6) return `${(n / 1e6).toFixed(abs >= 1e7 ? 1 : 2)}M`
  if (abs >= 1e3) return `${(n / 1e3).toFixed(abs >= 1e4 ? 1 : 1)}K`
  return String(Math.round(n))
}

export function fmtExact(n: number): string {
  if (!Number.isFinite(n)) return '0'
  return Math.round(n).toLocaleString('en-US')
}

export function fmtCost(usd: number, cfg: Pick<PluginConfig, 'currency' | 'cnyRate'>, priced = true): string {
  if (!priced) return '—'
  const val = cfg.currency === 'CNY' ? usd * cfg.cnyRate : usd
  const sym = cfg.currency === 'CNY' ? '¥' : '$'
  if (!Number.isFinite(val) || val <= 0) return `${sym}0.00`
  if (val < 0.0001) return `<${sym}0.0001`
  if (val < 0.01) return `${sym}${val.toFixed(4)}`
  if (val < 10) return `${sym}${val.toFixed(3)}`
  if (val < 100) return `${sym}${val.toFixed(2)}`
  return `${sym}${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

export function fmtPct(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '—'
  const pct = ratio * 100
  if (pct === 0) return '0%'
  if (pct >= 99.95) return '100%'
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`
}

export function fmtTimeShort(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  if (sameDay) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  }
  return d.toLocaleString(undefined, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

export function fmtTimeFull(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

export function fmtSpeed(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return '—'
  return `${Math.round(tps).toLocaleString('en-US')} tok/s`
}
