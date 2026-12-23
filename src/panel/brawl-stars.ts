import {
  BS_BOX_DATA_URI,
  BS_DUO_DATA_URI,
  BS_EMBLEM_DATA_URI,
  BS_FONT_WOFF2_DATA_URI,
  BS_LOGO_DATA_URI,
} from './brawl-stars-assets.ts'

const STYLE_ID = 'bs-theme-assets-style'

/**
 * Lazily injects the official Brawl Stars game font (`Lilita One`) and offline
 * emblem/Mega Box texture CSS variables the first time `themeAccent === 'brawlstars'` activates.
 */
export function ensureBrawlStarsThemeAssets(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = [
    '@font-face {',
    "  font-family: 'Brawl Lilita';",
    `  src: url("${BS_FONT_WOFF2_DATA_URI}") format("woff2");`,
    '  font-weight: 400 900;',
    '  font-style: normal;',
    '  font-display: swap;',
    '}',
    "html[data-accent='brawlstars'] {",
    `  --bs-emblem-img: url("${BS_EMBLEM_DATA_URI}");`,
    `  --bs-box-img: url("${BS_BOX_DATA_URI}");`,
    '}',
  ].join('\n')
  document.head.append(style)
}

/**
 * Compact, punchy Brawl Stars (Starr Park) header strip (~68px) rendered only when
 * `themeAccent === 'brawlstars'`. Features:
 * - Official transparent "BRAWL STARS" 2025 logo (inline WebP)
 * - Clean cutout of Shelly & Spike duo with thick cel outlines
 * - Subtle diagonal arena sheen, fully adapted for both light & dark themes
 */
export function buildBrawlStarsBanner(): HTMLElement {
  ensureBrawlStarsThemeAssets()

  const banner = document.createElement('div')
  banner.className = 'bs-banner'
  banner.setAttribute('aria-label', 'Brawl Stars theme')

  // Subtle diagonal arcade arena stripe sheen
  const sheen = document.createElement('div')
  sheen.className = 'bs-sheen'
  sheen.setAttribute('aria-hidden', 'true')
  banner.append(sheen)

  // Left: Official BRAWL STARS logo + Starr Park tag
  const left = document.createElement('div')
  left.className = 'bs-brand'

  const logo = document.createElement('img')
  logo.className = 'bs-logo-img'
  logo.src = BS_LOGO_DATA_URI
  logo.alt = 'Brawl Stars'
  logo.draggable = false

  const subRow = document.createElement('div')
  subRow.className = 'bs-sub'
  const pill = document.createElement('span')
  pill.className = 'bs-tag-pill num'
  pill.textContent = 'SHOWDOWN'
  const subLabel = document.createElement('span')
  subLabel.className = 'bs-sub-txt'
  subLabel.textContent = 'STARR PARK'
  subRow.append(pill, subLabel)

  left.append(logo, subRow)

  // Right: Shelly & Spike cutout duo
  const artWrap = document.createElement('div')
  artWrap.className = 'bs-duo-wrap'
  artWrap.setAttribute('aria-hidden', 'true')

  const duo = document.createElement('img')
  duo.className = 'bs-duo-img'
  duo.src = BS_DUO_DATA_URI
  duo.alt = ''
  duo.draggable = false
  artWrap.append(duo)

  banner.append(left, artWrap)
  return banner
}
