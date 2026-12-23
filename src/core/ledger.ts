import type {
  AccountCycleEntry,
  AccountCycleGroup,
  AccountCyclesResponse,
  AgyCycleAnchor,
  AgyProfileQuotaCache,
  AgyProfileWeeklyUsage,
  HeatmapDay,
  HeatmapQuery,
  HeatmapResponse,
  LedgerQuery,
  LedgerResponse,
  ModelSpeedItem,
  NamedOption,
  ProviderSpeedItem,
  ScanStats,
  SeriesCell,
  SeriesPoint,
  ShareItem,
  SplitDimension,
  Totals,
  UsageRecord,
} from '../protocol.ts'
import { decodeSpan, median, rowFloorSpeed, rowSpeed, SPEED_MIN_TOKENS } from './metrics.ts'

const DIMENSIONS: readonly SplitDimension[] = ['model', 'agent', 'provider', 'account', 'modelAt']
const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
const HOUR_MS = 3_600_000

const QUARTER_HOUR_MS = 900_000
const MAX_TZ_BUCKET_CACHE = 8192
const MAX_MIDNIGHT_CACHE = 1024

interface ZonedParts {
  year: number
  month: number
  day: number
  hour: number
  dayKey: string
  hourKey: string
}

interface TzHelper {
  tz: string
  fmt: Intl.DateTimeFormat
  buckets: Map<number, ZonedParts>
  midnights: Map<string, number>
}

const tzHelperCache = new Map<string, TzHelper>()
const validTzNames = new Map<string, string>()

function safeTimezone(tz?: string): string {
  if (tz) {
    const cached = validTzNames.get(tz)
    if (cached) return cached
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz })
      validTzNames.set(tz, tz)
      return tz
    } catch {
      // fall through
    }
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function getTzHelper(tz: string): TzHelper {
  let helper = tzHelperCache.get(tz)
  if (!helper) {
    helper = {
      tz,
      fmt: new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23',
      }),
      buckets: new Map(),
      midnights: new Map(),
    }
    tzHelperCache.set(tz, helper)
  }
  return helper
}

/**
 * Resolves local calendar parts for `ts` in `tz`, cached by 15-minute UTC slots
 * (exact for every IANA timezone including +05:30 / +05:45 and DST transitions).
 */
function getZonedParts(ts: number, helper: TzHelper): ZonedParts {
  const bucket = Math.floor(ts / QUARTER_HOUR_MS)
  const hit = helper.buckets.get(bucket)
  if (hit) return hit

  const parts = helper.fmt.formatToParts(new Date(ts))
  let year = 1970
  let month = 1
  let day = 1
  let hour = 0
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value)
    else if (p.type === 'month') month = Number(p.value)
    else if (p.type === 'day') day = Number(p.value)
    else if (p.type === 'hour') hour = Number(p.value) % 24
  }
  const mm = String(month).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  const hh = String(hour).padStart(2, '0')
  const dayKey = `${year}-${mm}-${dd}`
  const res: ZonedParts = { year, month, day, hour, dayKey, hourKey: `${dayKey}T${hh}` }
  if (helper.buckets.size >= MAX_TZ_BUCKET_CACHE) helper.buckets.clear()
  helper.buckets.set(bucket, res)
  return res
}

/** Finds the UTC epoch ms corresponding to midnight 00:00 of `dayKey` (YYYY-MM-DD) in `tz`. */
function zonedMidnightMs(dayKey: string, helper: TzHelper): number {
  const hit = helper.midnights.get(dayKey)
  if (hit !== undefined) return hit
  const [y, m, d] = dayKey.split('-').map(Number)
  let guess = Date.UTC(y, m - 1, d, 0, 0, 0)
  // Three Newton-like refinement iterations handle any timezone offset & DST cleanly
  for (let i = 0; i < 3; i++) {
    const p = getZonedParts(guess, helper)
    const targetUtc = Date.UTC(y, m - 1, d, 0, 0, 0)
    const actualUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, 0, 0)
    const diff = targetUtc - actualUtc
    if (diff === 0) break
    guess += diff
  }
  if (helper.midnights.size >= MAX_MIDNIGHT_CACHE) helper.midnights.clear()
  helper.midnights.set(dayKey, guess)
  return guess
}

function addDaysKey(dayKey: string, delta: number): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d + delta))
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

function weekStartKey(dayKey: string): string {
  const [y, m, d] = dayKey.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  // Monday as start of week (matches Magpie)
  const dow = (dt.getUTCDay() + 6) % 7
  dt.setUTCDate(dt.getUTCDate() - dow)
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`
}

function shortDayLabel(dayKey: string): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const [, m, d] = dayKey.split('-').map(Number)
  return `${months[(m - 1) % 12]} ${d}`
}

export interface PeriodWindow {
  period: string
  startMs: number
  endMs: number
  bucket: 'hour' | 'day' | 'week'
  slots: { key: string; label: string; time: string; day?: string }[]
}

export function resolvePeriodWindow(
  periodRaw: string,
  tz: string,
  nowMs: number,
  allRecords: readonly UsageRecord[],
): PeriodWindow {
  const fmt = getTzHelper(tz)
  const today = getZonedParts(nowMs, fmt)
  const period = (periodRaw || 'today').trim()

  // Custom range: YYYY-MM-DD..YYYY-MM-DD
  const rangeMatch = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(period)
  if (rangeMatch) {
    let [, a, b] = rangeMatch
    if (b < a) [a, b] = [b, a]
    const startMs = zonedMidnightMs(a, fmt)
    const endMs = zonedMidnightMs(addDaysKey(b, 1), fmt)
    const days = Math.max(1, Math.round((endMs - startMs) / DAY_MS))
    if (days === 1) {
      const slots = Array.from({ length: 24 }, (_, h) => {
        const hh = String(h).padStart(2, '0')
        return {
          key: `${a}T${hh}`,
          label: `${hh}:00`,
          time: new Date(startMs + h * HOUR_MS).toISOString(),
          day: a,
        }
      })
      return { period: `${a}..${b}`, startMs, endMs, bucket: 'hour', slots }
    }
    if (days <= 45) {
      const slots: PeriodWindow['slots'] = []
      for (let i = 0; i < days; i++) {
        const dk = addDaysKey(a, i)
        slots.push({ key: dk, label: shortDayLabel(dk), time: new Date(zonedMidnightMs(dk, fmt)).toISOString(), day: dk })
      }
      return { period: `${a}..${b}`, startMs, endMs, bucket: 'day', slots }
    }
    const slots: PeriodWindow['slots'] = []
    const seen = new Set<string>()
    for (let i = 0; i < days; i++) {
      const wk = weekStartKey(addDaysKey(a, i))
      if (seen.has(wk)) continue
      seen.add(wk)
      slots.push({ key: wk, label: shortDayLabel(wk), time: new Date(zonedMidnightMs(wk, fmt)).toISOString() })
    }
    return { period: `${a}..${b}`, startMs, endMs, bucket: 'week', slots }
  }

  if (period === 'today') {
    const startMs = zonedMidnightMs(today.dayKey, fmt)
    const endMs = nowMs + 1000
    const slots = Array.from({ length: 24 }, (_, h) => {
      const hh = String(h).padStart(2, '0')
      return {
        key: `${today.dayKey}T${hh}`,
        label: `${hh}:00`,
        time: new Date(startMs + h * HOUR_MS).toISOString(),
        day: today.dayKey,
      }
    })
    return { period: 'today', startMs, endMs, bucket: 'hour', slots }
  }

  if (period === '7d' || period === '30d') {
    const days = period === '7d' ? 7 : 30
    const startDay = addDaysKey(today.dayKey, -(days - 1))
    const startMs = zonedMidnightMs(startDay, fmt)
    const endMs = nowMs + 1000
    const slots: PeriodWindow['slots'] = []
    for (let i = 0; i < days; i++) {
      const dk = addDaysKey(startDay, i)
      slots.push({ key: dk, label: shortDayLabel(dk), time: new Date(zonedMidnightMs(dk, fmt)).toISOString(), day: dk })
    }
    return { period, startMs, endMs, bucket: 'day', slots }
  }

  // 'all'
  let minTs = nowMs
  for (const r of allRecords) {
    if (r.ts > 0 && r.ts < minTs) minTs = r.ts
  }
  const startDay = allRecords.length ? getZonedParts(minTs, fmt).dayKey : addDaysKey(today.dayKey, -29)
  const startMs = zonedMidnightMs(startDay, fmt)
  const endMs = nowMs + 1000
  const days = Math.max(1, Math.round((zonedMidnightMs(addDaysKey(today.dayKey, 1), fmt) - startMs) / DAY_MS))

  if (days <= 45) {
    const slots: PeriodWindow['slots'] = []
    for (let i = 0; i < days; i++) {
      const dk = addDaysKey(startDay, i)
      slots.push({ key: dk, label: shortDayLabel(dk), time: new Date(zonedMidnightMs(dk, fmt)).toISOString(), day: dk })
    }
    return { period: 'all', startMs, endMs, bucket: 'day', slots }
  }

  const slots: PeriodWindow['slots'] = []
  const seen = new Set<string>()
  for (let i = 0; i < days; i++) {
    const wk = weekStartKey(addDaysKey(startDay, i))
    if (seen.has(wk)) continue
    seen.add(wk)
    slots.push({ key: wk, label: shortDayLabel(wk), time: new Date(zonedMidnightMs(wk, fmt)).toISOString() })
  }
  return { period: 'all', startMs, endMs, bucket: 'week', slots }
}

function emptyTotals(): Totals {
  return {
    calls: 0,
    errors: 0,
    canceled: 0,
    retried: 0,
    input: 0,
    output: 0,
    cache_read: 0,
    cache_write: 0,
    cache_unknown: 0,
    cache_unknown_calls: 0,
    reasoning: 0,
    cost: 0,
    unpriced: 0,
    timed: 0,
    ttft_ms: 0,
    decode_ms: 0,
    decode_out: 0,
    decode_n: 0,
    floor_out: 0,
    floor_ms: 0,
    floor_n: 0,
    median_tps: 0,
    median_floor_tps: 0,
  }
}

export function computeTotals(rows: readonly UsageRecord[]): Totals {
  const t = emptyTotals()
  const decodeSpeeds: number[] = []
  const floorSpeeds: number[] = []

  for (const r of rows) {
    t.calls++
    if (r.failed) t.errors++
    if (r.canceled) t.canceled++
    t.input += r.in
    t.output += r.out
    t.cache_read += r.cache_read
    t.cache_write += r.cache_write
    t.reasoning += r.reasoning
    if (r.cache_unknown) {
      t.cache_unknown += r.in
      t.cache_unknown_calls++
    }
    if (r.priced) t.cost += r.cost
    else t.unpriced++

    if (!r.failed && !r.canceled && r.ttft_ms > 0) {
      t.timed++
      t.ttft_ms += r.ttft_ms
    }

    const span = decodeSpan(r)
    if (span) {
      t.decode_out += span.tokens
      t.decode_ms += span.windowMs
      t.decode_n++
      decodeSpeeds.push(span.tokens / (span.windowMs / 1000))
    } else {
      const fl = rowFloorSpeed(r)
      if (fl > 0) {
        t.floor_out += r.out
        t.floor_ms += r.ms
        t.floor_n++
        floorSpeeds.push(fl)
      }
    }
  }

  t.median_tps = median(decodeSpeeds)
  t.median_floor_tps = median(floorSpeeds)
  return t
}

function dimKey(r: UsageRecord, dim: SplitDimension): { id: string; name: string; sub?: string } {
  switch (dim) {
    case 'agent':
      return { id: r.agent, name: r.agentName }
    case 'provider':
      return { id: r.provider, name: r.providerName }
    case 'account':
      return r.account ? { id: r.account, name: r.account } : { id: '__unknown__', name: '未识别账号' }
    case 'model': {
      const m = r.served || r.model || 'unknown'
      return { id: m, name: m }
    }
    case 'modelAt': {
      const m = r.served || r.model || 'unknown'
      return { id: `${r.provider}/${m}`, name: `${m} · ${r.providerName}`, sub: r.providerName }
    }
  }
}

function buildShares(rows: readonly UsageRecord[], dim: SplitDimension): ShareItem[] {
  const map = new Map<string, ShareItem & { speedSamples: number[] }>()
  for (const r of rows) {
    const info = dimKey(r, dim)
    let item = map.get(info.id)
    if (!item) {
      item = {
        id: info.id,
        name: info.name,
        sub: info.sub,
        agent: dim === 'agent' ? r.agent : undefined,
        provider: dim === 'provider' || dim === 'modelAt' ? r.provider : undefined,
        calls: 0,
        errors: 0,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write: 0,
        reasoning: 0,
        tokens: 0,
        cost: 0,
        unpriced: 0,
        timed: 0,
        ttft_ms: 0,
        decode_out: 0,
        decode_ms: 0,
        decode_n: 0,
        tps: 0,
        speedSamples: [],
      }
      map.set(info.id, item)
    }
    item.calls++
    if (r.failed) item.errors++
    item.input += r.in
    item.output += r.out
    item.cache_read += r.cache_read
    item.cache_write += r.cache_write
    item.reasoning += r.reasoning
    item.tokens += r.in + r.out + r.cache_read + r.cache_write
    if (r.priced) item.cost += r.cost
    else item.unpriced++
    if (!r.failed && !r.canceled && r.ttft_ms > 0) {
      item.timed++
      item.ttft_ms += r.ttft_ms
    }
    const span = decodeSpan(r)
    if (span) {
      item.decode_out += span.tokens
      item.decode_ms += span.windowMs
      item.decode_n++
      item.speedSamples.push(span.tokens / (span.windowMs / 1000))
    }
  }

  return Array.from(map.values())
    .map(({ speedSamples, ...rest }) => ({
      ...rest,
      tps: speedSamples.length ? median(speedSamples) : rest.decode_ms > 0 ? rest.decode_out / (rest.decode_ms / 1000) : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls)
}

function emptyCell(): SeriesCell {
  return { calls: 0, errors: 0, tokens: 0, cost: 0, ttft_ms: 0, timed: 0, decode_out: 0, decode_ms: 0, decode_n: 0, tps: 0 }
}

function buildSeries(rows: readonly UsageRecord[], win: PeriodWindow, fmt: TzHelper): SeriesPoint[] {
  const bySlot = new Map<string, SeriesPoint>()
  const points: SeriesPoint[] = win.slots.map((s) => {
    const pt: SeriesPoint = {
      key: s.key,
      label: s.label,
      time: s.time,
      day: s.day,
      calls: 0,
      errors: 0,
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      reasoning: 0,
      cost: 0,
      unpriced: 0,
      ttft_ms: 0,
      timed: 0,
      decode_out: 0,
      decode_ms: 0,
      decode_n: 0,
      tps: 0,
      by: { model: {}, agent: {}, provider: {}, account: {}, modelAt: {} },
    }
    bySlot.set(s.key, pt)
    return pt
  })

  for (const r of rows) {
    const zp = getZonedParts(r.ts, fmt)
    const slotKey = win.bucket === 'hour' ? zp.hourKey : win.bucket === 'day' ? zp.dayKey : weekStartKey(zp.dayKey)
    const pt = bySlot.get(slotKey)
    if (!pt) continue

    const tokens = r.in + r.out + r.cache_read + r.cache_write
    const span = decodeSpan(r)

    pt.calls++
    if (r.failed) pt.errors++
    pt.input += r.in
    pt.output += r.out
    pt.cache_read += r.cache_read
    pt.cache_write += r.cache_write
    pt.reasoning += r.reasoning
    if (r.priced) pt.cost += r.cost
    else pt.unpriced++
    if (!r.failed && !r.canceled && r.ttft_ms > 0) {
      pt.timed++
      pt.ttft_ms += r.ttft_ms
    }
    if (span) {
      pt.decode_out += span.tokens
      pt.decode_ms += span.windowMs
      pt.decode_n++
    }

    for (const dim of DIMENSIONS) {
      const k = dimKey(r, dim).id
      const cell = pt.by[dim][k] || (pt.by[dim][k] = emptyCell())
      cell.calls++
      if (r.failed) cell.errors++
      cell.tokens += tokens
      if (r.priced) cell.cost += r.cost
      if (!r.failed && !r.canceled && r.ttft_ms > 0) {
        cell.timed++
        cell.ttft_ms += r.ttft_ms
      }
      if (span) {
        cell.decode_out += span.tokens
        cell.decode_ms += span.windowMs
        cell.decode_n++
      }
    }
  }

  for (const pt of points) {
    pt.tps = pt.decode_ms > 0 ? pt.decode_out / (pt.decode_ms / 1000) : 0
    for (const dim of DIMENSIONS) {
      for (const cell of Object.values(pt.by[dim])) {
        cell.tps = cell.decode_ms > 0 ? cell.decode_out / (cell.decode_ms / 1000) : 0
      }
    }
  }

  return points
}

function buildSpeeds(rows: readonly UsageRecord[]): { speeds: ModelSpeedItem[]; providerSpeeds: ProviderSpeedItem[] } {
  const byModel = new Map<string, { tps: number[]; ttft: number[]; requests: number }>()
  const byProvModel = new Map<
    string,
    { model: string; provider: string; providerName: string; tps: number[]; ttft: number[]; requests: number; tries: number }
  >()

  for (const r of rows) {
    const model = r.served || r.model
    if (!model) continue

    const pmKey = `${r.provider}/${model}`
    let pm = byProvModel.get(pmKey)
    if (!pm) {
      pm = { model, provider: r.provider, providerName: r.providerName, tps: [], ttft: [], requests: 0, tries: 0 }
      byProvModel.set(pmKey, pm)
    }
    pm.tries++

    if (r.failed || r.canceled) continue
    const spd = rowSpeed(r)
    const hasTps = spd > 0 && r.out >= SPEED_MIN_TOKENS
    const hasTtft = r.ttft_ms > 0
    if (!hasTps && !hasTtft) continue

    let m = byModel.get(model)
    if (!m) {
      m = { tps: [], ttft: [], requests: 0 }
      byModel.set(model, m)
    }
    m.requests++
    pm.requests++
    if (hasTps) {
      m.tps.push(spd)
      pm.tps.push(spd)
    }
    if (hasTtft) {
      m.ttft.push(r.ttft_ms)
      pm.ttft.push(r.ttft_ms)
    }
  }

  const speeds: ModelSpeedItem[] = Array.from(byModel.entries())
    .map(([model, v]) => ({
      model,
      name: model,
      requests: v.requests,
      tps: median(v.tps),
      tps_n: v.tps.length,
      ttft_ms: Math.round(median(v.ttft)),
    }))
    .sort((a, b) => b.tps - a.tps || b.requests - a.requests)

  const providerSpeeds: ProviderSpeedItem[] = Array.from(byProvModel.values())
    .filter((v) => v.requests > 0)
    .map((v) => ({
      model: v.model,
      name: v.model,
      provider: v.provider,
      provider_name: v.providerName,
      requests: v.requests,
      tries: v.tries,
      tps: median(v.tps),
      tps_n: v.tps.length,
      ttft_ms: Math.round(median(v.ttft)),
    }))
    .sort((a, b) => b.tps - a.tps || b.requests - a.requests)

  return { speeds, providerSpeeds }
}

function matchesFilter(
  r: UsageRecord,
  query: LedgerQuery,
  fmt: TzHelper,
  omit?: SplitDimension | 'day',
  qLower?: string,
): boolean {
  if (omit !== 'day' && query.day) {
    const dk = getZonedParts(r.ts, fmt).dayKey
    if (dk !== query.day) return false
  }
  if (omit !== 'agent' && query.agent && r.agent !== query.agent) return false
  if (omit !== 'provider' && query.provider && r.provider !== query.provider) return false
  if (omit !== 'account' && query.account) {
    const acct = r.account || '__unknown__'
    if (acct !== query.account) return false
  }
  if (omit !== 'model' && omit !== 'modelAt' && query.model) {
    const m = r.served || r.model
    if (m !== query.model && r.model !== query.model && r.req !== query.model) return false
  }
  if (query.status === 'failed' && !r.failed) return false
  if (query.status === 'retried') return false // local session logs do not record gateway retries
  if (qLower) {
    const hay = `${r.model} ${r.served} ${r.req} ${r.agent} ${r.agentName} ${r.providerName} ${r.account || ''} ${r.session} ${r.err || ''}`.toLowerCase()
    if (!hay.includes(qLower)) return false
  }
  return true
}

function hasFilterForDim(query: LedgerQuery, dim: SplitDimension): boolean {
  if (dim === 'agent') return Boolean(query.agent)
  if (dim === 'provider') return Boolean(query.provider)
  if (dim === 'account') return Boolean(query.account)
  return Boolean(query.model)
}

function collectOptions(
  rows: readonly UsageRecord[],
  extract: (r: UsageRecord) => { id: string; name: string },
): NamedOption[] {
  const counts = new Map<string, NamedOption>()
  for (const r of rows) {
    const { id, name } = extract(r)
    if (!id) continue
    const prev = counts.get(id)
    if (prev) prev.count++
    else counts.set(id, { id, name, count: 1 })
  }
  return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

export function queryLedger(
  allRecords: readonly UsageRecord[],
  query: LedgerQuery,
  scanStats: ScanStats,
  nowMs = Date.now(),
): LedgerResponse {
  const tz = safeTimezone(query.tz)
  const fmt = getTzHelper(tz)
  const qLower = query.q ? query.q.trim().toLowerCase() : ''
  const win = resolvePeriodWindow(query.period || 'today', tz, nowMs, allRecords)

  // Step 1: Slice to period window
  const inPeriod = allRecords.filter((r) => r.ts >= win.startMs && r.ts <= win.endMs)

  // Step 2: Filter rows (with and without day filter for chart series)
  const hasAnyNonDayFilter = Boolean(query.agent || query.provider || query.account || query.model || query.status || qLower)
  const filteredWithoutDay = hasAnyNonDayFilter
    ? inPeriod.filter((r) => matchesFilter(r, query, fmt, 'day', qLower))
    : inPeriod
  const filtered = query.day ? filteredWithoutDay.filter((r) => matchesFilter(r, query, fmt, undefined, qLower)) : filteredWithoutDay

  // Step 3: Build `by` (unpicked dimension stays visible to switch between options) & `chartBy`
  const by = {} as Record<SplitDimension, ShareItem[]>
  const chartBy = {} as Record<SplitDimension, ShareItem[]>
  for (const dim of DIMENSIONS) {
    const chartShares = buildShares(filteredWithoutDay, dim)
    chartBy[dim] = chartShares
    if (!hasFilterForDim(query, dim) && !query.day) {
      by[dim] = chartShares
    } else if (!hasFilterForDim(query, dim)) {
      by[dim] = buildShares(filtered, dim)
    } else {
      const rowsForDim = inPeriod.filter((r) => matchesFilter(r, query, fmt, dim, qLower))
      by[dim] = buildShares(rowsForDim, dim)
    }
  }

  // Step 4: Totals, Series, Speeds, Filter dropdown options
  const totals = computeTotals(filtered)
  const series = buildSeries(filteredWithoutDay, win, fmt)
  const { speeds, providerSpeeds } = buildSpeeds(filtered)

  const agents = collectOptions(inPeriod, (r) => ({ id: r.agent, name: r.agentName }))
  const providers = collectOptions(inPeriod, (r) => ({ id: r.provider, name: r.providerName }))
  const accounts = collectOptions(inPeriod, (r) =>
    r.account ? { id: r.account, name: r.account } : { id: '', name: '' },
  )
  const modelsSource = query.model ? inPeriod.filter((r) => matchesFilter(r, query, fmt, 'model', qLower)) : filtered
  const models = collectOptions(
    modelsSource,
    (r) => {
      const m = r.served || r.model
      return { id: m, name: m }
    },
  )

  const limit = Math.max(1, Math.min(200, query.limit ?? 50))
  const total = filtered.length
  const offset = Math.max(0, Math.min(query.offset ?? 0, Math.max(0, total - 1)))
  const rows = filtered.slice(offset, offset + limit)

  return {
    period: win.period,
    day: query.day || '',
    bucket: win.bucket,
    offset,
    limit,
    total,
    rows,
    totals,
    series,
    by,
    chartBy,
    agents,
    providers,
    accounts,
    models,
    speeds,
    providerSpeeds,
    speedMin: SPEED_MIN_TOKENS,
    scanStats,
  }
}

export const HEATMAP_WEEKS = 53

export function queryHeatmap(
  allRecords: readonly UsageRecord[],
  query: HeatmapQuery = {},
  nowMs = Date.now(),
): HeatmapResponse {
  const tz = safeTimezone(query.tz)
  const fmt = getTzHelper(tz)
  const qLower = query.q ? query.q.trim().toLowerCase() : ''
  const to = getZonedParts(nowMs, fmt).dayKey
  const from = addDaysKey(weekStartKey(to), -7 * (HEATMAP_WEEKS - 1))
  const startMs = zonedMidnightMs(from, fmt)
  const endMs = zonedMidnightMs(addDaysKey(to, 1), fmt) - 1

  const hasFilter = Boolean(query.agent || query.provider || query.account || query.model || query.status || qLower)
  const filterQuery: LedgerQuery = {
    period: 'all',
    tz,
    agent: query.agent,
    provider: query.provider,
    account: query.account,
    model: query.model,
    status: query.status,
    q: query.q,
  }

  const byDay = new Map<string, { date: string; calls: number; tokens: number; cost: number; unpriced: number }>()
  for (const r of allRecords) {
    if (r.ts < startMs || r.ts > endMs) continue
    if (hasFilter && !matchesFilter(r, filterQuery, fmt, 'day', qLower)) continue
    const dayKey = getZonedParts(r.ts, fmt).dayKey
    if (dayKey < from || dayKey > to) continue
    let d = byDay.get(dayKey)
    if (!d) {
      d = { date: dayKey, calls: 0, tokens: 0, cost: 0, unpriced: 0 }
      byDay.set(dayKey, d)
    }
    const tok = r.in + r.out + r.cache_read + r.cache_write
    d.calls += 1
    d.tokens += tok
    if (r.priced) {
      d.cost += r.cost
    } else if (tok > 0) {
      d.unpriced += 1
    }
  }

  const days: HeatmapDay[] = Array.from(byDay.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => {
      const item: HeatmapDay = {
        date: d.date,
        calls: d.calls,
        tokens: d.tokens,
        cost: Number(d.cost.toFixed(6)),
      }
      if (d.unpriced > 0) item.unpriced = d.unpriced
      return item
    })

  return { from, to, days }
}

export function filterMatchingRecords(
  allRecords: readonly UsageRecord[],
  query: LedgerQuery,
  nowMs = Date.now(),
): UsageRecord[] {
  const tz = safeTimezone(query.tz)
  const fmt = getTzHelper(tz)
  const qLower = query.q ? query.q.trim().toLowerCase() : ''
  const win = resolvePeriodWindow(query.period || 'today', tz, nowMs, allRecords)
  return allRecords.filter((r) => r.ts >= win.startMs && r.ts <= win.endMs && matchesFilter(r, query, fmt, undefined, qLower))
}

/** Lightweight O(n_today) summary for the status bar (avoids full ledger/series/speeds computation). */
export function computeTodaySummary(
  allRecords: readonly UsageRecord[],
  tz?: string,
  nowMs = Date.now(),
): { calls: number; tokens: number; cost: number; errors: number } {
  const helper = getTzHelper(safeTimezone(tz))
  const startMs = zonedMidnightMs(getZonedParts(nowMs, helper).dayKey, helper)
  const endMs = nowMs + 1000
  let calls = 0
  let tokens = 0
  let cost = 0
  let errors = 0
  for (const r of allRecords) {
    if (r.ts < startMs) break // records are sorted newest-first
    if (r.ts > endMs) continue
    calls++
    if (r.failed) errors++
    tokens += r.in + r.out + r.cache_read + r.cache_write
    if (r.priced) cost += r.cost
  }
  return { calls, tokens, cost, errors }
}

/**
 * Computes rolling 7-day token usage (and current 7-day quota cycle usage when a future
 * Gemini weekly `resetsAt` is known) for a single authenticated account email.
 */
export function computeAccountWeeklyUsage(
  allRecords: readonly UsageRecord[],
  email: string,
  quotaCache?: AgyProfileQuotaCache,
  nowMs = Date.now(),
): AgyProfileWeeklyUsage {
  const norm = email.trim().toLowerCase()
  const cutoff7d = nowMs - WEEK_MS

  let cycleStartAt: number | undefined
  if (quotaCache?.buckets?.length) {
    const weekly = quotaCache.buckets.find(
      (b) => !/claude|gpt|3p/i.test(b.group) && !b.id.startsWith('3p-') && (b.window === 'weekly' || b.id === 'gemini-weekly'),
    )
    if (weekly?.resetsAt && weekly.resetsAt > nowMs) {
      cycleStartAt = weekly.resetsAt - WEEK_MS
    }
  }

  let tokens7d = 0
  let input7d = 0
  let output7d = 0
  let cache7d = 0
  let cacheRead7d = 0
  let cachePrompt7d = 0
  let calls7d = 0
  let cost7d = 0
  let cycleTokens = 0
  let cycleInput = 0
  let cycleOutput = 0
  let cycleCache = 0
  let cycleCacheRead = 0
  let cycleCachePrompt = 0
  let cycleCalls = 0
  let cycleCost = 0

  for (const r of allRecords) {
    if (!r.account || r.account !== norm) continue
    const tok = r.in + r.out + r.cache_read + r.cache_write
    const promptKnown = r.cache_unknown ? 0 : r.in + r.cache_read + r.cache_write
    const cacheReadKnown = r.cache_unknown ? 0 : r.cache_read
    if (r.ts >= cutoff7d && r.ts <= nowMs) {
      tokens7d += tok
      input7d += r.in
      output7d += r.out
      cache7d += r.cache_read + r.cache_write
      cacheRead7d += cacheReadKnown
      cachePrompt7d += promptKnown
      calls7d += 1
      if (r.priced) cost7d += r.cost
    }
    if (cycleStartAt !== undefined && r.ts >= cycleStartAt && r.ts <= nowMs) {
      cycleTokens += tok
      cycleInput += r.in
      cycleOutput += r.out
      cycleCache += r.cache_read + r.cache_write
      cycleCacheRead += cacheReadKnown
      cycleCachePrompt += promptKnown
      cycleCalls += 1
      if (r.priced) cycleCost += r.cost
    }
  }

  const res: AgyProfileWeeklyUsage = {
    tokens7d,
    input7d,
    output7d,
    cache7d,
    cacheRead7d,
    cachePrompt7d,
    cacheHitRate7d: cachePrompt7d > 0 ? Number((cacheRead7d / cachePrompt7d).toFixed(4)) : null,
    calls7d,
    cost7d: Number(cost7d.toFixed(6)),
  }
  if (cycleStartAt !== undefined) {
    res.cycleTokens = cycleTokens
    res.cycleInput = cycleInput
    res.cycleOutput = cycleOutput
    res.cycleCache = cycleCache
    res.cycleCacheRead = cycleCacheRead
    res.cycleCachePrompt = cycleCachePrompt
    res.cycleCacheHitRate = cycleCachePrompt > 0 ? Number((cycleCacheRead / cycleCachePrompt).toFixed(4)) : null
    res.cycleCalls = cycleCalls
    res.cycleCost = Number(cycleCost.toFixed(6))
    res.cycleStartAt = cycleStartAt
  }
  return res
}

const CYCLE_ANCHOR_MERGE_MS = 10 * 60 * 1000 // ±10 min clock/server jitter tolerance
const MAX_CYCLE_ANCHORS_PER_ACCOUNT = 52

/**
 * Inserts or updates an exact observed 7-day quota cycle anchor for an account.
 * Returns a new sorted array (newest-first) capped at 52 cycles (~1 year).
 */
export function upsertCycleAnchor(
  existing: readonly AgyCycleAnchor[] | undefined,
  resetsAt: number,
  usedPercent?: number,
  remainingPercent?: number,
  observedAt = Date.now(),
): AgyCycleAnchor[] {
  if (!Number.isFinite(resetsAt) || resetsAt <= WEEK_MS) return existing ? [...existing] : []
  const startAt = resetsAt - WEEK_MS
  const list = existing ? existing.map((a) => ({ ...a })) : []
  const hit = list.find((a) => Math.abs(a.endAt - resetsAt) <= CYCLE_ANCHOR_MERGE_MS)
  if (hit) {
    // Keep the most recent endAt & peak/latest quota reading
    hit.endAt = resetsAt
    hit.startAt = startAt
    if (typeof usedPercent === 'number' && Number.isFinite(usedPercent)) {
      hit.usedPercent = hit.usedPercent !== undefined ? Math.max(hit.usedPercent, usedPercent) : usedPercent
    }
    if (typeof remainingPercent === 'number' && Number.isFinite(remainingPercent)) {
      hit.remainingPercent =
        hit.remainingPercent !== undefined ? Math.min(hit.remainingPercent, remainingPercent) : remainingPercent
    }
    hit.observedAt = Math.max(hit.observedAt, observedAt)
  } else {
    const entry: AgyCycleAnchor = { startAt, endAt: resetsAt, observedAt }
    if (typeof usedPercent === 'number' && Number.isFinite(usedPercent)) entry.usedPercent = usedPercent
    if (typeof remainingPercent === 'number' && Number.isFinite(remainingPercent)) {
      entry.remainingPercent = remainingPercent
    }
    list.push(entry)
  }
  list.sort((a, b) => b.endAt - a.endAt)
  return list.slice(0, MAX_CYCLE_ANCHORS_PER_ACCOUNT)
}

/**
 * Computes per-account 7-day quota cycle history combining:
 * 1. Exact persisted/live `resetsAt` cycle windows (`estimated: false`), and
 * 2. Retroactively stepped 7-day windows (`estimated: true`) covering older logs prior to the
 *    earliest observed anchor so historical cycles are immediately visible on day 1.
 */
export function computeAccountCycleHistory(
  allRecords: readonly UsageRecord[],
  accountQuotas: Record<string, AgyProfileQuotaCache>,
  persistedAnchors: Record<string, readonly AgyCycleAnchor[]>,
  nowMs = Date.now(),
): AccountCyclesResponse {
  // Group records by normalized account email
  const recsByEmail = new Map<string, UsageRecord[]>()
  for (const r of allRecords) {
    if (!r.account) continue
    const e = r.account.trim().toLowerCase()
    if (!e) continue
    let arr = recsByEmail.get(e)
    if (!arr) {
      arr = []
      recsByEmail.set(e, arr)
    }
    arr.push(r)
  }

  const allEmails = new Set<string>([
    ...recsByEmail.keys(),
    ...Object.keys(accountQuotas).map((k) => k.trim().toLowerCase()),
    ...Object.keys(persistedAnchors).map((k) => k.trim().toLowerCase()),
  ])

  const groups: AccountCycleGroup[] = []

  for (const email of allEmails) {
    if (!email) continue
    const acctRecs = recsByEmail.get(email) || []

    // Merge persisted anchors + current live weekly quota cache anchor
    let exact: AgyCycleAnchor[] = (persistedAnchors[email] || []).map((a) => ({ ...a }))
    const qCache = accountQuotas[email]
    const weeklyBucket = qCache?.buckets?.find(
      (b) => !/claude|gpt|3p/i.test(b.group) && !b.id.startsWith('3p-') && (b.window === 'weekly' || b.id === 'gemini-weekly'),
    )
    if (weeklyBucket?.resetsAt && weeklyBucket.resetsAt > WEEK_MS) {
      exact = upsertCycleAnchor(
        exact,
        weeklyBucket.resetsAt,
        weeklyBucket.usedPercent,
        weeklyBucket.remainingPercent,
        qCache?.updatedAt || nowMs,
      )
    }

    // Build candidate windows: exact observed anchors first
    interface WinSpec {
      startAt: number
      endAt: number
      estimated: boolean
      usedPercent?: number
      remainingPercent?: number
    }
    const windows: WinSpec[] = exact.map((a) => ({
      startAt: a.startAt,
      endAt: a.endAt,
      estimated: false,
      usedPercent: a.usedPercent,
      remainingPercent: a.remainingPercent,
    }))

    if (acctRecs.length > 0) {
      let minTs = Infinity
      let maxTs = 0
      for (const r of acctRecs) {
        if (r.ts > 0 && r.ts < minTs) minTs = r.ts
        if (r.ts > maxTs) maxTs = r.ts
      }

      const overlapsExact = (s: number, e: number) =>
        windows.some((w) => !w.estimated && Math.min(w.endAt, e) - Math.max(w.startAt, s) > DAY_MS)

      // Determine anchor baseline for stepping backward/forward in 7d increments
      if (windows.length > 0) {
        windows.sort((a, b) => a.startAt - b.startAt)
        // Step backward before earliest exact anchor
        let cursorEnd = windows[0].startAt
        let guard = 0
        while (cursorEnd > minTs && guard < 52) {
          const cursorStart = cursorEnd - WEEK_MS
          if (!overlapsExact(cursorStart, cursorEnd)) {
            windows.push({ startAt: cursorStart, endAt: cursorEnd, estimated: true })
          }
          cursorEnd = cursorStart
          guard++
        }
        // Step forward if records exist after latest exact anchor (e.g. used right after reset before /usage ran)
        const latestEnd = Math.max(...windows.filter((w) => !w.estimated).map((w) => w.endAt))
        let fwdStart = latestEnd
        guard = 0
        while (fwdStart <= maxTs && guard < 12) {
          const fwdEnd = fwdStart + WEEK_MS
          if (!overlapsExact(fwdStart, fwdEnd)) {
            windows.push({ startAt: fwdStart, endAt: fwdEnd, estimated: true })
          }
          fwdStart = fwdEnd
          guard++
        }
        // Fill any multi-week gaps between non-adjacent exact anchors
        const exactAsc = windows.filter((w) => !w.estimated).sort((a, b) => a.startAt - b.startAt)
        for (let i = 0; i < exactAsc.length - 1; i++) {
          let gapEnd = exactAsc[i + 1].startAt
          let gapGuard = 0
          while (gapEnd - exactAsc[i].endAt > DAY_MS && gapGuard < 52) {
            const gapStart = Math.max(exactAsc[i].endAt, gapEnd - WEEK_MS)
            if (!overlapsExact(gapStart, gapEnd)) {
              windows.push({ startAt: gapStart, endAt: gapEnd, estimated: true })
            }
            gapEnd = gapStart
            gapGuard++
          }
        }
      } else if (minTs < Infinity) {
        // Account has logs but no observed resetsAt yet: step backward in 7d buckets ending at today+Slack
        let cursorEnd = Math.max(nowMs, maxTs + 1)
        let guard = 0
        while (cursorEnd > minTs && guard < 52) {
          const cursorStart = cursorEnd - WEEK_MS
          windows.push({ startAt: cursorStart, endAt: cursorEnd, estimated: true })
          cursorEnd = cursorStart
          guard++
        }
      }
    }

    // Sort windows newest-first and aggregate matching records
    windows.sort((a, b) => b.endAt - a.endAt)
    const cycles: AccountCycleEntry[] = []
    let totalTokens = 0
    let totalCalls = 0
    let totalCost = 0

    // Assign each record to its first (newest) containing window to prevent boundary double-counting
    const stats = windows.map(() => ({ tokens: 0, input: 0, output: 0, cache: 0, calls: 0, errors: 0, cost: 0 }))
    for (const r of acctRecs) {
      for (let i = 0; i < windows.length; i++) {
        const w = windows[i]
        if (r.ts >= w.startAt && r.ts < w.endAt) {
          const st = stats[i]
          const tok = r.in + r.out + r.cache_read + r.cache_write
          st.tokens += tok
          st.input += r.in
          st.output += r.out
          st.cache += r.cache_read + r.cache_write
          st.calls += 1
          if (r.failed) st.errors += 1
          if (r.priced) st.cost += r.cost
          break
        }
      }
    }

    for (let i = 0; i < windows.length; i++) {
      const w = windows[i]
      const st = stats[i]
      const isCurrent = nowMs >= w.startAt && nowMs < w.endAt
      // Skip empty estimated windows (keep exact observed cycles and current cycle even if 0 calls)
      if (w.estimated && st.calls === 0) continue
      const entry: AccountCycleEntry = {
        id: `${email}:${w.startAt}-${w.endAt}`,
        email,
        startAt: w.startAt,
        endAt: w.endAt,
        current: isCurrent,
        estimated: w.estimated,
        tokens: st.tokens,
        input: st.input,
        output: st.output,
        cache: st.cache,
        calls: st.calls,
        errors: st.errors,
        cost: Number(st.cost.toFixed(6)),
      }
      if (w.usedPercent !== undefined) entry.usedPercent = w.usedPercent
      if (w.remainingPercent !== undefined) entry.remainingPercent = w.remainingPercent
      cycles.push(entry)
      totalTokens += st.tokens
      totalCalls += st.calls
      totalCost += st.cost
    }

    if (cycles.length === 0) continue
    groups.push({
      email,
      totalTokens,
      totalCalls,
      totalCost: Number(totalCost.toFixed(6)),
      cycles,
    })
  }

  groups.sort((a, b) => {
    const aLatest = a.cycles[0]?.endAt || 0
    const bLatest = b.cycles[0]?.endAt || 0
    return bLatest - aLatest || b.totalTokens - a.totalTokens
  })

  return {
    accounts: groups,
    updatedAt: nowMs,
  }
}
