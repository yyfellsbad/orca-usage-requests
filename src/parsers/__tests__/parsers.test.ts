import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { assert, describe, test } from 'orca/testing'
import { parseAgyJsonl, resolveAgyAccountAt } from '../agy.ts'
import { parseClaudeJsonl } from '../claude.ts'
import { parseCodexJsonl } from '../codex.ts'
import { decompressZstdFrames, parseDshJsonl } from '../dsh.ts'
import { LocalLogScanner } from '../index.ts'
import { parseOpenCodeJson } from '../opencode.ts'
import { parsePiJsonl } from '../pi.ts'

describe('Local agent session parsers', () => {
  test('Claude Code collapses streaming revisions for the same message/request ID', () => {
    const jsonl = [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-12-01T10:00:00.000Z',
        sessionId: 'sess-1',
        message: { role: 'user', content: 'hi' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T10:00:03.000Z',
        sessionId: 'sess-1',
        requestId: 'req_1',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-01T10:00:05.000Z',
        sessionId: 'sess-1',
        requestId: 'req_1',
        message: {
          id: 'msg_1',
          role: 'assistant',
          model: 'claude-sonnet-4-20250514',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 100,
            output_tokens: 180,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 50,
            output_tokens_details: { thinking_tokens: 40 },
          },
        },
      }),
    ].join('\n')

    const calls = parseClaudeJsonl(jsonl, '/home/me/.claude/projects/demo/sess-1.jsonl')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].out, 180)
    assert.equal(calls[0].in, 100)
    assert.equal(calls[0].cache_read, 500)
    assert.equal(calls[0].cache_write, 50)
    assert.equal(calls[0].reasoning, 40)
    assert.equal(calls[0].ms, 5000)
    assert.equal(calls[0].stop, 'end_turn')
  })

  test('Codex deducts cached_input_tokens and deduplicates repeated token_count snapshots', () => {
    const jsonl = [
      JSON.stringify({
        timestamp: '2026-12-01T10:00:00Z',
        type: 'session_meta',
        payload: { id: 'cx-1', model_provider: 'openai', cwd: '/repo' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:01Z',
        type: 'turn_context',
        payload: { model: 'gpt-5-codex', effort: 'high' },
      }),
      JSON.stringify({
        timestamp: '2026-12-01T10:00:06Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 50 },
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 50 },
          },
        },
      }),
      // Duplicate cumulative snapshot should be skipped
      JSON.stringify({
        timestamp: '2026-12-01T10:00:07Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 50 },
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200, reasoning_output_tokens: 50 },
          },
        },
      }),
    ].join('\n')

    const calls = parseCodexJsonl(jsonl, '/home/me/.codex/sessions/2026/12/01/rollout-1.jsonl')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].in, 200)
    assert.equal(calls[0].cache_read, 800)
    assert.equal(calls[0].out, 200)
    assert.equal(calls[0].reasoning, 50)
    assert.equal(calls[0].effort, 'high')
    assert.equal(calls[0].model, 'gpt-5-codex')
  })

  test('Antigravity CLI parses transcript model steps and optional DB timing metadata', () => {
    const jsonl = [
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z' }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T10:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4000,
        cache_read_tokens: 20000,
        output_tokens: 350,
      }),
    ].join('\n')

    const meta = new Map([[1, { ms: 6200, ttftMs: 1800 }]])
    const calls = parseAgyJsonl(jsonl, '/home/.gemini/antigravity-cli/brain/conv-42/.system_generated/logs/transcript.jsonl', meta)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].agent, 'agy')
    assert.equal(calls[0].model, 'gemini-4-neon-high')
    assert.equal(calls[0].in, 4000)
    assert.equal(calls[0].cache_read, 20000)
    assert.equal(calls[0].out, 350)
    assert.equal(calls[0].ms, 6200)
    assert.equal(calls[0].ttft_ms, 1800)
    assert.equal(calls[0].session, 'conv-42')
  })

  test('Pi skips inherited parent entries before fork timestamp and captures errors', () => {
    const jsonl = [
      JSON.stringify({
        type: 'session',
        timestamp: '2026-12-01T10:05:00.000Z',
        parentSession: 'parent.jsonl',
        cwd: '/work',
      }),
      // Inherited entry before fork timestamp — must be ignored
      JSON.stringify({
        type: 'message',
        id: 'old-1',
        timestamp: '2026-12-01T10:01:00.000Z',
        message: { role: 'assistant', provider: 'openai', model: 'gpt-5', usage: { input: 100, output: 20 } },
      }),
      // New error entry after fork
      JSON.stringify({
        type: 'message',
        id: 'err-1',
        timestamp: '2026-12-01T10:06:00.000Z',
        message: {
          role: 'assistant',
          provider: 'xiaomi',
          model: 'mimo-v2.5-pro',
          stopReason: 'error',
          errorMessage: '401: Invalid API Key',
          durationMs: 120,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    ].join('\n')

    const calls = parsePiJsonl(jsonl, '/home/.pi/agent/sessions/s1.jsonl', 'pi')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].failed, true)
    assert.equal(calls[0].status, 401)
    assert.equal(calls[0].ms, 120)
  })

  test('DeepSeek Harness parses v4 camelCase usage, drops seeded events, and decompresses multi-frame zstd', () => {
    const line0 = JSON.stringify({ type: 'session', id: 'dsh-1', version: 4, isSeeded: true, cwd: '/proj' })
    const line1 = JSON.stringify({
      type: 'assistant/message',
      seq: 1,
      time: 1796119200000,
      data: {
        usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
        message: { source: { model: 'deepseek-flash', provider: 'deepseek-official' } },
      },
    })
    const line2 = JSON.stringify({ type: 'session/end-seed', data: { inherited: true } })
    const line3 = JSON.stringify({ type: 'user/message', seq: 2, time: 1796119250000 })
    const line4 = JSON.stringify({
      type: 'assistant/message',
      seq: 3,
      time: 1796119260000,
      data: {
        usage: { inputTokens: 3118, outputTokens: 878, cacheReadTokens: 7168, cacheWriteTokens: 0 },
        stream: [{ type: 'chunk', time: 1796119252500 }],
        message: {
          id: 'msg-dsh-1',
          source: {
            model: 'deepseek-flash',
            provider: 'deepseek-official',
            replayState: { response: { responseModel: 'deepseek-flash-0324', model: 'deepseek-flash' } },
          },
        },
      },
    })

    const jsonl = [line0, line1, line2, line3, line4].join('\n')
    const calls = parseDshJsonl(jsonl, '/home/.dsh/sessions/proj/dsh-1/session.v4.jsonl')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].in, 3118)
    assert.equal(calls[0].out, 878)
    assert.equal(calls[0].cache_read, 7168)
    assert.equal(calls[0].providerName, 'DeepSeek')
    assert.equal(calls[0].served, 'deepseek-flash-0324')
    assert.equal(calls[0].swapped, true)
    assert.equal(calls[0].ms, 10_000)
    assert.equal(calls[0].ttft_ms, 2500)

    // Verify concatenated multi-frame zstd round-trip if runtime supports zstd
    const compress = (zlib as unknown as { zstdCompressSync?: (input: Uint8Array) => Buffer }).zstdCompressSync
    if (typeof compress === 'function') {
      const f1 = compress(Buffer.from(`${line0}\n${line1}\n${line2}\n`))
      const f2 = compress(Buffer.from(`${line3}\n${line4}\n`))
      const joined = Buffer.concat([f1, f2])
      const restored = decompressZstdFrames(joined)
      const zCalls = parseDshJsonl(restored, '/home/.dsh/sessions/proj/dsh-1/session.v4.jsonl.zstd')
      assert.equal(zCalls.length, 1)
      assert.equal(zCalls[0].in, 3118)
    }
  })

  test('OpenCode parses assistant message JSON with reported cost and duration', () => {
    const json = JSON.stringify({
      id: 'msg-oc-1',
      sessionID: 'ses-oc-1',
      role: 'assistant',
      modelID: 'claude-sonnet-4',
      providerID: 'anthropic',
      cost: 0.042,
      time: { created: 1796119200000, completed: 1796119204500 },
      tokens: { input: 1200, output: 300, reasoning: 50, cache: { read: 5000, write: 200 } },
    })

    const calls = parseOpenCodeJson(json, '/home/.local/share/opencode/storage/message/ses-oc-1/msg-oc-1.json')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].agent, 'opencode')
    assert.equal(calls[0].reportedCost, 0.042)
    assert.equal(calls[0].ms, 4500)
    assert.equal(calls[0].cache_read, 5000)
  })

  test('LocalLogScanner discovers Orca isolated agy-sessions transcripts alongside legacy CLI root', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-req-orca-agy-'))
    try {
      const logsDir = path.join(
        tmpHome,
        'AppData',
        'Roaming',
        'orca',
        'agy-sessions',
        'a1b2c3d4e5f60718',
        'brain',
        'conv-orca-1',
        '.system_generated',
        'logs',
      )
      fs.mkdirSync(logsDir, { recursive: true })
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          status: 'DONE',
          created_at: '2026-12-10T06:40:00Z',
          model: 'gemini-4-neon-high',
          input_tokens: 5500,
          cache_read_tokens: 76000,
          output_tokens: 750,
        }) + '\n',
        'utf8',
      )

      const scanner = new LocalLogScanner()
      const res = scanner.scan({ homeDir: tmpHome, scanWsl: false })
      assert.equal(res.calls.length, 1)
      assert.equal(res.calls[0].agent, 'agy')
      assert.equal(res.calls[0].session, 'conv-orca-1')
      assert.equal(res.calls[0].in, 5500)
      assert.equal(res.calls[0].cache_read, 76000)
      assert.equal(res.calls[0].out, 750)

      // Adding root auth log re-attributes in-memory WITHOUT re-parsing the transcript
      const rootLogDir = path.join(tmpHome, 'AppData', 'Roaming', 'orca', 'agy-sessions', 'a1b2c3d4e5f60718', 'log')
      fs.mkdirSync(rootLogDir, { recursive: true })
      fs.writeFileSync(
        path.join(rootLogDir, 'acp-server-20261210_143000-1234.log'),
        'I1210 14:30:01 server_oauth.go:314] applyAuthResult: email=Alpha@Example.com, authMethod=consumer\n',
        'utf8',
      )
      const attributed = scanner.scan({ homeDir: tmpHome, scanWsl: false })
      assert.equal(attributed.filesScanned, 0)
      assert.equal(attributed.filesCached, 1)
      assert.equal(attributed.changed, true)
      assert.equal(attributed.calls[0].account, 'alpha@example.com')

      // Subsequent unchanged scan returns fast 0-change result
      const unchanged = scanner.scan({ homeDir: tmpHome, scanWsl: false })
      assert.equal(unchanged.changed, false)
      assert.equal(unchanged.filesScanned, 0)

      // Disk cache restores parsed index across fresh scanner instances
      const cacheFile = path.join(tmpHome, 'index.json.gz')
      const s1 = new LocalLogScanner({ cacheFilePath: cacheFile })
      const first = s1.scan({ homeDir: tmpHome, scanWsl: false })
      assert.equal(first.filesScanned, 1)
      s1.flushDiskCacheSync()
      s1.dispose()

      const s2 = new LocalLogScanner({ cacheFilePath: cacheFile })
      const second = s2.scan({ homeDir: tmpHome, scanWsl: false })
      assert.equal(second.filesScanned, 0)
      assert.equal(second.filesCached, 1)
      assert.equal(second.calls.length, 1)
      assert.equal(second.calls[0].account, 'alpha@example.com')
      s2.dispose()

      // Multi-account timeline resolves chronologically
      const tl = [
        { ts: Date.parse('2026-12-10T01:00:00Z'), email: 'first@example.com' },
        { ts: Date.parse('2026-12-10T05:00:00Z'), email: 'second@example.com' },
      ]
      assert.equal(resolveAgyAccountAt(tl, Date.parse('2026-12-10T02:30:00Z')), 'first@example.com')
      assert.equal(resolveAgyAccountAt(tl, Date.parse('2026-12-10T06:00:00Z')), 'second@example.com')
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
