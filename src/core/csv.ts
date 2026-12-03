import type { UsageRecord } from '../protocol.ts'
import { cacheHitRate, rowFloorSpeed, rowSpeed } from './metrics.ts'

function csvEscape(val: string | number | boolean | undefined | null): string {
  if (val === undefined || val === null) return ''
  const s = String(val)
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

const HEADERS = [
  'Time',
  'Agent',
  'Provider',
  'Requested',
  'Model',
  'Served',
  'Effort',
  'Input',
  'Output',
  'CacheWrite',
  'CacheRead',
  'Reasoning',
  'CacheHitPct',
  'CostUSD',
  'Priced',
  'TTFT_ms',
  'Duration_ms',
  'Speed_tok_s',
  'Status',
  'StopReason',
  'Error',
  'SessionID',
]

export function serializeLedgerCsv(rows: readonly UsageRecord[]): string {
  const lines: string[] = [HEADERS.join(',')]
  for (const r of rows) {
    const hit = cacheHitRate(r)
    const spd = rowSpeed(r)
    const fl = rowFloorSpeed(r)
    const speedStr = spd > 0 ? spd.toFixed(1) : fl > 0 ? `>=${fl.toFixed(1)}` : ''
    const statusStr = r.failed ? (r.status ? String(r.status) : 'failed') : r.canceled ? 'canceled' : 'ok'

    lines.push(
      [
        r.t,
        r.agentName,
        r.providerName,
        r.req,
        r.model,
        r.served,
        r.effort || '',
        r.in,
        r.out,
        r.cache_write,
        r.cache_read,
        r.reasoning,
        hit !== null ? (hit * 100).toFixed(1) : '',
        r.priced ? r.cost.toFixed(6) : '',
        r.priced ? 'true' : 'false',
        r.ttft_ms || '',
        r.ms || '',
        speedStr,
        statusStr,
        r.stop || '',
        r.err || '',
        r.session,
      ]
        .map(csvEscape)
        .join(','),
    )
  }
  // Prepend UTF-8 BOM for Excel compatibility
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}
