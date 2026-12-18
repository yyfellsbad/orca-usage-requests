import type { PluginConfig, UsageRecord } from '../protocol.ts'
import { cacheHitRate, noSpeedReason, rowFloorSpeed, rowSpeed } from '../core/metrics.ts'
import { fmtCost, fmtDuration, fmtExact, fmtPct, fmtTimeFull } from './format.ts'
import { ICONS, svgIcon } from './icons.ts'

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeCopyBtn(text: string, onToast: (msg: string) => void): HTMLButtonElement {
  const b = el('button', 'copy-mini', '复制')
  b.type = 'button'
  b.onclick = async () => {
    try {
      await navigator.clipboard.writeText(text)
      onToast('已复制到剪贴板')
    } catch {
      onToast('复制失败')
    }
  }
  return b
}

export function renderRequestDetail(
  host: HTMLElement,
  r: UsageRecord,
  config: PluginConfig,
  onBack: () => void,
  onToast: (msg: string) => void,
): void {
  const pane = el('div', 'detail-pane')

  // Top back bar
  const bar = el('div', 'detail-bar')
  const back = el('button', 'back-btn')
  back.type = 'button'
  back.append(svgIcon(ICONS.back, 13, 2), el('span', '', '返回请求列表'))
  back.onclick = onBack
  bar.append(back, el('span', 'faint', 'Esc 返回'))
  pane.append(bar)

  // Header card
  const head = el('div', 'detail-head')
  const title = el('h2', 'detail-title', r.served || r.model || r.req || r.agentName)
  const st = el('span', `st-pill${r.failed ? ' bad' : r.canceled ? ' gone' : ''}`)
  st.append(el('i', 'st-dot'))
  st.append(
    document.createTextNode(
      r.status ? `${r.status}${r.failed ? ' · 失败' : ''}` : r.failed ? '失败' : r.canceled ? '已取消' : '成功',
    ),
  )
  head.append(title, st)
  pane.append(head)

  // Metadata definition list (Magpie ledDetail layout)
  const dl = el('dl', 'detail-dl')
  const add = (label: string, value: string | HTMLElement | null | undefined, cls = '', copyText?: string) => {
    if (value === null || value === undefined || value === '') return
    dl.append(el('dt', '', label))
    const dd = el('dd', cls)
    if (typeof value === 'string') dd.append(document.createTextNode(value))
    else dd.append(value)
    if (copyText) dd.append(makeCopyBtn(copyText, onToast))
    dl.append(dd)
  }

  add('时间', fmtTimeFull(r.t), 'num')
  add('Agent', `${r.agentName}${r.subagent ? ' · Subagent' : ''}`)
  add('账号', r.account, 'mono', r.account)
  add('来源 / 供应商', r.providerName)
  add('请求模型', r.req, 'mono', r.req)
  if (r.served && r.served !== r.req) {
    add('响应模型', r.served, `mono${r.swapped ? ' model-swap' : ''}`, r.served)
  }
  add('Effort', r.effort)
  add('Service Tier', r.tier)

  // Tokens breakdown
  const totalTok = r.in + r.out + r.cache_read + r.cache_write
  const ttlParts: string[] = []
  if (r.cache_write_5m) ttlParts.push(`5m: ${fmtExact(r.cache_write_5m)}`)
  if (r.cache_write_1h) ttlParts.push(`1h: ${fmtExact(r.cache_write_1h)}`)
  const tokStr = `${fmtExact(r.in)} in · ${fmtExact(r.out)} out · ${fmtExact(r.cache_read)} cache read · ${fmtExact(r.cache_write)} cache write (总计 ${fmtExact(totalTok)})${ttlParts.length ? ` [${ttlParts.join(', ')}]` : ''}`
  add('Tokens', tokStr, 'num')

  if (r.reasoning > 0) {
    add('Reasoning', `${fmtExact(r.reasoning)} tokens (含在 output 中)`, 'num')
  }

  const hit = cacheHitRate(r)
  add('缓存命中率', hit !== null ? fmtPct(hit) : r.cache_unknown ? '供应商未上报缓存' : '—', 'num')

  add(
    '估算花费',
    r.priced
      ? `${fmtCost(r.cost, config, true)}${r.pricing_model ? ` (参考单价: ${r.pricing_model})` : ' (日志自带费用)'}`
      : '未命中内置定价表',
    r.priced ? 'num cost-cell' : 'faint',
  )

  if (r.ms > 0) {
    add('总耗时', `${r.approx_ms ? '≈' : ''}${fmtDuration(r.ms)} (${fmtExact(r.ms)} ms)`, 'num')
  }
  if (r.ttft_ms > 0) {
    add('首字时间 (TTFT)', `${fmtDuration(r.ttft_ms)} (${fmtExact(r.ttft_ms)} ms)`, 'num')
    if (r.ms > r.ttft_ms) {
      add('生成阶段耗时', fmtDuration(r.ms - r.ttft_ms), 'num')
    }
  }

  const spd = rowSpeed(r)
  const fl = rowFloorSpeed(r)
  if (spd > 0) {
    add('输出速度', `${Math.round(spd).toLocaleString('en-US')} tok/s`, 'num dur-fast')
  } else if (fl > 0) {
    add('输出速度', `≥${Math.round(fl).toLocaleString('en-US')} tok/s (整轮下界)`, 'num')
  } else {
    add('输出速度', `— ${noSpeedReason(r)}`, 'faint')
  }

  add('停止原因', r.stop, 'mono')
  if (r.err_type) add('错误类型', r.err_type, 'bad mono')
  if (r.err) add('错误详情', r.err, 'bad err-box')

  add('Request ID', r.rid, 'mono', r.rid)
  add('Session ID', r.session, 'mono', r.session)
  add('工作目录', r.cwd, 'mono')
  add('日志文件', r.sourceFile, 'mono faint', r.sourceFile)

  pane.append(dl)
  host.replaceChildren(pane)
  back.focus({ preventScroll: true })
}
