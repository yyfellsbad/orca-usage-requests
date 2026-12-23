import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import type {
  AgyAccountStatus,
  AgyPrepareLoginResult,
  AgyProcessInfo,
  AgyQuotaSnapshot,
  AgySavedProfile,
  AgySaveProfileResult,
  AgySwitchResult,
} from '../protocol.ts'
import { fetchAgyQuota, summarizeAgyQuota } from './agy-quota.ts'

const ACTIVE_CRED_TARGET = 'gemini:antigravity'
const VAULT_TARGET_PREFIX = 'antigravity-switch-profile:'
const EMAIL_LOG_RE = /applyAuthResult:\s+email=([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/g
const ACTIVE_WAL_WINDOW_MS = 60_000
const ACTIVE_TURN_WINDOW_MS = 15_000
const PS_TIMEOUT_MS = 25_000
const ORCA_CLI_TIMEOUT_MS = 20_000

export interface OrcaAgyAccountEntry {
  id: string
  email: string
  updatedAt?: number
}

export interface OrcaAgyAccountState {
  available: boolean
  accounts: OrcaAgyAccountEntry[]
  selectedEmail: string | null
  activeEmail: string | null
  currentEmail: string | null
  error?: string
}

function resolveOrcaExecutable(): string {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const candidate = path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (fs.existsSync(candidate)) return candidate
  }
  return 'orca'
}

function parseOrcaAgyPayload(raw: unknown): OrcaAgyAccountState {
  if (!raw || typeof raw !== 'object') {
    return { available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null }
  }
  const root = raw as Record<string, unknown>
  if (root.ok === false) {
    const errObj = root.error as Record<string, unknown> | undefined
    return {
      available: false,
      accounts: [],
      selectedEmail: null,
      activeEmail: null,
      currentEmail: null,
      error: typeof errObj?.message === 'string' ? errObj.message : 'orca account command failed',
    }
  }
  const res = root.result as Record<string, unknown> | undefined
  if (!res || typeof res !== 'object') {
    return { available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null }
  }
  // `orca account list --json` nests under `result.antigravity`; `orca account select --json` puts fields directly on `result`
  const agy = (res.antigravity && typeof res.antigravity === 'object' ? res.antigravity : res) as Record<string, unknown>
  if (!Array.isArray(agy.accounts)) {
    return { available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null }
  }

  const accounts: OrcaAgyAccountEntry[] = []
  const byId = new Map<string, string>()
  for (const item of agy.accounts) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    const email = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : ''
    if (!id || !email) continue
    byId.set(id, email)
    accounts.push({
      id,
      email,
      updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : undefined,
    })
  }

  const selectedId = typeof agy.selectedAccountId === 'string' ? agy.selectedAccountId.trim() : ''
  const activeId = typeof agy.activeAccountId === 'string' ? agy.activeAccountId.trim() : ''
  const curObj = agy.currentAccount as Record<string, unknown> | undefined
  const currentEmail =
    curObj && typeof curObj.email === 'string' && curObj.email.trim() ? curObj.email.trim().toLowerCase() : null

  return {
    available: true,
    accounts,
    selectedEmail: (selectedId && byId.get(selectedId)) || null,
    activeEmail: (activeId && byId.get(activeId)) || null,
    currentEmail,
  }
}

export function parseOrcaAgyAccountsJson(stdout: string): OrcaAgyAccountState {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null }
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return parseOrcaAgyPayload(JSON.parse(trimmed.slice(start, end + 1)))
    } catch {
      // Fall through
    }
  }
  return { available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null }
}

function runOrcaAccountCli(args: string[]): Promise<OrcaAgyAccountState> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(resolveOrcaExecutable(), args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      resolve({ available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null })
      return
    }

    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (st: OrcaAgyAccountState) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(st)
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish({
        available: false,
        accounts: [],
        selectedEmail: null,
        activeEmail: null,
        currentEmail: null,
        error: 'orca account 命令超时',
      })
    }, ORCA_CLI_TIMEOUT_MS)

    child.stdout?.on('data', (c: Buffer) => {
      if (stdout.length < 512 * 1024) stdout += c.toString('utf8')
    })
    child.stderr?.on('data', (c: Buffer) => {
      if (stderr.length < 16 * 1024) stderr += c.toString('utf8')
    })
    child.on('error', () => {
      finish({ available: false, accounts: [], selectedEmail: null, activeEmail: null, currentEmail: null })
    })
    child.on('close', () => {
      const parsed = parseOrcaAgyAccountsJson(stdout)
      if (!parsed.available && !parsed.error && stderr.trim()) {
        const tail = stderr.trim().split(/\r?\n/).filter(Boolean).pop()
        if (tail) parsed.error = tail
      }
      finish(parsed)
    })
  })
}

export function listOrcaAgyAccounts(): Promise<OrcaAgyAccountState> {
  return runOrcaAccountCli(['account', 'list', '--json'])
}

export function selectOrcaAgyAccount(email: string): Promise<OrcaAgyAccountState> {
  return runOrcaAccountCli(['account', 'select', '--agent', 'antigravity', '--account', email.trim().toLowerCase(), '--json'])
}

interface ProfileMetaEntry {
  Email: string
  Alias?: string | null
  ScopeHash?: string | null
  SavedAt?: string | null
}

function getPaths() {
  const home = os.homedir()
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
  const agyAppDataDir = path.join(appData, 'Antigravity')
  const agyInstallDir = path.join(localAppData, 'Programs', 'antigravity')
  const geminiDir = path.join(home, '.gemini')
  const cliDir = path.join(geminiDir, 'antigravity-cli')
  return {
    agyAppDataDir,
    agyInstallDir,
    geminiDir,
    orcaAgySessionsDir: path.join(appData, 'orca', 'agy-sessions'),
    scopeFile: path.join(agyAppDataDir, 'credential-user-scope'),
    appStorage: path.join(agyAppDataDir, 'app_storage.json'),
    profileMetaFile: path.join(agyAppDataDir, 'account-switch-profiles.json'),
    logDir: path.join(cliDir, 'log'),
    brainDir: path.join(cliDir, 'brain'),
  }
}

export function vaultTargetFor(email: string): string {
  return `${VAULT_TARGET_PREFIX}${email.trim().toLowerCase()}`
}

export function parseTokenEmailFromLogText(text: string): string | null {
  let match: RegExpExecArray | null = null
  let last: string | null = null
  EMAIL_LOG_RE.lastIndex = 0
  while ((match = EMAIL_LOG_RE.exec(text)) !== null) {
    last = match[1].trim().toLowerCase()
  }
  return last
}

/**
 * Scans the newest `~/.gemini/antigravity-cli/log/*.log` files for `applyAuthResult: email=...`.
 * Intentionally excludes per-chat `orca/agy-sessions/<id>/log` folders so other open chats
 * bound to a different account never mask the active system credential identity.
 */
export function readTokenIdentityFromLogs(sinceMs = 0, logDir = getPaths().logDir): { email: string; at: number } | null {
  try {
    if (!fs.existsSync(logDir)) return null
    const candidates: { full: string; mtimeMs: number; size: number }[] = []
    for (const d of fs.readdirSync(logDir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith('.log')) continue
      const full = path.join(logDir, d.name)
      try {
        const st = fs.statSync(full)
        if (st.size > 0 && st.mtimeMs >= sinceMs) {
          candidates.push({ full, mtimeMs: st.mtimeMs, size: st.size })
        }
      } catch {
        // ignore
      }
    }

    const files = candidates.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 24)

    for (const f of files) {
      try {
        // Read tail up to 512 KiB to stay fast on large log files
        const readSize = Math.min(f.size, 512 * 1024)
        const fd = fs.openSync(f.full, 'r')
        try {
          const buf = Buffer.alloc(readSize)
          fs.readSync(fd, buf, 0, readSize, f.size - readSize)
          const email = parseTokenEmailFromLogText(buf.toString('utf8'))
          if (email) {
            return { email, at: f.mtimeMs }
          }
        } finally {
          fs.closeSync(fd)
        }
      } catch {
        // Skip unreadable log
      }
    }
  } catch {
    // Ignore missing log dir
  }
  return null
}

function hasRecentWalInDir(convDir: string, nowMs: number): boolean {
  try {
    if (!fs.existsSync(convDir)) return false
    for (const e of fs.readdirSync(convDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.db-wal')) continue
      try {
        const st = fs.statSync(path.join(convDir, e.name))
        if (st.size > 0 && nowMs - st.mtimeMs < ACTIVE_WAL_WINDOW_MS) {
          return true
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return false
}

function hasRecentTranscriptInBrain(brainDir: string, nowMs: number): boolean {
  try {
    if (!fs.existsSync(brainDir)) return false
    for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue
      const logsDir = path.join(brainDir, d.name, '.system_generated', 'logs')
      for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
        const p = path.join(logsDir, name)
        try {
          const st = fs.statSync(p)
          if (nowMs - st.mtimeMs < ACTIVE_TURN_WINDOW_MS) return true
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return false
}

/**
 * Checks whether an Antigravity Desktop or CLI conversation turn is actively under way:
 * 1. Non-empty SQLite WAL files (`conversations/*.db-wal`, size > 0, modified within 60s)
 *    across `~/.gemini/{antigravity,antigravity-insiders,antigravity-cli}` and Orca `agy-sessions`.
 * 2. Recent CLI transcript writes (`brain/<id>/.system_generated/logs/transcript*.jsonl`, within 15s).
 */
export function hasActiveAgyTurn(
  options: { geminiDir?: string; brainDir?: string; orcaSessionsDir?: string; nowMs?: number } = {},
): boolean {
  const defaults = getPaths()
  const geminiDir = options.geminiDir ?? defaults.geminiDir
  const brainDir = options.brainDir ?? defaults.brainDir
  const orcaSessionsDir =
    options.orcaSessionsDir !== undefined
      ? options.orcaSessionsDir
      : options.geminiDir || options.brainDir
        ? ''
        : defaults.orcaAgySessionsDir
  const nowMs = options.nowMs ?? Date.now()

  // 1. Magpie-style non-empty conversations/*.db-wal check (60s window)
  for (const app of ['antigravity', 'antigravity-insiders', 'antigravity-cli']) {
    if (hasRecentWalInDir(path.join(geminiDir, app, 'conversations'), nowMs)) {
      return true
    }
  }

  // 2. CLI transcript write check (15s window)
  if (hasRecentTranscriptInBrain(brainDir, nowMs)) {
    return true
  }

  // 3. Orca isolated agy-sessions WAL + transcript check
  if (orcaSessionsDir) {
    try {
      if (fs.existsSync(orcaSessionsDir)) {
        for (const d of fs.readdirSync(orcaSessionsDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue
          const root = path.join(orcaSessionsDir, d.name)
          if (hasRecentWalInDir(path.join(root, 'conversations'), nowMs)) return true
          if (hasRecentTranscriptInBrain(path.join(root, 'brain'), nowMs)) return true
        }
      }
    } catch {
      // ignore
    }
  }
  return false
}

function readScopeHash(scopeFile = getPaths().scopeFile): string | null {
  try {
    const raw = fs.readFileSync(scopeFile, 'utf8').trim()
    return raw || null
  } catch {
    return null
  }
}

function writeScopeHash(hash: string, scopeFile = getPaths().scopeFile): void {
  if (!hash.trim()) return
  fs.mkdirSync(path.dirname(scopeFile), { recursive: true })
  const tmp = `${scopeFile}.tmp`
  fs.writeFileSync(tmp, hash.trim(), 'utf8')
  fs.renameSync(tmp, scopeFile)
}

function readUiLabel(appStorage = getPaths().appStorage): string | null {
  try {
    const obj = JSON.parse(fs.readFileSync(appStorage, 'utf8')) as Record<string, unknown>
    const raw = obj['agy.onboarding.lastLoginUsername']
    return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null
  } catch {
    return null
  }
}

function writeUiLabel(email: string, appStorage = getPaths().appStorage): void {
  try {
    if (!fs.existsSync(appStorage)) return
    const obj = JSON.parse(fs.readFileSync(appStorage, 'utf8')) as Record<string, unknown>
    const key = 'agy.onboarding.lastLoginUsername'
    if (obj[key] === email) return
    obj[key] = email
    const tmp = `${appStorage}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8')
    fs.renameSync(tmp, appStorage)
  } catch {
    // Best-effort UI label sync
  }
}

export function loadProfileMeta(metaFile = getPaths().profileMetaFile): Record<string, ProfileMetaEntry> {
  const out: Record<string, ProfileMetaEntry> = {}
  try {
    if (!fs.existsSync(metaFile)) return out
    const raw = fs.readFileSync(metaFile, 'utf8').trim()
    if (!raw) return out
    const obj = JSON.parse(raw) as Record<string, ProfileMetaEntry>
    for (const [k, v] of Object.entries(obj)) {
      if (!v || typeof v !== 'object') continue
      const email = (v.Email || k).trim().toLowerCase()
      if (!email) continue
      out[email] = {
        Email: email,
        Alias: v.Alias || null,
        ScopeHash: v.ScopeHash || null,
        SavedAt: v.SavedAt || null,
      }
    }
  } catch {
    // Ignore corrupted metadata
  }
  return out
}

export function saveProfileMeta(map: Record<string, ProfileMetaEntry>, metaFile = getPaths().profileMetaFile): void {
  fs.mkdirSync(path.dirname(metaFile), { recursive: true })
  const tmp = `${metaFile}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2), 'utf8')
  fs.renameSync(tmp, metaFile)
}

// --- Self-contained Windows PowerShell Win32 Credential Manager & Process Control Bridge ---
// Uses CredRead / CredWrite / CredDelete / CredEnumerate directly in memory (zero plaintext on disk),
// storing per-account vault targets under `antigravity-switch-profile:<email>`.

const PS_BRIDGE_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class OrcaAgyCredVault {
    private const uint CRED_TYPE_GENERIC = 1;
    private const uint CRED_PERSIST_LOCAL_MACHINE = 2;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CredWrite(ref CREDENTIAL userCredential, uint flags);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CredEnumerate(string filter, uint flags, out uint count, out IntPtr credentialsPtr);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern void CredFree(IntPtr cred);

    public static bool Exists(string target) {
        IntPtr ptr;
        if (!CredRead(target, CRED_TYPE_GENERIC, 0, out ptr)) return false;
        CredFree(ptr);
        return true;
    }

    public static string[] ListTargets(string prefix) {
        uint count;
        IntPtr arrayPtr;
        if (!CredEnumerate(prefix + "*", 0, out count, out arrayPtr)) {
            int err = Marshal.GetLastWin32Error();
            if (err == 1168) return new string[0];
            throw new Win32Exception(err, "CredEnumerate failed");
        }
        var list = new List<string>();
        try {
            int ptrSize = IntPtr.Size;
            for (int i = 0; i < (int)count; i++) {
                IntPtr itemPtr = Marshal.ReadIntPtr(arrayPtr, i * ptrSize);
                if (itemPtr == IntPtr.Zero) continue;
                CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(itemPtr, typeof(CREDENTIAL));
                if (!string.IsNullOrEmpty(cred.TargetName)) list.Add(cred.TargetName);
            }
        } finally {
            CredFree(arrayPtr);
        }
        return list.ToArray();
    }

    public static bool Delete(string target) {
        if (CredDelete(target, CRED_TYPE_GENERIC, 0)) return true;
        int err = Marshal.GetLastWin32Error();
        if (err == 1168) return false;
        throw new Win32Exception(err, "CredDelete failed for target '" + target + "'");
    }

    public static void Copy(string sourceTarget, string destTarget, string comment) {
        IntPtr srcPtr;
        if (!CredRead(sourceTarget, CRED_TYPE_GENERIC, 0, out srcPtr)) {
            int err = Marshal.GetLastWin32Error();
            throw new Win32Exception(err, "CredRead failed for target '" + sourceTarget + "'");
        }
        byte[] buffer = null;
        IntPtr dstBlob = IntPtr.Zero;
        try {
            CREDENTIAL src = (CREDENTIAL)Marshal.PtrToStructure(srcPtr, typeof(CREDENTIAL));
            uint size = src.CredentialBlobSize;
            if (size > 0 && src.CredentialBlob != IntPtr.Zero) {
                buffer = new byte[size];
                Marshal.Copy(src.CredentialBlob, buffer, 0, (int)size);
                dstBlob = Marshal.AllocHGlobal((int)size);
                Marshal.Copy(buffer, 0, dstBlob, (int)size);
            }
            CREDENTIAL dst = new CREDENTIAL();
            dst.Flags = 0;
            dst.Type = CRED_TYPE_GENERIC;
            dst.TargetName = destTarget;
            dst.Comment = comment;
            dst.CredentialBlobSize = size;
            dst.CredentialBlob = dstBlob;
            dst.Persist = src.Persist != 0 ? src.Persist : CRED_PERSIST_LOCAL_MACHINE;
            dst.AttributeCount = 0;
            dst.Attributes = IntPtr.Zero;
            dst.TargetAlias = null;
            dst.UserName = string.IsNullOrEmpty(src.UserName) ? "antigravity" : src.UserName;
            if (!CredWrite(ref dst, 0)) {
                int err = Marshal.GetLastWin32Error();
                throw new Win32Exception(err, "CredWrite failed for target '" + destTarget + "'");
            }
        } finally {
            if (buffer != null) Array.Clear(buffer, 0, buffer.Length);
            if (dstBlob != IntPtr.Zero) {
                if (buffer != null && buffer.Length > 0) Marshal.Copy(buffer, 0, dstBlob, buffer.Length);
                Marshal.FreeHGlobal(dstBlob);
            }
            CredFree(srcPtr);
        }
    }
}
"@

function Get-AncestorPids {
    $set = [System.Collections.Generic.HashSet[int]]::new()
    try {
        $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId -ErrorAction Stop
        $pm = @{}
        foreach ($p in $all) { $pm[[int]$p.ProcessId] = [int]$p.ParentProcessId }
        $cur = $PID
        $guard = 0
        while ($pm.ContainsKey($cur) -and $guard -lt 64) {
            $ppid = $pm[$cur]
            if ($ppid -le 0 -or $ppid -eq $cur -or -not $set.Add($ppid)) { break }
            $cur = $ppid
            $guard++
        }
    } catch {}
    return $set
}

function Get-AgyProcs([string]$appDir) {
    $res = [System.Collections.Generic.List[object]]::new()
    $appDirNorm = $appDir.TrimEnd('\\').ToLowerInvariant()
    try {
        $cim = Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe' OR Name='agy.exe' OR Name='language_server.exe'" -ErrorAction Stop
        foreach ($p in $cim) {
            $name = $p.Name
            $exe = if ($p.ExecutablePath) { $p.ExecutablePath } else { '' }
            $cmd = if ($p.CommandLine) { $p.CommandLine } else { '' }
            $role = $null
            if ($name -ieq 'Antigravity.exe') {
                $role = 'Antigravity IDE'
            } elseif ($name -ieq 'language_server.exe') {
                if ($exe.ToLowerInvariant().StartsWith($appDirNorm)) { $role = 'Antigravity LS' } else { continue }
            } elseif ($name -ieq 'agy.exe') {
                if ($cmd -match '\\bacp\\b') { $role = 'agy ACP (Orca/IDE)' }
                elseif ($cmd -match '\\bremote-control\\b') { $role = 'agy remote-control' }
                else { $role = 'agy CLI' }
            }
            $started = if ($p.CreationDate) { $p.CreationDate.ToString('o') } else { $null }
            $res.Add(@{ pid = [int]$p.ProcessId; name = [System.IO.Path]::GetFileNameWithoutExtension($name); role = $role; startedAt = $started })
        }
    } catch {
        Get-Process -Name 'Antigravity','agy' -ErrorAction SilentlyContinue | ForEach-Object {
            $res.Add(@{ pid = $_.Id; name = $_.ProcessName; role = if ($_.ProcessName -ieq 'Antigravity') { 'Antigravity IDE' } else { 'agy' }; startedAt = $null })
        }
    }
    return @($res)
}

function Stop-AgyProcs([string]$appDir) {
    $ancestors = Get-AncestorPids
    $procs = @(Get-AgyProcs $appDir)
    $blocked = @($procs | Where-Object { $ancestors.Contains([int]$_.pid) })
    if ($blocked.Count -gt 0) {
        return @{ ok = $false; error = 'Refusing to stop ancestor process owning this worker'; remaining = $procs; stoppedCount = 0; hadIde = $false }
    }
    $hadIde = (@($procs | Where-Object { $_.role -eq 'Antigravity IDE' }).Count -gt 0)
    $initialCount = $procs.Count
    # Step 1: Gracefully close Antigravity IDE windows first
    $sentClose = $false
    foreach ($p in ($procs | Where-Object { $_.role -eq 'Antigravity IDE' })) {
        try {
            $gp = Get-Process -Id ([int]$p.pid) -ErrorAction Stop
            if ($gp.MainWindowHandle -ne [IntPtr]::Zero -and $gp.CloseMainWindow()) { $sentClose = $true }
        } catch {}
    }
    if ($sentClose) {
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            $remIde = @(Get-AgyProcs $appDir | Where-Object { $_.role -eq 'Antigravity IDE' -or $_.role -eq 'Antigravity LS' })
            if ($remIde.Count -eq 0) { break }
            Start-Sleep -Milliseconds 300
        }
    }
    # Step 2: Force-stop any remaining Antigravity IDE / LS / agy processes
    $stragglers = @(Get-AgyProcs $appDir)
    foreach ($p in $stragglers) {
        if ($ancestors.Contains([int]$p.pid)) { continue }
        try { Stop-Process -Id ([int]$p.pid) -Force -ErrorAction SilentlyContinue } catch {}
    }
    # Poll up to 2.5s until 0 processes remain
    $waitDeadline = (Get-Date).AddMilliseconds(2500)
    $remaining = @(Get-AgyProcs $appDir)
    while ($remaining.Count -gt 0 -and (Get-Date) -lt $waitDeadline) {
        Start-Sleep -Milliseconds 250
        $remaining = @(Get-AgyProcs $appDir)
    }
    return @{ ok = ($remaining.Count -eq 0); remaining = $remaining; stoppedCount = $initialCount; hadIde = $hadIde }
}

$action = $env:ORCA_AGY_ACTION
$appDir = $env:ORCA_AGY_APPDIR
$activeTarget = $env:ORCA_AGY_ACTIVE_TARGET
$vaultPrefix = $env:ORCA_AGY_VAULT_PREFIX
$srcTarget = $env:ORCA_AGY_SRC_TARGET
$dstTarget = $env:ORCA_AGY_DST_TARGET
$backupTarget = $env:ORCA_AGY_BACKUP_TARGET
$backupComment = $env:ORCA_AGY_BACKUP_COMMENT
$comment = $env:ORCA_AGY_COMMENT
$wantStop = ($env:ORCA_AGY_STOP -eq '1')
$autoIdleAcp = ($env:ORCA_AGY_AUTO_IDLE_ACP -eq '1')

switch ($action) {
    'inspect' {
        $active = [OrcaAgyCredVault]::Exists($activeTarget)
        $targets = @([OrcaAgyCredVault]::ListTargets($vaultPrefix))
        $procs = @(Get-AgyProcs $appDir)
        @{ ok = $true; active = $active; vaultTargets = $targets; processes = $procs } | ConvertTo-Json -Depth 6 -Compress
    }
    'save' {
        $active = [OrcaAgyCredVault]::Exists($activeTarget)
        if (-not $active) {
            @{ ok = $false; active = $false; error = 'NO_ACTIVE_CRED' } | ConvertTo-Json -Compress
            exit 0
        }
        [OrcaAgyCredVault]::Copy($activeTarget, $dstTarget, $comment)
        $targets = @([OrcaAgyCredVault]::ListTargets($vaultPrefix))
        $procs = @(Get-AgyProcs $appDir)
        @{ ok = $true; active = $true; vaultTargets = $targets; processes = $procs } | ConvertTo-Json -Depth 6 -Compress
    }
    'delete' {
        $deleted = [OrcaAgyCredVault]::Delete($srcTarget)
        $active = [OrcaAgyCredVault]::Exists($activeTarget)
        $targets = @([OrcaAgyCredVault]::ListTargets($vaultPrefix))
        $procs = @(Get-AgyProcs $appDir)
        @{ ok = $true; deleted = $deleted; active = $active; vaultTargets = $targets; processes = $procs } | ConvertTo-Json -Depth 6 -Compress
    }
    'switch' {
        if (-not [OrcaAgyCredVault]::Exists($srcTarget)) {
            @{ ok = $false; error = 'VAULT_NOT_FOUND' } | ConvertTo-Json -Compress
            exit 0
        }
        $procs = @(Get-AgyProcs $appDir)
        $stoppedCount = 0
        $hadIde = $false
        if ($procs.Count -gt 0) {
            $nonAcp = @($procs | Where-Object { $_.role -ne 'agy ACP (Orca/IDE)' })
            $canAutoStop = ($autoIdleAcp -and $nonAcp.Count -eq 0)
            if (-not $wantStop -and -not $canAutoStop) {
                @{ ok = $false; needsStopProcesses = $true; processes = $procs } | ConvertTo-Json -Depth 6 -Compress
                exit 0
            }
            $sr = Stop-AgyProcs $appDir
            if (-not $sr.ok) {
                @{ ok = $false; needsStopProcesses = $true; error = $sr.error; processes = $sr.remaining } | ConvertTo-Json -Depth 6 -Compress
                exit 0
            }
            $stoppedCount = [int]$sr.stoppedCount
            $hadIde = [bool]$sr.hadIde
        }
        # Re-verify 0 processes right before touching credentials
        $alive = @(Get-AgyProcs $appDir)
        if ($alive.Count -gt 0) {
            @{ ok = $false; needsStopProcesses = $true; processes = $alive; error = 'PROCESS_RESPAWNED' } | ConvertTo-Json -Depth 6 -Compress
            exit 0
        }
        $didBackup = $false
        $activeBefore = [OrcaAgyCredVault]::Exists($activeTarget)
        if ($activeBefore -and $backupTarget) {
            try {
                [OrcaAgyCredVault]::Copy($activeTarget, $backupTarget, $backupComment)
                $didBackup = $true
            } catch {}
        }
        [OrcaAgyCredVault]::Copy($srcTarget, $activeTarget, $comment)
        $targets = @([OrcaAgyCredVault]::ListTargets($vaultPrefix))
        @{ ok = $true; backedUp = $didBackup; stoppedCount = $stoppedCount; hadIde = $hadIde; active = $true; vaultTargets = $targets; processes = @() } | ConvertTo-Json -Depth 6 -Compress
    }
    'prepare' {
        $procs = @(Get-AgyProcs $appDir)
        if ($procs.Count -gt 0) {
            $nonAcp = @($procs | Where-Object { $_.role -ne 'agy ACP (Orca/IDE)' })
            $canAutoStop = ($autoIdleAcp -and $nonAcp.Count -eq 0)
            if (-not $wantStop -and -not $canAutoStop) {
                @{ ok = $false; needsStopProcesses = $true; processes = $procs } | ConvertTo-Json -Depth 6 -Compress
                exit 0
            }
            $sr = Stop-AgyProcs $appDir
            if (-not $sr.ok) {
                @{ ok = $false; needsStopProcesses = $true; error = $sr.error; processes = $sr.remaining } | ConvertTo-Json -Depth 6 -Compress
                exit 0
            }
        }
        $activeBefore = [OrcaAgyCredVault]::Exists($activeTarget)
        if ($activeBefore) {
            if ($backupTarget) {
                try { [OrcaAgyCredVault]::Copy($activeTarget, $backupTarget, $backupComment) } catch {}
            }
            [void][OrcaAgyCredVault]::Delete($activeTarget)
        }
        $targets = @([OrcaAgyCredVault]::ListTargets($vaultPrefix))
        @{ ok = $true; active = $false; vaultTargets = $targets; processes = @() } | ConvertTo-Json -Depth 6 -Compress
    }
    default {
        @{ ok = $false; error = "Unknown action: $action" } | ConvertTo-Json -Compress
    }
}
`

interface PsBridgeResult {
  ok: boolean
  error?: string
  active?: boolean
  vaultTargets?: string[]
  processes?: AgyProcessInfo[]
  deleted?: boolean
  needsStopProcesses?: boolean
  backedUp?: boolean
  stoppedCount?: number
  hadIde?: boolean
}

let psSeq = 0

function runPsBridge(envVars: Record<string, string>): Promise<PsBridgeResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, error: '当前账号切换仅支持 Windows Credential Manager' })
  }
  const paths = getPaths()
  return new Promise((resolve) => {
    const scriptPath = path.join(os.tmpdir(), `orca-agy-bridge-${process.pid}-${Date.now()}-${++psSeq}.ps1`)
    const cleanup = () => {
      try {
        fs.rmSync(scriptPath, { force: true })
      } catch {
        // ignore
      }
    }
    try {
      fs.writeFileSync(scriptPath, PS_BRIDGE_SCRIPT, 'utf8')
    } catch (err) {
      resolve({ ok: false, error: `写入临时脚本失败: ${err instanceof Error ? err.message : String(err)}` })
      return
    }

    let child
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        {
          env: {
            ...process.env,
            ORCA_AGY_APPDIR: paths.agyInstallDir,
            ORCA_AGY_ACTIVE_TARGET: ACTIVE_CRED_TARGET,
            ORCA_AGY_VAULT_PREFIX: VAULT_TARGET_PREFIX,
            ...envVars,
          },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
    } catch (err) {
      cleanup()
      resolve({ ok: false, error: `启动 PowerShell 失败: ${err instanceof Error ? err.message : String(err)}` })
      return
    }

    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (r: PsBridgeResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      resolve(r)
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish({ ok: false, error: '凭证管理器操作超时' })
    }, PS_TIMEOUT_MS)

    child.stdout?.on('data', (c: Buffer) => {
      if (stdout.length < 256 * 1024) stdout += c.toString('utf8')
    })
    child.stderr?.on('data', (c: Buffer) => {
      if (stderr.length < 16 * 1024) stderr += c.toString('utf8')
    })
    child.on('error', (err) => finish({ ok: false, error: err.message }))
    child.on('close', () => {
      // Find last valid JSON line in stdout
      const lines = stdout.trim().split(/\r?\n/).reverse()
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        try {
          const parsed = JSON.parse(trimmed) as PsBridgeResult
          finish(parsed)
          return
        } catch {
          // keep looking
        }
      }
      const errMsg = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ')
      finish({ ok: false, error: errMsg || '凭证管理器未返回有效响应' })
    })
  })
}

function normalizeArray<T>(val: T[] | T | undefined | null): T[] {
  if (!val) return []
  return Array.isArray(val) ? val : [val]
}

function buildStatusFromBridge(
  bridge: PsBridgeResult | null,
  options: { freshSinceMs?: number; overrideTokenEmail?: string | null; orcaState?: OrcaAgyAccountState | null } = {},
): AgyAccountStatus {
  const orcaState = options.orcaState?.available ? options.orcaState : null
  const activeCredPresent = Boolean(bridge?.active || orcaState?.currentEmail || orcaState?.activeEmail)
  const vaultTargets = normalizeArray(bridge?.vaultTargets)
  const runningProcesses = normalizeArray(bridge?.processes)

  const vaultEmails = new Set<string>()
  for (const target of vaultTargets) {
    if (target.toLowerCase().startsWith(VAULT_TARGET_PREFIX)) {
      const e = target.slice(VAULT_TARGET_PREFIX.length).trim().toLowerCase()
      if (e) vaultEmails.add(e)
    }
  }

  const orcaEmails = new Set<string>()
  const orcaUpdatedAt = new Map<string, number>()
  if (orcaState) {
    for (const acc of orcaState.accounts) {
      orcaEmails.add(acc.email)
      if (acc.updatedAt) orcaUpdatedAt.set(acc.email, acc.updatedAt)
    }
  }

  const meta = loadProfileMeta()
  const allEmails = new Set<string>([...orcaEmails, ...vaultEmails, ...Object.keys(meta)])
  const profiles: AgySavedProfile[] = Array.from(allEmails)
    .sort()
    .map((email) => {
      const m = meta[email]
      const inOrca = orcaEmails.has(email)
      const prof: AgySavedProfile = {
        email,
        hasVaultCred: vaultEmails.has(email) || inOrca,
        orcaManaged: inOrca || undefined,
      }
      if (m?.Alias) prof.alias = m.Alias
      if (m?.ScopeHash) prof.scopeHash = m.ScopeHash
      if (m?.SavedAt) {
        prof.savedAt = m.SavedAt
      } else {
        const ts = orcaUpdatedAt.get(email)
        if (ts) prof.savedAt = new Date(ts).toISOString().replace('T', ' ').slice(0, 19)
      }
      return prof
    })

  let tokenEmail: string | null
  if (options.overrideTokenEmail !== undefined) {
    tokenEmail = activeCredPresent ? options.overrideTokenEmail : null
  } else if (orcaState?.currentEmail || orcaState?.activeEmail) {
    tokenEmail = orcaState.currentEmail || orcaState.activeEmail
  } else {
    const freshToken = options.freshSinceMs ? readTokenIdentityFromLogs(options.freshSinceMs) : null
    const token = freshToken || readTokenIdentityFromLogs(0)
    tokenEmail = activeCredPresent && token ? token.email : null
  }
  const uiLabelEmail = process.platform === 'win32' ? readUiLabel() : null
  const scopeHash = process.platform === 'win32' ? readScopeHash() : null
  const mismatch = Boolean(activeCredPresent && tokenEmail && uiLabelEmail && tokenEmail !== uiLabelEmail)

  const status: AgyAccountStatus = {
    supported: process.platform === 'win32' || Boolean(orcaState && orcaState.accounts.length > 0),
    activeCredPresent,
    tokenEmail,
    uiLabelEmail,
    mismatch,
    scopeHash,
    orcaManaged: Boolean(orcaState && orcaState.accounts.length > 0),
    orcaSelectedEmail: orcaState?.selectedEmail || orcaState?.activeEmail || null,
    profiles,
    runningProcesses,
    activeTurnWarning: runningProcesses.length > 0 && hasActiveAgyTurn(),
    checkedAt: Date.now(),
  }
  if (bridge && !bridge.ok && bridge.error && !orcaState) status.error = bridge.error
  return status
}

export async function getAgyAccountStatus(
  options: { probe?: boolean; includeProcesses?: boolean; agyPath?: string } = {},
): Promise<AgyAccountStatus> {
  const probeStart = Date.now() - 2000
  if (options.probe) {
    await fetchAgyQuota(options.agyPath).catch(() => null)
  }

  const orcaState = await listOrcaAgyAccounts().catch(() => null)
  const orcaHasAccounts = Boolean(orcaState?.available && orcaState.accounts.length > 0)

  // Skip spawning PowerShell + C# Add-Type on routine status checks when Orca already manages
  // all known accounts (unless caller explicitly requests live process inspection or legacy vault profiles exist).
  let needBridge = process.platform === 'win32'
  if (needBridge && orcaHasAccounts && !options.includeProcesses) {
    const orcaEmails = new Set(orcaState!.accounts.map((a) => a.email))
    const meta = loadProfileMeta()
    const hasLegacyOnly = Object.keys(meta).some((email) => !orcaEmails.has(email))
    if (!hasLegacyOnly) {
      needBridge = false
    }
  }

  const bridge = needBridge ? await runPsBridge({ ORCA_AGY_ACTION: 'inspect' }) : null

  if (process.platform !== 'win32' && !orcaHasAccounts) {
    return {
      supported: false,
      activeCredPresent: Boolean(orcaState?.currentEmail),
      tokenEmail: orcaState?.currentEmail || null,
      uiLabelEmail: null,
      mismatch: false,
      scopeHash: null,
      orcaManaged: false,
      orcaSelectedEmail: null,
      profiles: [],
      runningProcesses: [],
      activeTurnWarning: false,
      checkedAt: Date.now(),
      error: '在非 Windows 平台请先在 Orca Settings → Accounts 添加 Antigravity 账号',
    }
  }

  return buildStatusFromBridge(bridge, { freshSinceMs: options.probe ? probeStart : 0, orcaState })
}

export async function saveActiveAgyProfile(options: {
  alias?: string
  knownEmail?: string
  agyPath?: string
} = {}): Promise<AgySaveProfileResult> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '仅支持 Windows 凭据管理器' }
  }

  let email = options.knownEmail?.trim().toLowerCase() || ''
  if (!email) {
    const probeStart = Date.now() - 2000
    const probe = await fetchAgyQuota(options.agyPath)
    const live = readTokenIdentityFromLogs(probeStart) || readTokenIdentityFromLogs(0)
    if (live?.email) {
      email = live.email
    } else if (!probe.ok) {
      return { ok: false, message: `无法确认当前活跃账号身份：${probe.error}` }
    }
  }
  if (!email) {
    return { ok: false, message: '未能在 agy 日志中识别出当前登录邮箱，请先执行一次查询后重试。' }
  }

  // Single atomic PowerShell call: check active + copy to vault + return updated vault list
  const vaultTarget = vaultTargetFor(email)
  const saveRes = await runPsBridge({
    ORCA_AGY_ACTION: 'save',
    ORCA_AGY_DST_TARGET: vaultTarget,
    ORCA_AGY_COMMENT: `Antigravity profile: ${email}`,
  })
  if (!saveRes.ok) {
    if (saveRes.error === 'NO_ACTIVE_CRED') {
      return { ok: false, message: '当前未登录任何 Antigravity 账号（gemini:antigravity 不存在），请先登录再保存。' }
    }
    return { ok: false, message: `保存加密凭据失败：${saveRes.error || '未知错误'}` }
  }

  const meta = loadProfileMeta()
  const prev = meta[email]
  const label = readUiLabel()
  const curScope = readScopeHash()
  const scopeToSave = curScope && label === email ? curScope : prev?.ScopeHash || null

  meta[email] = {
    Email: email,
    Alias: options.alias?.trim() || prev?.Alias || null,
    ScopeHash: scopeToSave,
    SavedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
  }
  saveProfileMeta(meta)

  const status = buildStatusFromBridge(saveRes, { overrideTokenEmail: email })
  return {
    ok: true,
    email,
    status,
    message: `已将当前账号 ${email} 保存至 Windows 凭据保险库`,
  }
}

export async function switchAgyAccount(options: {
  email: string
  stopProcesses?: boolean
  agyPath?: string
}): Promise<AgySwitchResult> {
  const targetEmail = options.email.trim().toLowerCase()
  if (!targetEmail) {
    return { ok: false, message: '目标账号邮箱不能为空' }
  }

  // Unified Path A: If the target account is managed by Orca (`orca account list`), switch through the official
  // `orca account select --agent antigravity` CLI so Orca Settings → Accounts, new launches, and `gemini:antigravity`
  // all stay 100% unified (never overwritten back by Orca's `restoresSelectionAtLaunch`).
  const orcaBefore = await listOrcaAgyAccounts().catch(() => null)
  const inOrca = Boolean(orcaBefore?.available && orcaBefore.accounts.some((a) => a.email === targetEmail))
  if (inOrca) {
    const sel = await selectOrcaAgyAccount(targetEmail)
    if (!sel.available) {
      return {
        ok: false,
        message: `Orca 统一切换失败：${sel.error || '请确认 Orca 正在运行'}`,
      }
    }

    // Keep Antigravity Desktop IDE UI label synced on Windows so "标签不一致" never appears
    const paths = getPaths()
    if (process.platform === 'win32') {
      writeUiLabel(targetEmail, paths.appStorage)
    }

    const probeStart = Date.now() - 2000
    const [probe, bridge] = await Promise.all([
      fetchAgyQuota(options.agyPath),
      process.platform === 'win32' ? runPsBridge({ ORCA_AGY_ACTION: 'inspect' }) : Promise.resolve(null),
    ])
    const landed = readTokenIdentityFromLogs(probeStart)
    const landedEmail = sel.currentEmail || landed?.email || targetEmail
    const quota: AgyQuotaSnapshot = probe.ok
      ? { reading: probe.reading, updatedAt: Date.now(), error: null }
      : { reading: null, updatedAt: Date.now(), error: probe.error }
    const status = buildStatusFromBridge(bridge, { overrideTokenEmail: landedEmail, orcaState: sel })

    if (!probe.ok) {
      return {
        ok: false,
        switchedTo: targetEmail,
        quota,
        status,
        message: `Orca 已切换至 ${targetEmail}，但实时额度校验失败：${probe.error}`,
      }
    }

    const extras: string[] = ['Orca 已同步']
    const qSum = summarizeAgyQuota(probe.reading)
    if (qSum) extras.push(qSum)
    const hasIdeOpen = status.runningProcesses.some((p) => p.role.includes('IDE'))
    if (hasIdeOpen) extras.push('桌面端重启后生效')
    return {
      ok: true,
      switchedTo: landedEmail,
      quota,
      status,
      message: `已统一切换至 ${landedEmail}（${extras.join(' · ')}）`,
    }
  }

  // Fallback Path B: Windows Credential Manager local vault for accounts not yet added to Orca Settings → Accounts
  if (process.platform !== 'win32') {
    return { ok: false, message: `Orca 中未找到 ${targetEmail}，请先在 Orca Settings → Accounts 添加该账号` }
  }

  const prevIdentity = readTokenIdentityFromLogs(0)
  const uiLabel = readUiLabel()
  const currentEmail = prevIdentity?.email || uiLabel || ''
  const backupEmail = currentEmail && currentEmail !== targetEmail ? currentEmail : ''

  // Allow 1-click auto-stopping ONLY idle Orca ACP servers when no turn is writing (matching Magpie's agy_acp.go)
  const activeTurn = hasActiveAgyTurn()
  const envVars: Record<string, string> = {
    ORCA_AGY_ACTION: 'switch',
    ORCA_AGY_SRC_TARGET: vaultTargetFor(targetEmail),
    ORCA_AGY_COMMENT: `Antigravity active (restored from ${targetEmail})`,
    ORCA_AGY_STOP: options.stopProcesses ? '1' : '0',
    ORCA_AGY_AUTO_IDLE_ACP: activeTurn ? '0' : '1',
  }
  if (backupEmail) {
    envVars.ORCA_AGY_BACKUP_TARGET = vaultTargetFor(backupEmail)
    envVars.ORCA_AGY_BACKUP_COMMENT = `Antigravity profile: ${backupEmail}`
  }

  // Single atomic PowerShell call: verify vault + check/stop processes + confirm 0 left + backup + restore
  const sw = await runPsBridge(envVars)
  if (!sw.ok) {
    if (sw.error === 'VAULT_NOT_FOUND') {
      return {
        ok: false,
        message: `保险库中尚未保存 ${targetEmail}，请先登录该账号并点击「保存当前」。`,
      }
    }
    if (sw.needsStopProcesses) {
      const running = normalizeArray(sw.processes)
      const msg =
        sw.error === 'PROCESS_RESPAWNED'
          ? `检测到有进程刚刚重新启动（${running.map((p) => p.role).join(', ')}），已中止切换。`
          : sw.error ||
            `检测到 ${running.length} 个相关进程仍在运行${activeTurn ? '（且有 Antigravity 对话正在进行中，建议等本轮回复结束）' : ''}，切换前需先关闭相关进程以防共享凭据槽冲突。`
      return {
        ok: false,
        needsStopProcesses: true,
        runningProcesses: running,
        message: msg,
      }
    }
    return { ok: false, message: `切换凭据失败：${sw.error || '未知错误'}` }
  }

  // Record backup metadata if current active slot was backed up
  const backedUp = sw.backedUp && backupEmail ? backupEmail : undefined
  const meta = loadProfileMeta()
  if (backedUp) {
    const existing = meta[backedUp]
    const curScope = readScopeHash()
    meta[backedUp] = {
      Email: backedUp,
      Alias: existing?.Alias || null,
      ScopeHash: curScope && uiLabel === backedUp ? curScope : existing?.ScopeHash || null,
      SavedAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    }
    saveProfileMeta(meta)
  }

  // Sync credential-user-scope & Desktop UI label while IDE is closed
  const targetMeta = meta[targetEmail]
  const paths = getPaths()
  if (targetMeta?.ScopeHash) {
    try {
      writeScopeHash(targetMeta.ScopeHash, paths.scopeFile)
    } catch {
      // best effort
    }
  } else {
    const curScope = readScopeHash(paths.scopeFile)
    if (curScope) {
      const belongsToOther = Object.entries(meta).some(
        ([k, v]) => k !== targetEmail && v.ScopeHash && v.ScopeHash === curScope,
      )
      if (belongsToOther) {
        try {
          fs.rmSync(paths.scopeFile, { force: true })
        } catch {
          // ignore
        }
      }
    }
  }
  writeUiLabel(targetEmail, paths.appStorage)

  // Live verification via official `agy -p /usage --output-format json`
  const probeStart = Date.now() - 2000
  const probe = await fetchAgyQuota(options.agyPath)
  const landed = readTokenIdentityFromLogs(probeStart)
  const quota: AgyQuotaSnapshot = probe.ok
    ? { reading: probe.reading, updatedAt: Date.now(), error: null }
    : { reading: null, updatedAt: Date.now(), error: probe.error }

  // If Antigravity Desktop IDE was previously open and closed for this switch, reopen it on the new account (like Magpie's agy_pick.go)
  let reopenedIde = false
  if (sw.hadIde) {
    const ideExe = path.join(paths.agyInstallDir, 'Antigravity.exe')
    if (fs.existsSync(ideExe)) {
      try {
        const child = spawn(ideExe, [], { detached: true, stdio: 'ignore', windowsHide: false })
        child.unref()
        reopenedIde = true
      } catch {
        // best effort
      }
    }
  }

  const landedEmail = landed?.email || targetEmail
  const status = buildStatusFromBridge(sw, { overrideTokenEmail: landedEmail })

  if (!probe.ok) {
    return {
      ok: false,
      switchedTo: targetEmail,
      backedUp,
      quota,
      status,
      message: `凭据已写入，但实时验证失败（Token 可能已过期）：${probe.error}`,
    }
  }

  if (landed?.email && landed.email !== targetEmail) {
    return {
      ok: false,
      switchedTo: landed.email,
      backedUp,
      quota,
      status,
      message: `保险库槽位与实际账号不匹配：预期 ${targetEmail}，实际认证为 ${landed.email}`,
    }
  }

  const extras: string[] = []
  const qSum = summarizeAgyQuota(probe.reading)
  if (qSum) extras.push(qSum)
  if (backedUp) extras.push(`原账号 ${backedUp} 已备份`)
  if (reopenedIde) extras.push('已自动重启桌面端')
  return {
    ok: true,
    switchedTo: targetEmail,
    backedUp,
    quota,
    status,
    message: `已成功切换至 ${targetEmail}${extras.length ? `（${extras.join(' · ')}）` : ''}`,
  }
}

export async function removeAgyProfile(email: string): Promise<AgySaveProfileResult> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '仅支持 Windows 凭据管理器' }
  }
  const normalized = email.trim().toLowerCase()
  if (!normalized) return { ok: false, message: '账号邮箱不能为空' }

  const delRes = await runPsBridge({
    ORCA_AGY_ACTION: 'delete',
    ORCA_AGY_SRC_TARGET: vaultTargetFor(normalized),
  })
  if (!delRes.ok) {
    return { ok: false, message: `移除保险库凭据失败：${delRes.error || '未知错误'}` }
  }

  const meta = loadProfileMeta()
  if (meta[normalized]) {
    delete meta[normalized]
    saveProfileMeta(meta)
  }

  const status = buildStatusFromBridge(delRes)
  return {
    ok: true,
    email: normalized,
    status,
    message: `已从保险库移除 ${normalized}（不影响当前已登录会话）`,
  }
}

export async function prepareAgyNewLogin(options: {
  stopProcesses?: boolean
  launchAgy?: boolean
  agyPath?: string
} = {}): Promise<AgyPrepareLoginResult> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '仅支持 Windows 凭据管理器' }
  }

  const cur = readTokenIdentityFromLogs(0)?.email || readUiLabel() || ''
  const activeTurn = hasActiveAgyTurn()
  const envVars: Record<string, string> = {
    ORCA_AGY_ACTION: 'prepare',
    ORCA_AGY_STOP: options.stopProcesses ? '1' : '0',
    ORCA_AGY_AUTO_IDLE_ACP: activeTurn ? '0' : '1',
  }
  if (cur) {
    envVars.ORCA_AGY_BACKUP_TARGET = vaultTargetFor(cur)
    envVars.ORCA_AGY_BACKUP_COMMENT = `Antigravity profile: ${cur}`
  }

  const prepRes = await runPsBridge(envVars)
  if (!prepRes.ok) {
    if (prepRes.needsStopProcesses) {
      const running = normalizeArray(prepRes.processes)
      return {
        ok: false,
        needsStopProcesses: true,
        runningProcesses: running,
        message:
          prepRes.error ||
          `检测到 ${running.length} 个相关进程仍在运行${activeTurn ? '（且有 Antigravity 对话正在进行中，建议等本轮回复结束）' : ''}，清空当前登录槽前需先关闭相关进程。`,
      }
    }
    return { ok: false, message: `清理活跃凭据槽失败：${prepRes.error || '未知错误'}` }
  }

  if (options.launchAgy !== false) {
    try {
      const child = spawn(options.agyPath || 'agy', [], {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      })
      child.unref()
    } catch {
      // User can launch agy manually
    }
  }

  const status = buildStatusFromBridge(prepRes, { overrideTokenEmail: null })
  return {
    ok: true,
    status,
    message: '已清空当前活跃槽（原保险库账号均已保留）。请在新打开的窗口完成 Google OAuth 登录，完成后点击「保存当前」。',
  }
}
