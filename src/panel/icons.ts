const SVG_NS = 'http://www.w3.org/2000/svg'

export function svgIcon(d: string, size = 14, strokeWidth = 1.75): SVGSVGElement {
  const s = document.createElementNS(SVG_NS, 'svg')
  s.setAttribute('viewBox', '0 0 16 16')
  s.setAttribute('width', String(size))
  s.setAttribute('height', String(size))
  s.setAttribute('fill', 'none')
  s.setAttribute('stroke', 'currentColor')
  s.setAttribute('stroke-width', String(strokeWidth))
  s.setAttribute('stroke-linecap', 'round')
  s.setAttribute('stroke-linejoin', 'round')
  s.setAttribute('aria-hidden', 'true')
  const p = document.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', d)
  s.append(p)
  return s
}

export const ICONS = {
  refresh: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3',
  search: 'M7.2 12.2a5 5 0 1 0 0-10 5 5 0 0 0 0 10ZM13.5 13.5 10.8 10.8',
  close: 'M4.5 4.5l7 7M11.5 4.5l-7 7',
  download: 'M8 2.5v7.5M5 7.5 8 10.5l3-3M3 13h10',
  bars: 'M3.5 13V8.5M8 13V3.5M12.5 13V6.5',
  line: 'M2.5 11.5 6 7.5l3 2.5 4.5-6',
  calendar: 'M3 4.5h10v9H3zM5.5 2.5v2M10.5 2.5v2M3 7.5h10',
  chevDown: 'M4 6l4 4 4-4',
  chevRight: 'M6 4l4 4-4 4',
  back: 'M10 3.5 5.5 8 10 12.5',
  pulse: 'M2 8h2.5l1.5-4 2.5 8 1.8-4H14',
  layers: 'M8 2.5 2.5 5.5 8 8.5l5.5-3L8 2.5ZM2.5 8.5 8 11.5l5.5-3M2.5 11.5 8 14l5.5-2.5',
  coin: 'M8 2.5v11M10.8 5c0-1-1.2-1.7-2.8-1.7S5.2 4 5.2 5s1 1.5 2.8 1.9 2.8 1 2.8 2.1-1.2 1.8-2.8 1.8-2.8-.7-2.8-1.8',
  cache: 'M3 5c0-1.1 2.2-2 5-2s5 .9 5 2-2.2 2-5 2-5-.9-5-2Zm0 0v6c0 1.1 2.2 2 5 2s5-.9 5-2V5M3 8c0 1.1 2.2 2 5 2s5-.9 5-2',
  bolt: 'M9 2 3.8 8.8H8L7 14l5.2-6.8H8L9 2Z',
  filter: 'M2.5 3.5h11l-4.2 5v3.8l-2.6 1.2V8.5l-4.2-5Z',
  layout: 'M2.5 3.5h11v3h-11zM2.5 9.5h4.5v3h-4.5zM9 9.5h4.5v3H9z',
  chevUp: 'M4 10l4-4 4 4',
  grip: 'M6 4.5h.01M10 4.5h.01M6 8h.01M10 8h.01M6 11.5h.01M10 11.5h.01',
  help: 'M8 14a6 6 0 1 0 0-12 6 6 0 0 0 0 12ZM6.3 6.2a1.8 1.8 0 0 1 3.4.6c0 1.2-1.7 1.5-1.7 2.4M8 11.4h.01',
}

export const SERIES_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
]
