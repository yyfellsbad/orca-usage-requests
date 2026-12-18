import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  hasActiveAgyTurn,
  loadProfileMeta,
  parseOrcaAgyAccountsJson,
  parseTokenEmailFromLogText,
  readTokenIdentityFromLogs,
  saveProfileMeta,
  vaultTargetFor,
} from '../agy-account.ts'

describe('Antigravity account switcher helpers', () => {
  it('normalizes vault target names to lowercase trimmed email format', () => {
    assert.equal(vaultTargetFor('  User.Name@Example.COM  '), 'antigravity-switch-profile:user.name@example.com')
  })

  it('extracts latest valid email from agy logs and ignores empty or quoted placeholders', () => {
    const log = [
      "2026-12-01T10:00:00Z INFO applyAuthResult: email=''",
      '2026-12-01T10:00:01Z INFO applyAuthResult: email=first.user@example.com, tier=pro',
      "2026-12-01T10:00:02Z INFO applyAuthResult: email=''",
      '2026-12-01T10:00:05Z INFO applyAuthResult: email=Second_User+tag@Example.Org status=ok',
    ].join('\n')
    assert.equal(parseTokenEmailFromLogText(log), 'second_user+tag@example.org')
  })

  it('returns null when log contains only empty email placeholders', () => {
    assert.equal(parseTokenEmailFromLogText("INFO applyAuthResult: email=''\nINFO applyAuthResult: email=none"), null)
  })

  it('reads newest log file containing valid email identity', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-log-'))
    try {
      const older = path.join(tmp, 'acp-1.log')
      const newerEmpty = path.join(tmp, 'acp-2.log')
      fs.writeFileSync(older, 'INFO applyAuthResult: email=alpha@example.com\n', 'utf8')
      fs.writeFileSync(newerEmpty, "INFO applyAuthResult: email=''\n", 'utf8')
      const now = Date.now() / 1000
      fs.utimesSync(older, now - 10, now - 10)
      fs.utimesSync(newerEmpty, now, now)

      const found = readTokenIdentityFromLogs(0, tmp)
      assert.equal(found?.email, 'alpha@example.com')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('round-trips profile metadata atomically and normalizes email keys', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-meta-'))
    try {
      const metaFile = path.join(tmp, 'account-switch-profiles.json')
      saveProfileMeta(
        {
          'Alice@Example.com': {
            Email: 'Alice@Example.com',
            Alias: 'Main',
            ScopeHash: 'deadbeef1234',
            SavedAt: '2026-12-03 00:00:00',
          },
        },
        metaFile,
      )
      const loaded = loadProfileMeta(metaFile)
      assert.deepEqual(loaded['alice@example.com'], {
        Email: 'alice@example.com',
        Alias: 'Main',
        ScopeHash: 'deadbeef1234',
        SavedAt: '2026-12-03 00:00:00',
      })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('detects active streaming turn from recent transcript writes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-brain-'))
    try {
      const emptyGemini = path.join(tmp, 'gemini-empty')
      const logsDir = path.join(tmp, 'conv-1', '.system_generated', 'logs')
      fs.mkdirSync(logsDir, { recursive: true })
      const tr = path.join(logsDir, 'transcript.jsonl')
      fs.writeFileSync(tr, '{"turn":1}\n', 'utf8')

      const st = fs.statSync(tr)
      assert.equal(hasActiveAgyTurn({ geminiDir: emptyGemini, brainDir: tmp, nowMs: st.mtimeMs + 3_000 }), true)
      assert.equal(hasActiveAgyTurn({ geminiDir: emptyGemini, brainDir: tmp, nowMs: st.mtimeMs + 30_000 }), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('detects active desktop/CLI turn from non-empty .db-wal within 60s and ignores 0-byte WAL', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agy-wal-'))
    try {
      const convDir = path.join(tmp, 'antigravity', 'conversations')
      const emptyBrain = path.join(tmp, 'brain-empty')
      fs.mkdirSync(convDir, { recursive: true })

      // 0-byte WAL from read-only SQLite open must NOT trigger active turn
      const emptyWal = path.join(convDir, 'readonly.db-wal')
      fs.writeFileSync(emptyWal, Buffer.alloc(0))
      const emptySt = fs.statSync(emptyWal)
      assert.equal(hasActiveAgyTurn({ geminiDir: tmp, brainDir: emptyBrain, nowMs: emptySt.mtimeMs + 1_000 }), false)

      // Non-empty WAL written within 60s MUST trigger active turn, stale (>60s) must not
      const activeWal = path.join(convDir, 'active.db-wal')
      fs.writeFileSync(activeWal, Buffer.from('wal-frame-bytes'))
      const activeSt = fs.statSync(activeWal)
      assert.equal(hasActiveAgyTurn({ geminiDir: tmp, brainDir: emptyBrain, nowMs: activeSt.mtimeMs + 45_000 }), true)
      assert.equal(hasActiveAgyTurn({ geminiDir: tmp, brainDir: emptyBrain, nowMs: activeSt.mtimeMs + 65_000 }), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('parses official orca account list and select JSON payloads cleanly', () => {
    const listJson = JSON.stringify({
      ok: true,
      result: {
        antigravity: {
          accounts: [
            { id: 'acc-1', email: 'Alpha@Example.com', updatedAt: 1797127954853 },
            { id: 'acc-2', email: 'beta@example.com', updatedAt: 1797126686924 },
          ],
          activeAccountId: 'acc-1',
          selectedAccountId: 'acc-1',
          currentAccount: { email: 'Alpha@Example.com' },
        },
      },
    })
    const listParsed = parseOrcaAgyAccountsJson(listJson)
    assert.equal(listParsed.available, true)
    assert.equal(listParsed.accounts.length, 2)
    assert.equal(listParsed.selectedEmail, 'alpha@example.com')
    assert.equal(listParsed.currentEmail, 'alpha@example.com')

    const selectJson = JSON.stringify({
      ok: true,
      result: {
        accounts: [
          { id: 'acc-1', email: 'alpha@example.com' },
          { id: 'acc-2', email: 'beta@example.com' },
        ],
        activeAccountId: 'acc-2',
        selectedAccountId: 'acc-2',
        currentAccount: { email: 'beta@example.com' },
      },
    })
    const selectParsed = parseOrcaAgyAccountsJson(selectJson)
    assert.equal(selectParsed.available, true)
    assert.equal(selectParsed.selectedEmail, 'beta@example.com')
    assert.equal(selectParsed.activeEmail, 'beta@example.com')

    const errParsed = parseOrcaAgyAccountsJson(JSON.stringify({ ok: false, error: { message: 'Account not found' } }))
    assert.equal(errParsed.available, false)
    assert.equal(errParsed.error, 'Account not found')
  })
})
