import { assert, describe, test } from 'orca/testing'
import {
  detectExternalWeeklyReset,
  isTransientAgyNetworkError,
  needsWeeklyWakeup,
  parseAgyErrorStdout,
  parseAgyUsageStdout,
  planNextWeeklyWakeup,
  profileNeedsWeeklyWakeup,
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

  test('detects transient proxy/network errors eligible for automatic retry', () => {
    assert.equal(
      isTransientAgyNetworkError(
        'Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF',
      ),
      true,
    )
    assert.equal(isTransientAgyNetworkError('read tcp: connection reset by peer'), true)
    assert.equal(isTransientAgyNetworkError('net/http: TLS handshake timeout'), true)
    assert.equal(isTransientAgyNetworkError('You are not logged into Antigravity'), false)
  })

  test('needsWeeklyWakeup and profileNeedsWeeklyWakeup detect unstarted or expired Gemini 7d cycles only', () => {
    const now = Date.parse('2026-12-13T16:00:00Z')

    // 1. Active Gemini 7d with future reset_time -> not needed (even though 3p is 100% unstarted)
    const activeReading = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.45, reset_time: '2026-12-14T15:35:00Z' },
                ],
              },
              {
                name: 'Claude and GPT models',
                buckets: [{ id: '3p-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 1 }],
              },
            ],
          },
        },
      }),
    )
    const activeCheck = needsWeeklyWakeup(activeReading, now)
    assert.equal(activeCheck.needed, false)
    assert.equal(activeCheck.resetsAt, Date.parse('2026-12-14T15:35:00Z'))
    assert.equal(profileNeedsWeeklyWakeup(toProfileQuotaCache(activeReading!, now), now), false)

    // 2. Unstarted Gemini 7d (100% remaining, no reset_time) -> needed (unstarted)
    const unstartedReading = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 1 }],
              },
            ],
          },
        },
      }),
    )
    const unstartedCheck = needsWeeklyWakeup(unstartedReading, now)
    assert.equal(unstartedCheck.needed, true)
    assert.equal(unstartedCheck.reason, 'unstarted')
    assert.equal(profileNeedsWeeklyWakeup(toProfileQuotaCache(unstartedReading!, now), now), true)

    // 3. Expired Gemini 7d (cached reset_time in the past) -> needed (expired)
    const expiredReading = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.3, reset_time: '2026-12-13T15:35:00Z' },
                ],
              },
            ],
          },
        },
      }),
    )
    const expiredCheck = needsWeeklyWakeup(expiredReading, now)
    assert.equal(expiredCheck.needed, true)
    assert.equal(expiredCheck.reason, 'expired')
    assert.equal(profileNeedsWeeklyWakeup(toProfileQuotaCache(expiredReading!, now), now), true)
  })

  test('detectExternalWeeklyReset identifies unexpected early mid-week resets', () => {
    const now = Date.parse('2026-12-23T06:00:00Z')
    const ticking = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.62, reset_time: '2026-12-27T02:55:00Z' },
                ],
              },
            ],
          },
        },
      }),
    )
    const freshUnstarted = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 1 }],
              },
            ],
          },
        },
      }),
    )

    // Mid-week jump from 62% ticking to 100% unstarted -> external reset detected
    assert.equal(detectExternalWeeklyReset(ticking, freshUnstarted, now), true)
    // Already unstarted -> unstarted is NOT a new external reset
    assert.equal(detectExternalWeeklyReset(freshUnstarted, freshUnstarted, now), false)
    // Still ticking -> false
    assert.equal(detectExternalWeeklyReset(ticking, ticking, now), false)
  })

  test('planNextWeeklyWakeup picks earliest Orca-managed account and enforces low-frequency switch cooldowns', () => {
    const now = Date.parse('2026-12-20T05:00:00Z')
    const activeReset = Date.parse('2026-12-27T02:55:00Z')
    const otherReset = Date.parse('2026-12-20T15:35:00Z')

    const activeReading = parseAgyUsageStdout(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          name: 'usage',
          data: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.92, reset_time: new Date(activeReset).toISOString() },
                ],
              },
            ],
          },
        },
      }),
    )

    const otherQuota = {
      buckets: [
        {
          id: 'gemini-weekly',
          group: 'Gemini Models',
          window: 'weekly',
          remainingPercent: 3,
          usedPercent: 97,
          resetsAt: otherReset,
        },
      ],
      updatedAt: now - 3600_000,
    }

    // 1. Picks inactive Orca-managed account resetting sooner (otherReset + 90s)
    const plan1 = planNextWeeklyWakeup({
      now,
      activeEmail: 'a@example.com',
      activeReading,
      profiles: [
        { email: 'a@example.com', hasVaultCred: true, orcaManaged: true },
        { email: 'b@example.com', hasVaultCred: true, orcaManaged: true, lastQuota: otherQuota },
        { email: 'c@example.com', hasVaultCred: true, orcaManaged: false, lastQuota: { buckets: [{ id: 'gemini-weekly', group: 'Gemini Models', window: 'weekly', remainingPercent: 100, usedPercent: 0, resetsAt: null }], updatedAt: now } },
      ],
      accountQuotas: { 'b@example.com': otherQuota },
      attemptByEmail: {},
      lastAutoSwitchAt: 0,
    })
    assert.ok(plan1)
    assert.equal(plan1.email, 'b@example.com')
    assert.equal(plan1.isCrossAccount, true)
    assert.equal(plan1.dueNow, false)
    assert.equal(plan1.runAt, otherReset + 90_000)

    // 2. After otherReset + 90s passes, becomes dueNow=true (one-way switch)
    const planDue = planNextWeeklyWakeup({
      now: otherReset + 95_000,
      activeEmail: 'a@example.com',
      activeReading,
      profiles: [
        { email: 'a@example.com', hasVaultCred: true, orcaManaged: true },
        { email: 'b@example.com', hasVaultCred: true, orcaManaged: true, lastQuota: otherQuota },
      ],
      accountQuotas: { 'b@example.com': otherQuota },
      attemptByEmail: {},
      lastAutoSwitchAt: 0,
    })
    assert.ok(planDue)
    assert.equal(planDue.email, 'b@example.com')
    assert.equal(planDue.dueNow, true)
    assert.equal(planDue.reason, 'expired')

    // 3. Respects 4h global auto-switch cooldown (blocks rapid repeated switching)
    const recentSwitchAt = otherReset + 30_000
    const planCooled = planNextWeeklyWakeup({
      now: otherReset + 95_000,
      activeEmail: 'a@example.com',
      activeReading,
      profiles: [
        { email: 'a@example.com', hasVaultCred: true, orcaManaged: true },
        { email: 'b@example.com', hasVaultCred: true, orcaManaged: true, lastQuota: otherQuota },
      ],
      accountQuotas: { 'b@example.com': otherQuota },
      attemptByEmail: {},
      lastAutoSwitchAt: recentSwitchAt,
    })
    assert.ok(planCooled)
    assert.equal(planCooled.email, 'b@example.com')
    assert.equal(planCooled.dueNow, false)
    assert.equal(planCooled.runAt, recentSwitchAt + 4 * 60 * 60 * 1000)

    // 4. External reset check queues inactive Orca-managed account once idle & cooled down
    const planExt = planNextWeeklyWakeup({
      now,
      activeEmail: 'a@example.com',
      activeReading,
      profiles: [
        { email: 'a@example.com', hasVaultCred: true, orcaManaged: true },
        { email: 'b@example.com', hasVaultCred: true, orcaManaged: true, lastQuota: otherQuota },
      ],
      accountQuotas: { 'b@example.com': otherQuota },
      attemptByEmail: {},
      lastAutoSwitchAt: 0,
      pendingExternalCheckEmails: ['b@example.com'],
    })
    assert.ok(planExt)
    assert.equal(planExt.email, 'b@example.com')
    assert.equal(planExt.isCrossAccount, true)
    assert.equal(planExt.dueNow, true)
    assert.equal(planExt.reason, 'external_reset_check')

    // 5. Respects user snooze window (15m deferral when user is about to run a task)
    const snoozeUntil = otherReset + 95_000 + 15 * 60_000
    const planSnoozed = planNextWeeklyWakeup({
      now: otherReset + 95_000,
      activeEmail: 'a@example.com',
      activeReading,
      profiles: [
        { email: 'a@example.com', hasVaultCred: true, orcaManaged: true },
        { email: 'b@example.com', hasVaultCred: true, orcaManaged: true, lastQuota: otherQuota },
      ],
      accountQuotas: { 'b@example.com': otherQuota },
      attemptByEmail: {},
      snoozeUntilByEmail: { 'b@example.com': snoozeUntil },
      lastAutoSwitchAt: 0,
    })
    assert.ok(planSnoozed)
    assert.equal(planSnoozed.email, 'b@example.com')
    assert.equal(planSnoozed.dueNow, false)
    assert.equal(planSnoozed.runAt, snoozeUntil)
  })
})
