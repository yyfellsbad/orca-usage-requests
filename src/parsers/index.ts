import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFile, execFileSync } from 'node:child_process'
import { priceCall } from '../core/pricing.ts'
import type { UsageRecord } from '../protocol.ts'
import {
  agyAuthTimelineSignature,
  agyConversationDbPath,
  agyRootDirFromTranscript,
  readAgyFile,
  readAgyRootAuthTimeline,
  resolveAgyAccountAt,
  type AgyAuthEvent,
} from './agy.ts'
import { readClaudeFile } from './claude.ts'
import { readCodexFile } from './codex.ts'
import { readDshFile } from './dsh.ts'
import { readOpenCodeFile } from './opencode.ts'
import { readPiFile } from './pi.ts'
import type { DiscoveredFile, ParsedCall } from './types.ts'

const DISK_CACHE_VERSION = 2

export interface ScannerOptions {
  /** Optional path to a gzipped JSON index file for instant cold-start reloads. */
  cacheFilePath?: string
}

export interface ScanOptions {
  homeDir?: string
  scanWsl?: boolean
  extraLogDirs?: string
  force?: boolean
}

export interface ScanResult {
  /** Priced usage records sorted newest-first (also compatible with ParsedCall). */
  calls: UsageRecord[]
  /** True when at least one file was parsed, re-attributed, or pruned since the previous scan. */
  changed: boolean
  filesScanned: number
  filesCached: number
  durationMs: number
  agentsFound: string[]
}

interface CacheEntry {
  agent: string
  mtimeMs: number
  size: number
  extraFingerprint: string
  authSig?: string
  records: UsageRecord[]
}

interface DiskCachePayload {
  v: number
  entries: Record<
    string,
    {
      a: string
      m: number
      s: number
      e: string
      u?: string
      r: Omit<UsageRecord, 'sourceFile'>[]
    }
  >
}

export function defaultScannerCachePath(): string {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'orca-usage-requests', 'index-v2.json.gz')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'orca-usage-requests', 'index-v2.json.gz')
  }
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
  return path.join(base, 'orca-usage-requests', 'index-v2.json.gz')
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

function discoverAgyRoot(baseDir: string, out: DiscoveredFile[], seenRoots?: Set<string>): void {
  const resolved = path.resolve(baseDir)
  if (seenRoots) {
    if (seenRoots.has(resolved)) return
    seenRoots.add(resolved)
  }
  const brainDir = path.join(baseDir, 'brain')
  const brainEntries = safeReaddir(brainDir)
  if (!brainEntries.length) return

  for (const entry of brainEntries) {
    if (!entry.isDirectory()) continue
    const logsDir = path.join(brainDir, entry.name, '.system_generated', 'logs')
    // Prefer compact `transcript.jsonl` (~44% smaller, identical MODEL usage fields); fall back to `transcript_full.jsonl`
    const compactPath = path.join(logsDir, 'transcript.jsonl')
    const compactSt = safeStat(compactPath)
    let target = ''
    let st: fs.Stats | null = null
    if (compactSt && compactSt.size > 0) {
      target = compactPath
      st = compactSt
    } else {
      const fullPath = path.join(logsDir, 'transcript_full.jsonl')
      const fullSt = safeStat(fullPath)
      if (fullSt && fullSt.size > 0) {
        target = fullPath
        st = fullSt
      }
    }
    if (!target || !st) continue

    const dbPath = agyConversationDbPath(target)
    const dbSt = safeStat(dbPath)
    const walSt = safeStat(`${dbPath}-wal`)
    // Auth timeline is tracked separately so routine CLI log writes never invalidate all conversation DB caches
    const extraFingerprint = `${dbSt?.mtimeMs || 0}:${dbSt?.size || 0}:${walSt?.mtimeMs || 0}:${walSt?.size || 0}`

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

const WSL_CACHE_TTL_MS = 600_000
let cachedWslHomes: { at: number; homes: string[] } | null = null
let wslProbeInflight: Promise<string[]> | null = null

function parseWslDistroHomes(raw: Buffer): string[] {
  const homes: string[] = []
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
  return homes
}

/**
 * Warms Windows WSL home discovery asynchronously so the worker's first scan never blocks
 * the event loop on `wsl.exe -l -q`.
 */
export function warmWslHomesAsync(): Promise<string[]> {
  if (process.platform !== 'win32') return Promise.resolve([])
  const now = Date.now()
  if (cachedWslHomes && now - cachedWslHomes.at < WSL_CACHE_TTL_MS) {
    return Promise.resolve(cachedWslHomes.homes)
  }
  if (wslProbeInflight) return wslProbeInflight
  wslProbeInflight = new Promise((resolve) => {
    try {
      execFile(
        'wsl.exe',
        ['-l', '-q'],
        { timeout: 1500, windowsHide: true, encoding: 'buffer' },
        (err, stdout) => {
          const homes = !err && Buffer.isBuffer(stdout) ? parseWslDistroHomes(stdout) : []
          cachedWslHomes = { at: Date.now(), homes }
          wslProbeInflight = null
          resolve(homes)
        },
      )
    } catch {
      cachedWslHomes = { at: Date.now(), homes: [] }
      wslProbeInflight = null
      resolve([])
    }
  })
  return wslProbeInflight
}

function discoverWslHomes(): string[] {
  if (process.platform !== 'win32') return []
  const now = Date.now()
  if (cachedWslHomes && now - cachedWslHomes.at < WSL_CACHE_TTL_MS) {
    return cachedWslHomes.homes
  }
  let homes: string[] = []
  try {
    const raw = execFileSync('wsl.exe', ['-l', '-q'], {
      timeout: 1500,
      windowsHide: true,
    })
    homes = parseWslDistroHomes(raw)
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

function getOrLoadAgyTimeline(
  rootDir: string,
  cache: Map<string, { timeline: AgyAuthEvent[]; sig: string }>,
): { timeline: AgyAuthEvent[]; sig: string } {
  const existing = cache.get(rootDir)
  if (existing) return existing
  const timeline = readAgyRootAuthTimeline(rootDir)
  const entry = { timeline, sig: agyAuthTimelineSignature(timeline) }
  cache.set(rootDir, entry)
  return entry
}

function readByAgent(
  file: DiscoveredFile,
  agyTimelines: Map<string, { timeline: AgyAuthEvent[]; sig: string }>,
): { calls: ParsedCall[]; authSig?: string } {
  switch (file.agent) {
    case 'claude':
      return { calls: readClaudeFile(file.path) }
    case 'codex':
      return { calls: readCodexFile(file.path) }
    case 'agy': {
      const rootDir = agyRootDirFromTranscript(file.path)
      const { timeline, sig } = getOrLoadAgyTimeline(rootDir, agyTimelines)
      return { calls: readAgyFile(file.path, timeline), authSig: sig }
    }
    case 'pi':
      return { calls: readPiFile(file.path, 'pi') }
    case 'omp':
      return { calls: readPiFile(file.path, 'omp') }
    case 'dsh':
      return { calls: readDshFile(file.path) }
    case 'opencode':
      return { calls: readOpenCodeFile(file.path) }
    default:
      return { calls: [] }
  }
}

/**
 * Stateful incremental local session log scanner.
 * - Unchanged files (same mtimeMs + size + extraFingerprint) are served from memory in O(1).
 * - Stores already-priced `UsageRecord[]` directly (eliminating duplicate ParsedCall memory).
 * - Optionally persists a compact gzipped index to disk for <50ms cold-start reloads.
 */
export class LocalLogScanner {
  private cache = new Map<string, CacheEntry>()
  private lastRecords: UsageRecord[] = []
  private lastAgentsFound: string[] = []
  private hasSnapshot = false
  private cacheFilePath: string | null
  private diskLoaded = false
  private persistTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: ScannerOptions = {}) {
    this.cacheFilePath = options.cacheFilePath || null
  }

  clearCache(): void {
    this.cache.clear()
    this.lastRecords = []
    this.lastAgentsFound = []
    this.hasSnapshot = false
    if (this.cacheFilePath) {
      try {
        fs.rmSync(this.cacheFilePath, { force: true })
      } catch {
        // ignore
      }
    }
  }

  dispose(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = null
      this.flushDiskCacheSync()
    }
  }

  private loadDiskCacheOnce(): void {
    if (this.diskLoaded || !this.cacheFilePath) return
    this.diskLoaded = true
    try {
      if (!fs.existsSync(this.cacheFilePath)) return
      const gz = fs.readFileSync(this.cacheFilePath)
      const parsed = JSON.parse(zlib.gunzipSync(gz).toString('utf8')) as Partial<DiskCachePayload>
      if (!parsed || parsed.v !== DISK_CACHE_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
        return
      }
      for (const [filePath, item] of Object.entries(parsed.entries)) {
        if (!item || !Array.isArray(item.r)) continue
        const recs: UsageRecord[] = item.r.map((r) => ({ ...r, sourceFile: filePath }))
        this.cache.set(filePath, {
          agent: item.a,
          mtimeMs: item.m,
          size: item.s,
          extraFingerprint: item.e || '',
          authSig: item.u,
          records: recs,
        })
      }
    } catch {
      // Corrupt or unreadable cache — silently rebuild
    }
  }

  private schedulePersistDiskCache(): void {
    if (!this.cacheFilePath) return
    if (this.persistTimer) clearTimeout(this.persistTimer)
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null
      void this.persistDiskCacheAsync()
    }, 1200)
  }

  private buildDiskPayload(): Buffer {
    const entries: DiskCachePayload['entries'] = {}
    for (const [filePath, entry] of this.cache.entries()) {
      entries[filePath] = {
        a: entry.agent,
        m: entry.mtimeMs,
        s: entry.size,
        e: entry.extraFingerprint,
        ...(entry.authSig !== undefined ? { u: entry.authSig } : {}),
        r: entry.records.map((rec) => {
          const { sourceFile: _omit, ...rest } = rec
          return rest
        }),
      }
    }
    const payload: DiskCachePayload = { v: DISK_CACHE_VERSION, entries }
    return zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 1 })
  }

  private async persistDiskCacheAsync(): Promise<void> {
    if (!this.cacheFilePath) return
    const target = this.cacheFilePath
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true })
      const gz = this.buildDiskPayload()
      await fs.promises.writeFile(tmp, gz)
      await fs.promises.rename(tmp, target)
    } catch {
      try {
        await fs.promises.rm(tmp, { force: true })
      } catch {
        // ignore
      }
    }
  }

  flushDiskCacheSync(): void {
    if (!this.cacheFilePath) return
    const target = this.cacheFilePath
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(tmp, this.buildDiskPayload())
      fs.renameSync(tmp, target)
    } catch {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // ignore
      }
    }
  }

  scan(options: ScanOptions = {}): ScanResult {
    const started = Date.now()
    if (!options.force) {
      this.loadDiskCacheOnce()
    }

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
    let filesReattributed = 0
    const agyTimelines = new Map<string, { timeline: AgyAuthEvent[]; sig: string }>()

    for (const file of discovered) {
      activePaths.add(file.path)
      const fp = file.extraFingerprint || ''
      const prev = !options.force ? this.cache.get(file.path) : undefined

      if (prev && prev.mtimeMs === file.mtimeMs && prev.size === file.size && prev.extraFingerprint === fp) {
        // For agy files, check if root auth timeline changed; if so, re-attribute in memory (no DB/JSONL re-read!)
        if (file.agent === 'agy') {
          const rootDir = agyRootDirFromTranscript(file.path)
          const { timeline, sig } = getOrLoadAgyTimeline(rootDir, agyTimelines)
          if (sig !== (prev.authSig || '')) {
            for (const rec of prev.records) {
              rec.account = timeline.length ? resolveAgyAccountAt(timeline, rec.ts) : undefined
            }
            prev.authSig = sig
            filesReattributed++
          }
        }
        filesCached++
      } else {
        const parsed = readByAgent(file, agyTimelines)
        const pricedRecords = parsed.calls.map(priceCall)
        this.cache.set(file.path, {
          agent: file.agent,
          mtimeMs: file.mtimeMs,
          size: file.size,
          extraFingerprint: fp,
          authSig: parsed.authSig,
          records: pricedRecords,
        })
        filesScanned++
      }
    }

    // Prune deleted files from cache
    let filesPruned = 0
    for (const p of this.cache.keys()) {
      if (!activePaths.has(p)) {
        this.cache.delete(p)
        filesPruned++
      }
    }

    const changed = filesScanned > 0 || filesReattributed > 0 || filesPruned > 0 || !this.hasSnapshot
    if (!changed) {
      return {
        calls: this.lastRecords,
        changed: false,
        filesScanned: 0,
        filesCached,
        durationMs: Date.now() - started,
        agentsFound: this.lastAgentsFound,
      }
    }

    const dedup = new Map<string, UsageRecord>()
    const agentsSet = new Set<string>()
    for (const entry of this.cache.values()) {
      for (const r of entry.records) {
        agentsSet.add(r.agent)
        const existing = dedup.get(r.id)
        if (!existing || r.ts >= existing.ts) {
          dedup.set(r.id, r)
        }
      }
    }

    this.lastRecords = Array.from(dedup.values()).sort((a, b) => b.ts - a.ts)
    this.lastAgentsFound = Array.from(agentsSet).sort()
    this.hasSnapshot = true

    if (filesScanned > 0 || filesReattributed > 0 || filesPruned > 0) {
      this.schedulePersistDiskCache()
    }

    return {
      calls: this.lastRecords,
      changed: true,
      filesScanned,
      filesCached,
      durationMs: Date.now() - started,
      agentsFound: this.lastAgentsFound,
    }
  }
}
