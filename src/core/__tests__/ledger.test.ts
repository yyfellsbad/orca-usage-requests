import { assert, describe, test } from 'orca/testing'
import { serializeLedgerCsv } from '../csv.ts'
import { queryLedger } from '../ledger.ts'
import { cacheHitRate, rowFloorSpeed, rowSpeed } from '../metrics.ts'
import { lookupModelPrice, priceCall } from '../pricing.ts'
import type { ParsedCall } from '../../parsers/types.ts'
import type { ScanStats } from '../../protocol.ts'

const DUMMY_STATS: ScanStats = {
  filesScanned: 2,
  filesCached: 0,
  totalRecords: 3,
  lastScanAt: 1796130000000,
  scanDurationMs: 12,
  agentsFound: ['agy', 'claude'],
}

function makeCall(overrides: Partial<ParsedCall>): ParsedCall {
  return {
    id: 'c1',
    t: '2026-12-01T12:00:00.000Z',
    ts: Date.parse('2026-12-01T12:00:00.000Z'),
    agent: 'agy',
    agentName: 'Antigravity CLI',
    provider: 'google',
    providerName: 'Google',
    req: 'gemini-4-neon',
    model: 'gemini-4-neon',
    served: 'gemini-4-neon',
    in: 1000,
    out: 400,
    cache_read: 9000,
    cache_write: 0,
    reasoning: 0,
    ms: 5000,
    ttft_ms: 1000,
    status: 0,
    failed: false,
    session: 's1',
    ...overrides,
  }
}

describe('Pricing, metrics, ledger aggregation, and CSV export', () => {
  test('normalizes model variants and computes accurate USD cost', () => {
    const p = lookupModelPrice('anthropic/claude-sonnet-4-20250514-high')
    assert.ok(p)
    assert.equal(p.ref, 'claude-sonnet-4')

    const rec = priceCall(makeCall({ model: 'gemini-4-neon-high', served: 'gemini-4-neon-high', in: 1_000_000, out: 1_000_000, cache_read: 1_000_000 }))
    assert.equal(rec.priced, true)
    assert.equal(rec.pricing_model, 'gemini-4-neon')
    // 2 + 12 + 0.2 = 14.2 USD
    assert.ok(Math.abs(rec.cost - 14.2) < 1e-6)
  })

  test('computes cache hit rate, decode speed, and floor speed cleanly', () => {
    const r = priceCall(makeCall({ in: 1000, cache_read: 9000, cache_write: 0, out: 400, ms: 5000, ttft_ms: 1000 }))
    assert.equal(cacheHitRate(r), 0.9)
    // 400 tokens / 4.0s = 100 tok/s
    assert.equal(rowSpeed(r), 100)

    // Without TTFT but >= 1000 output tokens & >= 1000ms => floor speed
    const floorRow = priceCall(makeCall({ agent: 'claude', out: 1500, ms: 15_000, ttft_ms: 0 }))
    assert.equal(rowSpeed(floorRow), 0)
    assert.equal(rowFloorSpeed(floorRow), 100)
  })

  test('filters, aggregates series/by/speeds, and paginates ledger accurately', () => {
    const now = Date.parse('2026-12-01T14:00:00.000Z')
    const records = [
      priceCall(makeCall({ id: '1', t: '2026-12-01T13:00:00.000Z', ts: Date.parse('2026-12-01T13:00:00.000Z'), out: 400, ms: 5000, ttft_ms: 1000 })),
      priceCall(
        makeCall({
          id: '2',
          t: '2026-12-01T12:00:00.000Z',
          ts: Date.parse('2026-12-01T12:00:00.000Z'),
          agent: 'claude',
          agentName: 'Claude Code',
          provider: 'anthropic',
          providerName: 'Anthropic',
          req: 'claude-sonnet-4',
          model: 'claude-sonnet-4',
          served: 'claude-sonnet-4',
          failed: true,
          status: 529,
          err: 'overloaded',
          out: 0,
        }),
      ),
      priceCall(makeCall({ id: '3', t: '2026-11-28T08:00:00.000Z', ts: Date.parse('2026-11-28T08:00:00.000Z'), out: 300, ms: 4000, ttft_ms: 1000 })),
    ]

    const resToday = queryLedger(records, { period: 'today', tz: 'UTC', limit: 10 }, DUMMY_STATS, now)
    assert.equal(resToday.bucket, 'hour')
    assert.equal(resToday.total, 2)
    assert.equal(resToday.totals.errors, 1)
    assert.equal(resToday.speeds.length, 1)
    assert.equal(resToday.speeds[0].tps, 100)

    const resFailed = queryLedger(records, { period: '7d', tz: 'UTC', status: 'failed' }, DUMMY_STATS, now)
    assert.equal(resFailed.total, 1)
    assert.equal(resFailed.rows[0].id, '2')

    const res7d = queryLedger(records, { period: '7d', tz: 'UTC', limit: 2, offset: 0 }, DUMMY_STATS, now)
    assert.equal(res7d.bucket, 'day')
    assert.equal(res7d.total, 3)
    assert.equal(res7d.rows.length, 2)
  })

  test('serializes RFC 4180 CSV with UTF-8 BOM and proper quote escaping', () => {
    const rec = priceCall(makeCall({ err: 'rate limit, "retry later"', failed: true, status: 429 }))
    const csv = serializeLedgerCsv([rec])
    assert.ok(csv.startsWith('\uFEFFTime,Agent,'))
    assert.ok(csv.includes('"rate limit, ""retry later"""'))
  })
})
