import {
  TJ_CHEESE_DATA_URI,
  TJ_DUO_DATA_URI,
  TJ_FONT_WOFF2_DATA_URI,
  TJ_HOLE_DATA_URI,
  TJ_LOGO_DATA_URI,
} from './tom-jerry-assets.ts'

const STYLE_ID = 'tj-theme-assets-style'

/**
 * Lazily injects the offline vintage cartoon `@font-face` and Tom & Jerry texture
 * CSS variables the first time `themeAccent === 'tomjerry'` is activated.
 */
export function ensureTomJerryThemeAssets(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = [
    '@font-face {',
    "  font-family: 'TJ Vintage';",
    `  src: url("${TJ_FONT_WOFF2_DATA_URI}") format("woff2");`,
    '  font-weight: 400 900;',
    '  font-style: normal;',
    '  font-display: swap;',
    '}',
    "html[data-accent='tomjerry'] {",
    `  --tj-cheese-img: url("${TJ_CHEESE_DATA_URI}");`,
    `  --tj-hole-img: url("${TJ_HOLE_DATA_URI}");`,
    '}',
  ].join('\n')
  document.head.append(style)
}

/**
 * Compact, refined Tom & Jerry (1940) header strip (~68px) rendered only when
 * `themeAccent === 'tomjerry'`. Features:
 * - Official transparent "TOM and JERRY" classic red logo (Wikimedia Commons, inline WebP)
 * - Clean cutout of classic cel-shaded Tom & Jerry holding Swiss cheese
 * - Full light & dark theme adaptation without interfering with data readability
 */
export function buildTomJerryBanner(): HTMLElement {
  ensureTomJerryThemeAssets()

  const banner = document.createElement('div')
  banner.className = 'tj-banner'
  banner.setAttribute('aria-label', 'Tom and Jerry 1940 theme')

  // Subtle vintage cinema radial glow accent
  const sheen = document.createElement('div')
  sheen.className = 'tj-sheen'
  sheen.setAttribute('aria-hidden', 'true')
  banner.append(sheen)

  // Left: Classic transparent TOM and JERRY wordmark + 1940 cinema badge
  const left = document.createElement('div')
  left.className = 'tj-brand'

  const logo = document.createElement('img')
  logo.className = 'tj-logo-img'
  logo.src = TJ_LOGO_DATA_URI
  logo.alt = 'Tom and Jerry'
  logo.draggable = false

  const subRow = document.createElement('div')
  subRow.className = 'tj-sub'
  const eraPill = document.createElement('span')
  eraPill.className = 'tj-era-pill num'
  eraPill.textContent = '1940'
  const subLabel = document.createElement('span')
  subLabel.className = 'tj-sub-txt'
  subLabel.textContent = 'CLASSIC CHASE'
  subRow.append(eraPill, subLabel)

  left.append(logo, subRow)

  // Right: Clean cutout of classic Tom & Jerry duo
  const artWrap = document.createElement('div')
  artWrap.className = 'tj-duo-wrap'
  artWrap.setAttribute('aria-hidden', 'true')

  const duo = document.createElement('img')
  duo.className = 'tj-duo-img'
  duo.src = TJ_DUO_DATA_URI
  duo.alt = ''
  duo.draggable = false
  artWrap.append(duo)

  banner.append(left, artWrap)
  return banner
}
