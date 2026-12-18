import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  agyConversationDbPath,
  agyRootDirFromTranscript,
  readAgyFile,
  readAgyRootAuthTimeline,
  type AgyAuthEvent,
} from './agy.ts'
import { readClaudeFile } from './claude.ts'
import { readCodexFile } from './codex.ts'
import { readDshFile } from './dsh.ts'
import { readOpenCodeFile } from './opencode.ts'
import { readPiFile } from './pi.ts'
import type { DiscoveredFile, ParsedCall } from './types.ts'

export interface ScanOptions {
  homeDir?: string
  scanWsl?: boolean
  extraLogDirs?: string
  force?: boolean
}

export interface ScanResult {
  calls: ParsedCall[]
  filesScanned: number
  filesCached: number
  durationMs: number
  agentsFound: string[]
}

interface CacheEntry {
  mtimeMs: number
  size: number
  extraFingerprint: string
  calls: ParsedCall[]
}

function safeReaddir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

function safeStat(filePath: string): fs.Stats | null {
  try {
    return fs.statSync(filePath)
  } catch {
    return null
  }
}

function walkFiles(
  rootDir: string,
  agent: string,
  predicate: (name: string, fullPath: string) => boolean,
  out: DiscoveredFile[],
  maxDepth = 8,
): void {
  if (maxDepth < 0) return
  const entries = safeReaddir(rootDir)
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, agent, predicate, out, maxDepth - 1)
    } else if (entry.isFile() && predicate(entry.name, full)) {
      const st = safeStat(full)
      if (!st || st.size === 0) continue
      out.push({
        agent,
        path: full,
        mtimeMs: st.mtimeMs,
        size: st.size,
      })
    }
  }
}

function agyAuthLogFingerprint(rootDir: string): string {
  const logDir = path.join(rootDir, 'log')
  const entries = safeReaddir(logDir)
  let count = 0
  let newest = 0
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.log')) continue
    count++
    const st = safeStat(path.join(logDir, e.name))
    if (st && st.mtimeMs > newest) newest = st.mtimeMs
  }
  return `${count}:${Math.round(newest)}`
}

function discoverAgyRoot(baseDir: string, out: DiscoveredFile[], seenRoots?: Set<string>): void {
  const resolved = path.resolve(baseDir)
  if (seenRoots) {
    if (seenRoots.has(resolved)) return
    seenRoots.add(resolved)
  }
  const brainDir = path.join(baseDir, 'brain')
  const brainEntries = safeReaddir(brainDir)
  if (!brainEntries.length) return
  const authFp = agyAuthLogFingerprint(baseDir)
  for (const entry of brainEntries) {
    if (!entry.isDirectory()) continue
    const logsDir = path.join(brainDir, entry.name, '.system_generated', 'logs')
    const fullPath = path.join(logsDir, 'transcript_full.jsonl')
    const compactPath = path.join(logsDir, 'transcript.jsonl')
    const target = fs.existsSync(fullPath) ? fullPath : fs.existsSync(compactPath) ? compactPath : ''
    if (!target) continue
    const st = safeStat(target)
    if (!st || st.size === 0) continue

    const dbPath = agyConversationDbPath(target)
    const dbSt = safeStat(dbPath)
    const walSt = safeStat(`${dbPath}-wal`)
    const extraFingerprint = `${dbSt?.mtimeMs || 0}:${dbSt?.size || 0}:${walSt?.mtimeMs || 0}:${walSt?.size || 0}:${authFp}`

    out.push({
      agent: 'agy',
      path: target,
      mtimeMs: st.mtimeMs,
      size: st.size,
      extraFingerprint,
    })
  }
}

function discoverOrcaAgySessions(sessionsRoot: string, out: DiscoveredFile[], seenRoots?: Set<string>): void {
  for (const d of safeReaddir(sessionsRoot)) {
    if (d.isDirectory()) {
      discoverAgyRoot(path.join(sessionsRoot, d.name), out, seenRoots)
    }
  }
}

const DSH_FILE_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd|\.zst)?$/

/**
 * Discovers DeepSeek Harness sessions under `<dshDir>/sessions/<project>/<sessionId>/`,
 * keeping only the highest format version (or newest file) per session folder so migrated
 * older copies (`session.jsonl` alongside `session.v4.jsonl.zstd`) are never double-counted.
 */
function discoverDshRoot(dshDir: string, out: DiscoveredFile[]): void {
  const sessionsDir = path.join(dshDir, 'sessions')
  for (const proj of safeReaddir(sessionsDir)) {
    if (!proj.isDirectory()) continue
    const projPath = path.join(sessionsDir, proj.name)
    for (const sess of safeReaddir(projPath)) {
      if (!sess.isDirectory()) continue
      const sessPath = path.join(projPath, sess.name)
      let best: { file: DiscoveredFile; gen: number } | null = null
      for (const entry of safeReaddir(sessPath)) {
        if (!entry.isFile()) continue
        const m = DSH_FILE_RE.exec(entry.name)
        if (!m) continue
        const gen = m[1] ? Number.parseInt(m[1], 10) : 0
        const full = path.join(sessPath, entry.name)
        const st = safeStat(full)
        if (!st || st.size === 0) continue
        if (!best || gen > best.gen || (gen === best.gen && st.mtimeMs > best.file.mtimeMs)) {
          best = {
            gen,
            file: { agent: 'dsh', path: full, mtimeMs: st.mtimeMs, size: st.size },
          }
        }
      }
      if (best) out.push(best.file)
    }
  }
}

function discoverForHome(home: string, out: DiscoveredFile[], seenAgyRoots?: Set<string>): void {
  // 1. Claude Code
  walkFiles(
    path.join(home, '.claude', 'projects'),
    'claude',
    (name) => name.endsWith('.jsonl'),
    out,
    6,
  )

  // 2. Codex
  walkFiles(
    path.join(home, '.codex', 'sessions'),
    'codex',
    (name) => name.endsWith('.jsonl'),
    out,
    6,
  )

  // 3. Antigravity CLI / Desktop / Orca isolated agy-sessions / T3 Code antigravity-acp
  for (const app of ['antigravity-cli', 'antigravity', 'antigravity-insiders']) {
    discoverAgyRoot(path.join(home, '.gemini', app), out, seenAgyRoots)
  }
  for (const orcaSessionsDir of [
    path.join(home, 'AppData', 'Roaming', 'orca', 'agy-sessions'),
    path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'),
    path.join(home, '.config', 'orca', 'agy-sessions'),
  ]) {
    discoverOrcaAgySessions(orcaSessionsDir, out, seenAgyRoots)
  }
  for (const sub of ['userdata', 'dev']) {
    const t3Base = path.join(home, '.t3', sub, 'providers', 'antigravity')
    for (const d of safeReaddir(t3Base)) {
      if (d.isDirectory()) {
        discoverAgyRoot(path.join(t3Base, d.name, 'antigravity-acp'), out, seenAgyRoots)
      }
    }
  }

  // 4. Pi & OMP
  walkFiles(
    path.join(home, '.pi', 'agent', 'sessions'),
    'pi',
    (name) => name.endsWith('.jsonl'),
    out,
    6,
  )
  walkFiles(
    path.join(home, '.omp', 'agent', 'sessions'),
    'omp',
    (name) => name.endsWith('.jsonl'),
    out,
    6,
  )

  // 5. DeepSeek Harness (dsh)
  const dshRoot = process.env.DSH_HOME && home === os.homedir() ? process.env.DSH_HOME : path.join(home, '.dsh')
  discoverDshRoot(dshRoot, out)

  // 6. OpenCode
  walkFiles(
    path.join(home, '.local', 'share', 'opencode', 'storage', 'message'),
    'opencode',
    (name) => name.endsWith('.json'),
    out,
    5,
  )
}

let cachedWslHomes: { at: number; homes: string[] } | null = null

function discoverWslHomes(): string[] {
  if (process.platform !== 'win32') return []
  const now = Date.now()
  if (cachedWslHomes && now - cachedWslHomes.at < 300_000) {
    return cachedWslHomes.homes
  }
  const homes: string[] = []
  try {
    const raw = execFileSync('wsl.exe', ['-l', '-q'], {
      timeout: 1500,
      windowsHide: true,
    })
    // wsl.exe -l -q outputs UTF-16LE on Windows
    const text = raw.includes(0) ? raw.toString('utf16le') : raw.toString('utf8')
    const distros = text
      .split(/\r?\n/)
      .map((s) => s.replace(/\0/g, '').trim())
      .filter((s) => s && !s.startsWith('docker-desktop'))

    for (const distro of distros) {
      const homeRoot = `\\\\wsl.localhost\\${distro}\\home`
      for (const u of safeReaddir(homeRoot)) {
        if (u.isDirectory()) {
          homes.push(path.join(homeRoot, u.name))
        }
      }
    }
  } catch {
    // WSL not installed or unavailable
  }
  cachedWslHomes = { at: now, homes }
  return homes
}

function parseExtraDirs(raw?: string): { agent: string; dir: string }[] {
  if (!raw || !raw.trim()) return []
  const out: { agent: string; dir: string }[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const agent = trimmed.slice(0, eq).trim().toLowerCase()
    const dir = trimmed.slice(eq + 1).trim()
    if (agent && dir) out.push({ agent, dir })
  }
  return out
}

function readByAgent(file: DiscoveredFile, agyTimelines: Map<string, AgyAuthEvent[]>): ParsedCall[] {
  switch (file.agent) {
    case 'claude':
      return readClaudeFile(file.path)
    case 'codex':
      return readCodexFile(file.path)
    case 'agy': {
      const rootDir = agyRootDirFromTranscript(file.path)
      let tl = agyTimelines.get(rootDir)
      if (!tl) {
        tl = readAgyRootAuthTimeline(rootDir)
        agyTimelines.set(rootDir, tl)
      }
      return readAgyFile(file.path, tl)
    }
    case 'pi':
      return readPiFile(file.path, 'pi')
    case 'omp':
      return readPiFile(file.path, 'omp')
    case 'dsh':
      return readDshFile(file.path)
    case 'opencode':
      return readOpenCodeFile(file.path)
    default:
      return []
  }
}

/**
 * Stateful incremental local session log scanner.
 * Unchanged files (same mtimeMs + size + extraFingerprint) are served from memory in O(1).
 */
export class LocalLogScanner {
  private cache = new Map<string, CacheEntry>()

  clearCache(): void {
    this.cache.clear()
  }

  scan(options: ScanOptions = {}): ScanResult {
    const started = Date.now()
    const home = options.homeDir || os.homedir()
    const discovered: DiscoveredFile[] = []
    const seenAgyRoots = new Set<string>()

    discoverForHome(home, discovered, seenAgyRoots)

    // Custom OS app-data env overrides (Windows APPDATA / LOCALAPPDATA, Linux XDG_CONFIG_HOME)
    if (!options.homeDir) {
      if (process.env.APPDATA) {
        discoverOrcaAgySessions(path.join(process.env.APPDATA, 'orca', 'agy-sessions'), discovered, seenAgyRoots)
      }
      if (process.env.XDG_CONFIG_HOME) {
        discoverOrcaAgySessions(path.join(process.env.XDG_CONFIG_HOME, 'orca', 'agy-sessions'), discovered, seenAgyRoots)
      }
      if (process.env.LOCALAPPDATA) {
        walkFiles(
          path.join(process.env.LOCALAPPDATA, 'opencode', 'storage', 'message'),
          'opencode',
          (name) => name.endsWith('.json'),
          discovered,
          5,
        )
      }
    }

    // Optional WSL homes on Windows
    if (options.scanWsl !== false && !options.homeDir && process.platform === 'win32') {
      for (const wslHome of discoverWslHomes()) {
        discoverForHome(wslHome, discovered, seenAgyRoots)
      }
    }

    // Optional user-configured extra directories
    for (const extra of parseExtraDirs(options.extraLogDirs)) {
      if (extra.agent === 'agy') {
        discoverAgyRoot(extra.dir, discovered, seenAgyRoots)
      } else if (extra.agent === 'opencode') {
        walkFiles(extra.dir, 'opencode', (name) => name.endsWith('.json'), discovered, 5)
      } else {
        walkFiles(
          extra.dir,
          extra.agent,
          (name) => name.endsWith('.jsonl') || name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl.zst'),
          discovered,
          6,
        )
      }
    }

    const activePaths = new Set<string>()
    let filesScanned = 0
    let filesCached = 0
    const dedup = new Map<string, ParsedCall>()
    const agentsSet = new Set<string>()
    const agyTimelines = new Map<string, AgyAuthEvent[]>()

    for (const file of discovered) {
      activePaths.add(file.path)
      const fp = file.extraFingerprint || ''
      const prev = !options.force ? this.cache.get(file.path) : undefined
      let fileCalls: ParsedCall[]

      if (prev && prev.mtimeMs === file.mtimeMs && prev.size === file.size && prev.extraFingerprint === fp) {
        fileCalls = prev.calls
        filesCached++
      } else {
        fileCalls = readByAgent(file, agyTimelines)
        this.cache.set(file.path, {
          mtimeMs: file.mtimeMs,
          size: file.size,
          extraFingerprint: fp,
          calls: fileCalls,
        })
        filesScanned++
      }

      for (const c of fileCalls) {
        agentsSet.add(c.agent)
        const existing = dedup.get(c.id)
        if (!existing || c.ts >= existing.ts) {
          dedup.set(c.id, c)
        }
      }
    }

    // Prune deleted files from cache
    for (const p of this.cache.keys()) {
      if (!activePaths.has(p)) {
        this.cache.delete(p)
      }
    }

    const calls = Array.from(dedup.values()).sort((a, b) => b.ts - a.ts)

    return {
      calls,
      filesScanned,
      filesCached,
      durationMs: Date.now() - started,
      agentsFound: Array.from(agentsSet).sort(),
    }
  }
}
