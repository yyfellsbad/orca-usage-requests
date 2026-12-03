import { assert, describe, test } from 'orca/testing'
import {
  parseAgyErrorStdout,
  parseAgyUsageStdout,
  statusBarQuotaText,
  statusBarQuotaTone,
  summarizeAgyQuota,
  toProfileQuotaCache,
} from '../agy-quota.ts'

describe('Antigravity CLI quota parser', () => {
  test('parses official agy -p /usage --output-format json envelope with noisy prefix lines', () => {
    const stdout = [
      'some debug log line',
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            description: 'Within each group, models share a weekly limit and a 5-hour limit.',
            groups: [
              {
                name: 'Gemini Models',
                description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon',
                buckets: [
                  {
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.55617,
                    reset_time: '2026-12-08T07:02:56Z',
                  },
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remaining_fraction: 0.8604,
                    reset_time: '2026-12-02T08:13:48Z',
                  },
                  {
                    id: 'unmetered',
                    name: 'Disabled Bucket',
                    disabled: true,
                    remaining_fraction: 1,
                  },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [
                  {
                    id: '3p-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 1,
                    reset_time: '1970-01-01T00:00:00Z',
                  },
                ],
              },
            ],
          },
        },
      }),
    ].join('\n')

    const parsed = parseAgyUsageStdout(stdout)
    assert.ok(parsed)
    assert.equal(parsed.groups.length, 2)
    assert.equal(parsed.groups[0].buckets.length, 2)
    assert.equal(parsed.groups[0].buckets[0].remainingPercent, 56)
    assert.equal(parsed.groups[0].buckets[0].usedPercent, 44)
    assert.ok(parsed.groups[0].buckets[0].resetsAt && parsed.groups[0].buckets[0].resetsAt > 0)
    // Epoch-0 reset_time for full unstarted bucket normalizes to null
    assert.equal(parsed.groups[1].buckets[0].resetsAt, null)
    assert.equal(parsed.groups[1].buckets[0].remainingPercent, 100)

    const summary = summarizeAgyQuota(parsed)
    assert.ok(summary.includes('Gemini 7d 56%'))
    assert.ok(summary.includes('Gemini 5h 86%'))
    assert.equal(statusBarQuotaText(parsed), 'AG 5h 86% · 7d 56%')
    assert.equal(statusBarQuotaTone(parsed), 'neutral')

    const cache = toProfileQuotaCache(parsed, 1700000000000)
    assert.equal(cache.updatedAt, 1700000000000)
    assert.equal(cache.buckets.length, 3)
    assert.equal(cache.buckets[0].id, 'gemini-weekly')
    assert.equal(cache.buckets[0].remainingPercent, 56)
    assert.equal(cache.buckets[2].resetsAt, null)
  })

  test('statusBarQuotaTone escalates to warning and danger as quota depletes', () => {
    const warnReading = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'g5h', name: '5h', window: '5h', remaining_fraction: 0.2 }],
              },
            ],
          },
        },
      }),
    )
    assert.equal(statusBarQuotaText(warnReading), 'AG 5h 20%')
    assert.equal(statusBarQuotaTone(warnReading), 'warning')

    const dangerReading = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'g5h', name: '5h', window: '5h', remaining_fraction: 0.05 }],
              },
            ],
          },
        },
      }),
    )
    assert.equal(statusBarQuotaText(dangerReading), 'AG 5h 5%')
    assert.equal(statusBarQuotaTone(dangerReading), 'danger')
  })

  test('extracts ERROR envelope message cleanly', () => {
    const err = parseAgyErrorStdout(JSON.stringify({ status: 'ERROR', error: 'Not logged in' }))
    assert.equal(err, 'Not logged in')
  })
})
