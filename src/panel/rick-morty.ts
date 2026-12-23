import {
  RM_DUO_DATA_URI,
  RM_FONT_WOFF2_DATA_URI,
  RM_LOGO_DATA_URI,
  RM_PORTAL_DATA_URI,
  RM_SHIP_DATA_URI,
} from './rick-morty-assets.ts'

const STYLE_ID = 'rm-theme-assets-style'

/**
 * Lazily injects the offline Get Schwifty `@font-face` and portal texture CSS variable
 * the first time the Rick & Morty theme is activated (zero cost for other themes).
 */
export function ensureRickMortyThemeAssets(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = [
    '@font-face {',
    "  font-family: 'Get Schwifty';",
    `  src: url("${RM_FONT_WOFF2_DATA_URI}") format("woff2");`,
    '  font-weight: 400 900;',
    '  font-style: normal;',
    '  font-display: swap;',
    '}',
    "html[data-accent='rickmorty'] {",
    `  --rm-portal-img: url("${RM_PORTAL_DATA_URI}");`,
    `  --rm-ship-img: url("${RM_SHIP_DATA_URI}");`,
    '}',
  ].join('\n')
  document.head.append(style)
}

/**
 * Compact, refined Rick & Morty (C-137) header strip (~68px) rendered only when
 * `themeAccent === 'rickmorty'`. Uses:
 * - Official transparent "Rick and Morty" logo (Wikimedia Commons, inline WebP)
 * - Clean cutout of Rick, Morty & the glowing green portal from the reference artwork
 * - Subtle starfield backdrop so data below remains clean and readable
 */
export function buildRickMortyBanner(): HTMLElement {
  ensureRickMortyThemeAssets()

  const banner = document.createElement('div')
  banner.className = 'rm-banner'
  banner.setAttribute('aria-label', 'Rick and Morty C-137 theme')

  // Subtle starfield dust layer
  const stars = document.createElement('div')
  stars.className = 'rm-stars'
  stars.setAttribute('aria-hidden', 'true')
  banner.append(stars)

  // Left: Official transparent Rick and Morty wordmark + subtle C-137 dimension tag
  const left = document.createElement('div')
  left.className = 'rm-brand'

  const logo = document.createElement('img')
  logo.className = 'rm-logo-img'
  logo.src = RM_LOGO_DATA_URI
  logo.alt = 'Rick and Morty'
  logo.draggable = false

  const subRow = document.createElement('div')
  subRow.className = 'rm-sub'
  const dimPill = document.createElement('span')
  dimPill.className = 'rm-dim-pill num'
  dimPill.textContent = 'C-137'
  const subLabel = document.createElement('span')
  subLabel.className = 'rm-sub-txt'
  subLabel.textContent = 'PORTAL TELEMETRY'
  subRow.append(dimPill, subLabel)

  left.append(logo, subRow)

  // Right: Clean cutout of the glowing green portal + Rick & Morty from reference artwork
  const artWrap = document.createElement('div')
  artWrap.className = 'rm-duo-wrap'
  artWrap.setAttribute('aria-hidden', 'true')

  const duo = document.createElement('img')
  duo.className = 'rm-duo-img'
  duo.src = RM_DUO_DATA_URI
  duo.alt = ''
  duo.draggable = false
  artWrap.append(duo)

  banner.append(left, artWrap)
  return banner
}
