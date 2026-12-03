import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'

describe('Usage Requests worker', () => {
  test('activates, updates status bar, answers panel RPCs, and runs refresh command', async () => {
    const host = mockHost({
      settings: {
        defaultPeriod: 'today',
        refreshIntervalSec: 0,
        currency: 'USD',
        cnyRate: 7.2,
        inUncached: false,
        scanWsl: false,
        extraLogDirs: '',
      },
    })

    const w = await mountWorker(worker, { host })
    try {
      const cfg = await w.request('config.get')
      assert.equal(cfg.defaultPeriod, 'today')
      assert.equal(cfg.currency, 'USD')

      const ledger = await w.request('ledger.query', { period: '30d', limit: 5 })
      assert.equal(ledger.period, '30d')
      assert.equal(ledger.bucket, 'day')
      assert.ok(Array.isArray(ledger.rows))
      assert.ok(Array.isArray(ledger.series))
      assert.ok(ledger.series.length >= 28)

      const csvRes = await w.request('ledger.exportCsv', { period: 'today' })
      assert.ok(csvRes.filename.endsWith('.csv'))
      assert.ok(csvRes.csv.startsWith('\uFEFFTime,Agent,'))

      const cmdOut = await w.command('usageRequests.refresh')
      assert.equal(typeof cmdOut, 'string')
      assert.ok((cmdOut as string).includes('Refreshed'))
    } finally {
      await w.deactivate()
    }
  })
})
