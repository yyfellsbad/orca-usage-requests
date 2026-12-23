import { assert, describe, test } from 'orca/testing'
import { serializeLedgerCsv } from '../csv.ts'
import { computeAccountCycleHistory, computeAccountWeeklyUsage, queryHeatmap, queryLedger, upsertCycleAnchor } from '../ledger.ts'
import { cycleCacheHitRate, estimateAccountMaxQuota, projectCycleFloatingMax } from '../../panel/cycles.ts'
import { heatLevels, sliceHeatmapDays } from '../../panel/heatmap.ts'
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

  test('aggregates 53-week Monday-aligned heatmap and respects filters', () => {
    const now = Date.parse('2026-12-06T12:00:00.000Z') // Sunday
    const records = [
      priceCall(makeCall({ id: '1', t: '2026-12-06T09:00:00.000Z', ts: Date.parse('2026-12-06T09:00:00.000Z'), agent: 'agy' })),
      priceCall(makeCall({ id: '2', t: '2026-12-06T11:00:00.000Z', ts: Date.parse('2026-12-06T11:00:00.000Z'), agent: 'claude' })),
      priceCall(makeCall({ id: '3', t: '2026-11-28T08:00:00.000Z', ts: Date.parse('2026-11-28T08:00:00.000Z'), agent: 'agy' })),
      // > 53 weeks old: excluded
      priceCall(makeCall({ id: 'old', t: '2024-01-01T08:00:00.000Z', ts: Date.parse('2024-01-01T08:00:00.000Z'), agent: 'agy' })),
    ]

    const all = queryHeatmap(records, { tz: 'UTC' }, now)
    assert.equal(all.to, '2026-12-06')
    // Monday 52 weeks before 2026-11-30 (Monday of 2026-12-06 week) is 2025-12-01
    assert.equal(all.from, '2025-12-01')
    assert.equal(all.days.length, 2)
    assert.equal(all.days[0].date, '2026-11-28')
    assert.equal(all.days[0].calls, 1)
    assert.equal(all.days[1].date, '2026-12-06')
    assert.equal(all.days[1].calls, 2)

    const agyOnly = queryHeatmap(records, { tz: 'UTC', agent: 'agy' }, now)
    assert.equal(agyOnly.days.length, 2)
    assert.equal(agyOnly.days[1].calls, 1)
  })

  test('grades heatmap intensity levels using Magpie sparse & quartile rules', () => {
    // Sparse (<8 non-zero values): proportional to max
    const sparse = heatLevels([0, 25, 50, 75, 100])
    assert.equal(sparse(0), 0)
    assert.equal(sparse(25), 1)
    assert.equal(sparse(50), 2)
    assert.equal(sparse(75), 3)
    assert.equal(sparse(100), 4)

    // Dense (>=8 non-zero values): quartiles
    const dense = heatLevels([0, 1, 2, 3, 4, 5, 6, 7, 8])
    assert.equal(dense(0), 0)
    assert.equal(dense(1), 1)
    assert.equal(dense(4), 2)
    assert.equal(dense(6), 3)
    assert.equal(dense(8), 4)

    // Range slicing keeps Monday alignment (index 0 mod 7 === 0)
    const seq = Array.from({ length: 52 * 7 + 5 }, (_, i) => i) // 53 weeks ending on Friday
    const s3m = sliceHeatmapDays(seq, '3m')
    assert.equal(s3m.length, 12 * 7 + 5)
    assert.equal(s3m[0] % 7, 0)
    assert.equal(s3m[s3m.length - 1], seq[seq.length - 1])

    const s6m = sliceHeatmapDays(seq, '6m')
    assert.equal(s6m.length, 25 * 7 + 5)
    assert.equal(s6m[0] % 7, 0)

    const s1y = sliceHeatmapDays(seq, '1y')
    assert.equal(s1y.length, seq.length)
  })

  test('computes per-account rolling 7d and current quota-cycle token totals and supports account split/filter', () => {
    const now = Date.parse('2026-12-18T08:00:00Z')
    const recs = [
      // Inside both rolling 7d AND current cycle (started 2026-12-13T15:35:00Z)
      priceCall({
        id: 'acc-1',
        t: '2026-12-17T10:00:00Z',
        ts: Date.parse('2026-12-17T10:00:00Z'),
        agent: 'agy',
        agentName: 'Antigravity CLI',
        provider: 'google',
        providerName: 'Google',
        account: 'alpha@example.com',
        req: 'gemini-4-neon-high',
        model: 'gemini-4-neon-high',
        served: 'gemini-4-neon-high',
        in: 10_000,
        out: 2_000,
        cache_read: 88_000,
        cache_write: 0,
        reasoning: 0,
        ms: 3000,
        ttft_ms: 500,
        status: 0,
        failed: false,
        session: 's-a1',
      }),
      // Inside rolling 7d, BEFORE current cycle start
      priceCall({
        id: 'acc-2',
        t: '2026-12-12T10:00:00Z',
        ts: Date.parse('2026-12-12T10:00:00Z'),
        agent: 'agy',
        agentName: 'Antigravity CLI',
        provider: 'google',
        providerName: 'Google',
        account: 'alpha@example.com',
        req: 'gemini-4-neon-high',
        model: 'gemini-4-neon-high',
        served: 'gemini-4-neon-high',
        in: 5_000,
        out: 1_000,
        cache_read: 44_000,
        cache_write: 0,
        reasoning: 0,
        ms: 2000,
        ttft_ms: 400,
        status: 0,
        failed: false,
        session: 's-a2',
      }),
      // Different account inside 7d
      priceCall({
        id: 'acc-3',
        t: '2026-12-16T10:00:00Z',
        ts: Date.parse('2026-12-16T10:00:00Z'),
        agent: 'agy',
        agentName: 'Antigravity CLI',
        provider: 'google',
        providerName: 'Google',
        account: 'beta@example.com',
        req: 'gemini-4-neon-high',
        model: 'gemini-4-neon-high',
        served: 'gemini-4-neon-high',
        in: 20_000,
        out: 5_000,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        ms: 2500,
        ttft_ms: 600,
        status: 0,
        failed: false,
        session: 's-b1',
      }),
    ]

    const alphaQuota = {
      updatedAt: now,
      buckets: [
        {
          id: 'gemini-weekly',
          group: 'Gemini Models',
          window: 'weekly',
          remainingPercent: 50,
          usedPercent: 50,
          resetsAt: Date.parse('2026-12-20T15:35:00Z'),
        },
      ],
    }

    const alphaUsage = computeAccountWeeklyUsage(recs, 'alpha@example.com', alphaQuota, now)
    assert.equal(alphaUsage.tokens7d, 150_000)
    assert.equal(alphaUsage.calls7d, 2)
    assert.equal(alphaUsage.cacheRead7d, 132_000)
    assert.equal(alphaUsage.cachePrompt7d, 147_000)
    assert.equal(alphaUsage.cacheHitRate7d, Number((132_000 / 147_000).toFixed(4)))
    assert.equal(alphaUsage.cycleTokens, 100_000)
    assert.equal(alphaUsage.cycleInput, 10_000)
    assert.equal(alphaUsage.cycleOutput, 2_000)
    assert.equal(alphaUsage.cycleCache, 88_000)
    assert.equal(alphaUsage.cycleCacheRead, 88_000)
    assert.equal(alphaUsage.cycleCachePrompt, 98_000)
    assert.equal(alphaUsage.cycleCacheHitRate, Number((88_000 / 98_000).toFixed(4)))
    assert.equal(alphaUsage.cycleCalls, 1)
    assert.ok((alphaUsage.cycleCost ?? 0) >= 0)

    const betaUsage = computeAccountWeeklyUsage(recs, 'beta@example.com', undefined, now)
    assert.equal(betaUsage.tokens7d, 25_000)
    assert.equal(betaUsage.cacheRead7d, 0)
    assert.equal(betaUsage.cachePrompt7d, 20_000)
    assert.equal(betaUsage.cacheHitRate7d, 0)
    assert.equal(betaUsage.cycleTokens, undefined)
    assert.equal(betaUsage.cycleInput, undefined)
    assert.equal(betaUsage.cycleCacheHitRate, undefined)

    const scanStats = {
      filesScanned: 1,
      filesCached: 0,
      totalRecords: recs.length,
      lastScanAt: now,
      scanDurationMs: 1,
      agentsFound: ['agy'],
    }
    const led = queryLedger(recs, { period: '7d', tz: 'UTC', account: 'alpha@example.com' }, scanStats, now)
    assert.equal(led.total, 2)
    assert.equal(led.accounts.length, 2)
    assert.equal(led.by.account.length, 2)
    assert.equal(led.by.account[0].id, 'alpha@example.com')
    assert.equal(led.by.account[0].tokens, 150_000)
  })

  test('archives exact cycle anchors and retroactively reconstructs past 7d cycles per account', () => {
    const now = Date.parse('2026-12-20T04:00:00Z')
    const rCurrent = Date.parse('2026-12-27T02:55:00Z') // current cycle: Dec 20 02:55 .. Dec 27 02:55
    const rPrev = Date.parse('2026-12-20T02:55:00Z') // exact past cycle: Dec 13 02:55 .. Dec 20 02:55

    // Merge anchors within ±10 min jitter and keep peak used%
    let anchors = upsertCycleAnchor([], rPrev, 60, 40, Date.parse('2026-12-18T00:00:00Z'))
    anchors = upsertCycleAnchor(anchors, rPrev + 120_000, 92, 8, Date.parse('2026-12-19T12:00:00Z'))
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0].usedPercent, 92)
    assert.equal(anchors[0].remainingPercent, 8)

    const recs = [
      // Current cycle (Dec 20 03:30)
      priceCall(makeCall({ id: 'c-cur', t: '2026-12-20T03:30:00Z', ts: Date.parse('2026-12-20T03:30:00Z'), account: 'alpha@example.com', in: 1000, out: 500, cache_read: 0 })),
      // Exact previous cycle (Dec 17)
      priceCall(makeCall({ id: 'c-prev', t: '2026-12-17T10:00:00Z', ts: Date.parse('2026-12-17T10:00:00Z'), account: 'alpha@example.com', in: 50_000, out: 10_000, cache_read: 40_000 })),
      // Earlier historical cycle (Dec 09 -> retroactively inferred Dec 06 .. Dec 13)
      priceCall(makeCall({ id: 'c-old', t: '2026-12-09T10:00:00Z', ts: Date.parse('2026-12-09T10:00:00Z'), account: 'alpha@example.com', in: 20_000, out: 5_000, cache_read: 0 })),
    ]

    const quotas = {
      'alpha@example.com': {
        updatedAt: now,
        buckets: [
          {
            id: 'gemini-weekly',
            group: 'Gemini Models',
            window: 'weekly',
            remainingPercent: 100,
            usedPercent: 0,
            resetsAt: rCurrent,
          },
        ],
      },
    }

    const hist = computeAccountCycleHistory(recs, quotas, { 'alpha@example.com': anchors }, now)
    assert.equal(hist.accounts.length, 1)
    const g = hist.accounts[0]
    assert.equal(g.email, 'alpha@example.com')
    assert.equal(g.cycles.length, 3)
    // Newest-first: current -> exact prev -> inferred older
    assert.equal(g.cycles[0].current, true)
    assert.equal(g.cycles[0].estimated, false)
    assert.equal(g.cycles[0].tokens, 1500)

    assert.equal(g.cycles[1].current, false)
    assert.equal(g.cycles[1].estimated, false)
    assert.equal(g.cycles[1].tokens, 100_000)
    assert.equal(g.cycles[1].usedPercent, 92)

    assert.equal(g.cycles[2].current, false)
    assert.equal(g.cycles[2].estimated, true)
    assert.equal(g.cycles[2].tokens, 25_000)

    // Max quota estimation prefers reliable usedPercent (>=10%) ratio over low-progress or peak
    const estRatio = estimateAccountMaxQuota(g, 'tokens')
    assert.ok(estRatio)
    assert.equal(estRatio.basis, 'ratio')
    assert.equal(estRatio.ratioPct, 92)
    assert.ok(Math.abs(estRatio.value - 100_000 / 0.92) < 1)

    // Falls back to peak completed cycle when only tiny <10% usedPercent exists
    const estPeak = estimateAccountMaxQuota(
      {
        email: 'beta@example.com',
        totalTokens: 330_000,
        totalCalls: 100,
        totalCost: 50,
        cycles: [
          { ...g.cycles[0], tokens: 6_000, usedPercent: 2, remainingPercent: 98 },
          { ...g.cycles[1], tokens: 324_000, usedPercent: undefined, remainingPercent: undefined },
        ],
      },
      'tokens',
    )
    assert.ok(estPeak)
    assert.equal(estPeak.basis, 'peak')
    assert.equal(estPeak.value, 324_000)

    // Floating max responds to cache hit rate via weighted token units (immune to unpriced calls)
    const highCacheCycle = { ...g.cycles[1], tokens: 300_000_000, input: 6_000_000, output: 1_500_000, cache: 292_500_000, cost: 90, calls: 1000, usedPercent: undefined }
    const lowCacheCycle = { ...g.cycles[1], tokens: 300_000_000, input: 24_000_000, output: 1_500_000, cache: 274_500_000, cost: 10, calls: 1000, usedPercent: undefined }
    assert.ok((cycleCacheHitRate(highCacheCycle) || 0) > (cycleCacheHitRate(lowCacheCycle) || 0))
    const hiMax = projectCycleFloatingMax(highCacheCycle, 'tokens', 56_000_000, 112, 310_000_000)
    const loMax = projectCycleFloatingMax(lowCacheCycle, 'tokens', 56_000_000, 112, 310_000_000)
    assert.ok(hiMax > loMax)
  })
})
