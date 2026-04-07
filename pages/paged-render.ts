/**
 * Paged text renderer — splits long text into fixed-size pages using Pretext layout APIs.
 * Supports inline images via {{IMG:url}} markers in the text.
 * Images float to the right side of the page; text wraps around them.
 *
 * Configuration is read from the URL hash as JSON:
 *   #config={"pageWidth":595,"pageHeight":842,"font":"18px serif","lineHeight":28}
 *
 * When no config is provided, sensible A4-like defaults are used.
 * The page exposes a `window.__PAGED_RENDER_READY` flag and `window.__PAGED_PAGE_COUNT`
 * for Playwright to detect completion.
 */

import { prepareWithSegments, layoutNextLine, type LayoutCursor, type PreparedTextWithSegments } from '../src/layout.ts'
import { BODY_COPY } from './demos/dynamic-layout-text.ts'
import { getRectIntervalsForBand, carveTextLineSlots, type Rect, type Interval } from './demos/wrap-geometry.ts'

declare global {
  interface Window {
    __PAGED_RENDER_READY: boolean
    __PAGED_PAGE_COUNT: number
    __PAGED_CONFIG: PagedConfig
  }
}

type ImageFloat = 'right' | 'left'

type PagedConfig = {
  text: string
  pageWidth: number
  pageHeight: number
  marginTop: number
  marginBottom: number
  marginLeft: number
  marginRight: number
  font: string
  lineHeight: number
  headerText: string
  showPageNumbers: boolean
  showHeader: boolean
  title: string
  titleFont: string
  titleLineHeight: number
  imageGap: number
  imageFloat: ImageFloat
  imageWidthFraction: number   // fraction of content width the image occupies (0.0–1.0)
  // Drop cap settings
  dropCap: boolean               // enable drop caps at the start of each paragraph
  dropCapLines: number            // how many body-text lines the drop cap spans (typically 2–4)
  dropCapFontScale: number        // font size multiplier relative to body font (auto-calculated if 0)
  dropCapFont: string             // font override for drop cap; empty string = derived from body font
  dropCapGap: number              // horizontal gap between the drop cap and body text (px)
  dropCapColor: string            // CSS color for the drop cap; empty string = inherit
  // Big text (pull quote) settings — for {{BIG:text}} markers
  bigTextFont: string             // font override; empty = italic + larger body font
  bigTextSizePx: number           // font size in px (0 = auto from body × 2)
  bigTextLineHeight: number       // line-height for the big text (0 = auto from size × 1.2)
  bigTextFloat: ImageFloat        // which side the big text floats to
  bigTextWidthFraction: number    // fraction of content width the big text occupies
  bigTextGap: number              // gap around the big text for text exclusion (px)
  bigTextColor: string            // CSS color; empty = accent color
  bigTextPaddingY: number         // vertical padding above & below the text inside the box (px)
}

const DEFAULT_CONFIG: PagedConfig = {
  text: BODY_COPY,
  pageWidth: 595,       // A4-ish width in px
  pageHeight: 842,      // A4-ish height in px
  marginTop: 64,
  marginBottom: 56,
  marginLeft: 56,
  marginRight: 56,
  font: '17px "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, serif',
  lineHeight: 28,
  headerText: 'SITUATIONAL AWARENESS',
  showPageNumbers: true,
  showHeader: true,
  title: 'Situational Awareness:\nThe Decade Ahead',
  titleFont: '700 36px "Iowan Old Style", "Palatino Linotype", "Book Antiqua", Palatino, serif',
  titleLineHeight: 42,
  imageGap: 14,
  imageFloat: 'right',
  imageWidthFraction: 0.42,
  dropCap: true,
  dropCapLines: 3,
  dropCapFontScale: 0,     // 0 = auto-fit to span dropCapLines
  dropCapFont: '',          // derived from body font
  dropCapGap: 6,
  dropCapColor: '',
  bigTextFont: '',
  bigTextSizePx: 0,           // 0 = auto (body font size × 2)
  bigTextLineHeight: 0,       // 0 = auto (bigTextSizePx × 1.25)
  bigTextFloat: 'right',
  bigTextWidthFraction: 0.42,
  bigTextGap: 12,
  bigTextColor: '',            // empty = use --accent color
  bigTextPaddingY: 8,
}

function readConfig(): PagedConfig {
  const config = { ...DEFAULT_CONFIG }
  const hash = location.hash.slice(1)
  if (hash.startsWith('config=')) {
    try {
      const parsed = JSON.parse(decodeURIComponent(hash.slice('config='.length))) as Partial<PagedConfig>
      Object.assign(config, parsed)
    } catch {
      // fall back to defaults
    }
  }
  return config
}

// --- Content model: text, images, and big text ---

type TextBlock = { kind: 'text'; text: string }
type ImageBlock = { kind: 'image'; url: string; naturalWidth: number; naturalHeight: number }
type BigTextBlock = { kind: 'bigtext'; text: string }
type ContentBlock = TextBlock | ImageBlock | BigTextBlock

/**
 * Unified marker regex — matches both {{IMG:...}} and {{BIG:...}} markers.
 * The named groups `img` and `big` capture the respective payloads.
 */
const MARKER_RE = /\{\{(?:IMG:(.*?)|BIG:(.*?))\}\}/g

type ParsedBlock = TextBlock | { kind: 'image'; url: string } | BigTextBlock

function parseContentBlocks(raw: string): { blocks: ParsedBlock[]; imageUrls: string[] } {
  const blocks: ParsedBlock[] = []
  const imageUrls: string[] = []
  let lastIndex = 0

  for (const match of raw.matchAll(MARKER_RE)) {
    const before = raw.slice(lastIndex, match.index).trim()
    if (before.length > 0) {
      blocks.push({ kind: 'text', text: before })
    }

    if (match[1] !== undefined) {
      // {{IMG:url}}
      const url = match[1]
      blocks.push({ kind: 'image', url })
      imageUrls.push(url)
    } else if (match[2] !== undefined) {
      // {{BIG:text}}
      blocks.push({ kind: 'bigtext', text: match[2] })
    }

    lastIndex = match.index! + match[0].length
  }

  const after = raw.slice(lastIndex).trim()
  if (after.length > 0) {
    blocks.push({ kind: 'text', text: after })
  }

  return { blocks, imageUrls }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`))
    img.src = url
  })
}

async function resolveContentBlocks(raw: string): Promise<ContentBlock[]> {
  const { blocks, imageUrls } = parseContentBlocks(raw)

  // Preload all images in parallel
  const imageMap = new Map<string, HTMLImageElement>()
  const loaded = await Promise.allSettled(imageUrls.map(url => loadImage(url)))
  for (let i = 0; i < imageUrls.length; i++) {
    const result = loaded[i]!
    if (result.status === 'fulfilled') {
      imageMap.set(imageUrls[i]!, result.value)
    }
  }

  return blocks.map(block => {
    if (block.kind === 'text') return block
    if (block.kind === 'bigtext') return block
    const img = imageMap.get(block.url)
    return {
      kind: 'image' as const,
      url: block.url,
      naturalWidth: img?.naturalWidth ?? 400,
      naturalHeight: img?.naturalHeight ?? 300,
    }
  })
}

// --- Page model ---

type PageTextLine = {
  kind: 'text'
  x: number
  y: number
  text: string
  font: string
  lineHeight: number
  className: string
}

type PageImage = {
  kind: 'image'
  x: number
  y: number
  width: number
  height: number
  url: string
}

type PageDropCapElement = {
  kind: 'dropcap'
  x: number
  y: number
  char: string
  font: string
  color: string
}

type PageBigTextElement = {
  kind: 'bigtext'
  x: number
  y: number
  width: number
  height: number
  lines: { text: string; x: number; y: number }[]
  font: string
  lineHeight: number
  color: string
  paddingY: number
}

type PageElement = PageTextLine | PageImage | PageDropCapElement | PageBigTextElement

type Page = {
  elements: PageElement[]
  pageNumber: number
}

// --- Floating image obstacle tracking ---

type FloatingImage = {
  rect: Rect         // absolute position on the page
  url: string
  gap: number        // padding around the image for text exclusion
}

// --- Pagination engine ---

type PaginationState = {
  pages: Page[]
  currentElements: PageElement[]
  pageNumber: number
  y: number
  contentTop: number
  contentLeft: number
  contentRight: number
  maxY: number
  config: PagedConfig
  contentWidth: number
  // Active floating images on the current page that text must wrap around
  floats: FloatingImage[]
}

function newPaginationState(config: PagedConfig, startY: number): PaginationState {
  const headerSpace = config.showHeader ? 32 : 0
  const pageNumSpace = config.showPageNumbers ? 28 : 0
  const contentTop = config.marginTop + headerSpace
  const maxY = config.pageHeight - config.marginBottom - pageNumSpace
  const contentWidth = config.pageWidth - config.marginLeft - config.marginRight

  return {
    pages: [],
    currentElements: [],
    pageNumber: 1,
    y: startY,
    contentTop,
    contentLeft: config.marginLeft,
    contentRight: config.marginLeft + contentWidth,
    maxY,
    config,
    contentWidth,
    floats: [],
  }
}

function flushPage(state: PaginationState): void {
  if (state.currentElements.length > 0) {
    state.pages.push({ elements: [...state.currentElements], pageNumber: state.pageNumber })
    state.currentElements = []
    state.pageNumber++
    state.y = state.contentTop
    state.floats = []  // floats don't carry across pages
  }
}

function startNewPage(state: PaginationState): void {
  flushPage(state)
}

/** Get the available text width for a line at the given y position, respecting floats. */
function getLineSlot(state: PaginationState, lineTop: number, lineHeight: number): { x: number; width: number } {
  const bandTop = lineTop
  const bandBottom = lineTop + lineHeight
  const base: Interval = { left: state.contentLeft, right: state.contentRight }

  // Collect all blocked intervals from active floats
  const blocked: Interval[] = []
  for (const float of state.floats) {
    const intervals = getRectIntervalsForBand(
      [float.rect],
      bandTop,
      bandBottom,
      float.gap,
      0, // no extra vertical padding — the gap rect already accounts for it
    )
    for (const interval of intervals) {
      blocked.push(interval)
    }
  }

  if (blocked.length === 0) {
    return { x: state.contentLeft, width: state.contentWidth }
  }

  const slots = carveTextLineSlots(base, blocked)
  if (slots.length === 0) {
    // Line is fully blocked — return zero width so caller knows to skip
    return { x: state.contentLeft, width: 0 }
  }

  // Pick the widest slot (prefer left for left-aligned text)
  let best = slots[0]!
  for (let i = 1; i < slots.length; i++) {
    const candidate = slots[i]!
    if (candidate.right - candidate.left > best.right - best.left) {
      best = candidate
    }
  }

  return { x: Math.round(best.left), width: Math.round(best.right - best.left) }
}

function paginateContent(contentBlocks: ContentBlock[], config: PagedConfig): Page[] {
  const state = newPaginationState(config, state_contentTop(config))

  // --- Page 1: render title ---
  if (config.title.length > 0) {
    const titleLines = config.title.split('\n')
    for (const titleLine of titleLines) {
      const prepared = prepareWithSegments(titleLine, config.titleFont)
      let cursor: LayoutCursor = { segmentIndex: 0, graphemeIndex: 0 }
      while (true) {
        const line = layoutNextLine(prepared, cursor, state.contentWidth)
        if (line === null) break
        state.currentElements.push({
          kind: 'text',
          x: config.marginLeft,
          y: state.y,
          text: line.text,
          font: config.titleFont,
          lineHeight: config.titleLineHeight,
          className: 'headline-line',
        })
        state.y += config.titleLineHeight
        cursor = line.end
        if (state.y + config.titleLineHeight > state.maxY) break
      }
    }
    state.y += config.lineHeight // gap after title
  }

  // --- Process content blocks ---
  for (const block of contentBlocks) {
    if (block.kind === 'text') {
      paginateTextBlock(state, block)
    } else if (block.kind === 'image') {
      placeFloatingImage(state, block)
    } else if (block.kind === 'bigtext') {
      placeFloatingBigText(state, block)
    }
  }

  // Flush the last page
  if (state.currentElements.length > 0) {
    state.pages.push({ elements: state.currentElements, pageNumber: state.pageNumber })
  }

  return state.pages
}

function state_contentTop(config: PagedConfig): number {
  const headerSpace = config.showHeader ? 32 : 0
  return config.marginTop + headerSpace
}

// --- Drop cap measurement ---

/** Shared canvas context for measuring drop cap character widths */
let _measureCtx: CanvasRenderingContext2D | null = null
function getMeasureCtx(): CanvasRenderingContext2D {
  if (!_measureCtx) {
    const canvas = document.createElement('canvas')
    _measureCtx = canvas.getContext('2d')!
  }
  return _measureCtx
}

/** Parse the numeric font size from a CSS font string like "17px ..." */
function parseFontSize(font: string): number {
  const m = font.match(/(\d+(?:\.\d+)?)px/)
  return m ? parseFloat(m[1]!) : 16
}

/** Build a CSS font string with a different size but same family/weight */
function buildDropCapFont(bodyFont: string, dropCapFont: string, sizePx: number): string {
  if (dropCapFont) {
    // If an explicit drop cap font is provided, just swap the size in
    return dropCapFont.replace(/(\d+(?:\.\d+)?)px/, `${sizePx}px`)
  }
  // Derive from body font — replace the size
  return bodyFont.replace(/(\d+(?:\.\d+)?)px/, `${sizePx}px`)
}

/**
 * Extract the first grapheme cluster from a string.
 * Uses Intl.Segmenter when available, otherwise falls back to the first codepoint.
 */
function firstGrapheme(text: string): string {
  if (typeof Intl !== 'undefined' && (Intl as any).Segmenter) {
    const seg = new (Intl as any).Segmenter(undefined, { granularity: 'grapheme' })
    for (const { segment } of seg.segment(text)) {
      return segment
    }
  }
  // Fallback: first Unicode codepoint (handles surrogate pairs)
  const cp = text.codePointAt(0)
  return cp !== undefined ? String.fromCodePoint(cp) : ''
}

/**
 * Measure a drop cap character and return its bounding box info.
 * The drop cap spans `dropCapLines` body-text lines in height;
 * font size is auto-calculated to fit that height.
 */
function measureDropCap(
  char: string,
  config: PagedConfig,
): { font: string; width: number; height: number; fontSize: number; ascent: number } {
  const ctx = getMeasureCtx()
  const bodySize = parseFontSize(config.font)
  const dropHeight = config.dropCapLines * config.lineHeight

  // Calculate the drop cap font size to fit the desired height.
  // Approach: use a reference measurement to get the cap-height ratio, then scale.
  let fontSize: number
  if (config.dropCapFontScale > 0) {
    fontSize = bodySize * config.dropCapFontScale
  } else {
    // Auto-fit: measure at a reference size, compute the ratio, and scale to fill dropHeight.
    const refSize = 100
    const refFont = buildDropCapFont(config.font, config.dropCapFont, refSize)
    ctx.font = refFont
    const refMetrics = ctx.measureText(char)
    // Use actual bounding box height if available, otherwise approximate with 0.7 × fontSize
    const refCapHeight = (refMetrics.actualBoundingBoxAscent ?? 0) + (refMetrics.actualBoundingBoxDescent ?? 0)
    const capRatio = refCapHeight > 0 ? refCapHeight / refSize : 0.7
    fontSize = dropHeight / capRatio
  }

  const font = buildDropCapFont(config.font, config.dropCapFont, fontSize)
  ctx.font = font
  const metrics = ctx.measureText(char)
  const width = metrics.width
  const ascent = metrics.actualBoundingBoxAscent ?? fontSize * 0.7

  return { font, width, height: dropHeight, fontSize, ascent }
}

function paginateTextBlock(state: PaginationState, block: TextBlock): void {
  const config = state.config

  // --- Drop cap detection ---
  // We strip the drop cap character from the text and render it separately as a float.
  let dropCapChar = ''
  let textToLayout = block.text

  if (config.dropCap && block.text.length > 0) {
    // Skip leading whitespace to find the real first character
    const trimmed = block.text.trimStart()
    if (trimmed.length > 0) {
      dropCapChar = firstGrapheme(trimmed)
      // Remove the drop cap character from the text
      const charIdx = block.text.indexOf(dropCapChar)
      textToLayout = block.text.slice(0, charIdx) + block.text.slice(charIdx + dropCapChar.length)
      // Also trim leading space that might remain after removing the char
      if (textToLayout.startsWith(' ')) textToLayout = textToLayout.trimStart()
    }
  }

  // Place the drop cap if we have one
  if (dropCapChar) {
    // Ensure we have room for the drop cap
    if (state.y + config.dropCapLines * config.lineHeight > state.maxY) {
      startNewPage(state)
    }

    const dc = measureDropCap(dropCapChar, config)
    const dcX = state.contentLeft

    // Classic drop cap positioning:
    // The drop cap's visible top should align with the first body line's cap-height top,
    // and its baseline should sit on the baseline of the Nth body line.
    //
    // We measure the body font's ascent to figure out where the first line's cap-top is,
    // then offset the drop cap's top so its own ascent aligns there.
    const bodyCtx = getMeasureCtx()
    bodyCtx.font = config.font
    const bodyMetrics = bodyCtx.measureText('H')
    const bodyAscent = bodyMetrics.actualBoundingBoxAscent ?? parseFontSize(config.font) * 0.7
    // The first body line's visual text top:
    //   lineTop + (lineHeight - fontMetricsHeight) / 2 is roughly where the ascent top is,
    //   but since we position spans with `top`, and the browser baseline is determined
    //   by the font metrics, we need to calculate the y offset for the drop cap
    //   so that its ascent top matches the body text's ascent top.
    //
    // Simplified approach: position the drop cap so its ascent top equals the body text's
    // ascent top within the first line box.
    const bodyLineTop = state.y
    // Body text ascent top within the line box (from top of the line):
    const bodyAscentTopInLine = (config.lineHeight - bodyAscent) / 2
    // Drop cap ascent top should match:
    const dcY = bodyLineTop + bodyAscentTopInLine - (dc.fontSize - dc.ascent) / 2

    // The float obstacle covers the full drop-cap line span
    const dcRect: Rect = {
      x: dcX,
      y: state.y,
      width: dc.width + config.dropCapGap,
      height: dc.height,
    }
    state.floats.push({
      rect: dcRect,
      url: '',   // reuse FloatingImage type; url is unused for drop caps
      gap: 0,    // gap is baked into the rect width
    })

    // Add the drop cap as a renderable element
    state.currentElements.push({
      kind: 'dropcap',
      x: dcX,
      y: dcY,
      char: dropCapChar,
      font: dc.font,
      color: config.dropCapColor || '',
    })
  }

  const prepared = prepareWithSegments(textToLayout, config.font)
  let cursor: LayoutCursor = { segmentIndex: 0, graphemeIndex: 0 }

  while (true) {
    // If we can't fit another line on this page, start a new page
    if (state.y + config.lineHeight > state.maxY) {
      startNewPage(state)
    }

    // Get available slot for this line (respecting floats)
    const slot = getLineSlot(state, state.y, config.lineHeight)

    if (slot.width <= 0) {
      // This line band is fully blocked by a float; skip to next line
      state.y += config.lineHeight
      continue
    }

    const line = layoutNextLine(prepared, cursor, slot.width)
    if (line === null) break

    state.currentElements.push({
      kind: 'text',
      x: slot.x,
      y: state.y,
      text: line.text,
      font: config.font,
      lineHeight: config.lineHeight,
      className: 'line',
    })

    state.y += config.lineHeight
    cursor = line.end
  }
}

function placeFloatingImage(state: PaginationState, block: ImageBlock): void {
  const config = state.config
  const gap = config.imageGap

  // Compute render size: image takes a fraction of the content width
  const renderWidth = Math.round(state.contentWidth * config.imageWidthFraction)
  const scale = renderWidth / block.naturalWidth
  const renderHeight = Math.round(block.naturalHeight * scale)

  const totalNeeded = renderHeight + gap * 2

  // If the image doesn't fit in the remaining space, start a new page
  if (state.y + totalNeeded > state.maxY) {
    startNewPage(state)
  }

  // Position the image
  const imageTop = state.y + gap
  let imageLeft: number
  if (config.imageFloat === 'left') {
    imageLeft = state.contentLeft
  } else {
    imageLeft = state.contentRight - renderWidth
  }

  const imageRect: Rect = {
    x: imageLeft,
    y: imageTop,
    width: renderWidth,
    height: renderHeight,
  }

  // Add the image element
  state.currentElements.push({
    kind: 'image',
    x: imageLeft,
    y: imageTop,
    width: renderWidth,
    height: renderHeight,
    url: block.url,
  })

  // Register as a float so subsequent text wraps around it
  state.floats.push({
    rect: imageRect,
    url: block.url,
    gap,
  })

  // Don't advance y here — text will flow beside the image starting from the current y
}

function placeFloatingBigText(state: PaginationState, block: BigTextBlock): void {
  const config = state.config

  // Resolve big text font and metrics
  const bodySize = parseFontSize(config.font)
  const bigSizePx = config.bigTextSizePx > 0 ? config.bigTextSizePx : Math.round(bodySize * 2)
  const bigLh = config.bigTextLineHeight > 0 ? config.bigTextLineHeight : Math.round(bigSizePx * 1.25)

  // Build the font string — default to italic version of body font
  let bigFont: string
  if (config.bigTextFont) {
    bigFont = config.bigTextFont
  } else {
    // Make it italic + larger
    const bodyFontStr = config.font
    bigFont = bodyFontStr.replace(/(\d+(?:\.\d+)?)px/, `${bigSizePx}px`)
    // Add italic if not already present
    if (!/italic/i.test(bigFont)) {
      bigFont = 'italic ' + bigFont
    }
  }

  // Available width for the big text
  const boxWidth = Math.round(state.contentWidth * config.bigTextWidthFraction)
  const textWidth = boxWidth // text fills the box
  const gap = config.bigTextGap
  const paddingY = config.bigTextPaddingY

  // Use Pretext to lay out the big text into multiple lines within the box width
  const prepared = prepareWithSegments(block.text, bigFont)
  let cursor: LayoutCursor = { segmentIndex: 0, graphemeIndex: 0 }
  const bigLines: { text: string }[] = []
  while (true) {
    const line = layoutNextLine(prepared, cursor, textWidth)
    if (line === null) break
    bigLines.push({ text: line.text })
    cursor = line.end
  }

  const textHeight = bigLines.length * bigLh
  const boxHeight = textHeight + paddingY * 2

  // If the box doesn't fit in the remaining space, start a new page
  if (state.y + boxHeight + gap * 2 > state.maxY) {
    startNewPage(state)
  }

  // Position the box
  const boxTop = state.y + gap
  let boxLeft: number
  if (config.bigTextFloat === 'left') {
    boxLeft = state.contentLeft
  } else {
    boxLeft = state.contentRight - boxWidth
  }

  // Build per-line positions (relative to the page, for absolute positioning)
  const renderedLines = bigLines.map((l, i) => ({
    text: l.text,
    x: boxLeft,
    y: boxTop + paddingY + i * bigLh,
  }))

  const bigColor = config.bigTextColor || ''

  // Add the big text element
  state.currentElements.push({
    kind: 'bigtext',
    x: boxLeft,
    y: boxTop,
    width: boxWidth,
    height: boxHeight,
    lines: renderedLines,
    font: bigFont,
    lineHeight: bigLh,
    color: bigColor,
    paddingY,
  })

  // Register as a float so subsequent body text wraps around it
  const bigRect: Rect = {
    x: boxLeft,
    y: boxTop,
    width: boxWidth,
    height: boxHeight,
  }
  state.floats.push({
    rect: bigRect,
    url: '',
    gap,
  })

  // Don't advance y — body text flows beside the big text
}

// --- DOM rendering ---

function renderPages(pages: Page[], config: PagedConfig): void {
  const container = document.getElementById('pages-container')!

  for (const page of pages) {
    const pageEl = document.createElement('div')
    pageEl.className = 'page'
    pageEl.dataset['pageNumber'] = String(page.pageNumber)
    pageEl.style.width = `${config.pageWidth}px`
    pageEl.style.height = `${config.pageHeight}px`

    // Header (page 2+)
    if (config.showHeader && page.pageNumber > 1) {
      const headerEl = document.createElement('div')
      headerEl.className = 'page-header'
      headerEl.style.height = `${config.marginTop + 12}px`

      const titleEl = document.createElement('span')
      titleEl.className = 'header-title'
      titleEl.textContent = config.headerText
      titleEl.style.left = `${config.marginLeft}px`
      titleEl.style.top = `${config.marginTop - 4}px`
      titleEl.style.maxWidth = `${config.pageWidth - config.marginLeft - config.marginRight}px`
      headerEl.appendChild(titleEl)
      pageEl.appendChild(headerEl)
    }

    // Page elements (text lines + images + drop caps)
    for (const element of page.elements) {
      if (element.kind === 'text') {
        const span = document.createElement('span')
        span.className = element.className
        span.textContent = element.text
        span.style.left = `${element.x}px`
        span.style.top = `${element.y}px`
        span.style.font = element.font
        span.style.lineHeight = `${element.lineHeight}px`
        pageEl.appendChild(span)
      } else if (element.kind === 'image') {
        const img = document.createElement('img')
        img.className = 'page-image'
        img.src = element.url
        img.crossOrigin = 'anonymous'
        img.style.position = 'absolute'
        img.style.left = `${element.x}px`
        img.style.top = `${element.y}px`
        img.style.width = `${element.width}px`
        img.style.height = `${element.height}px`
        img.style.objectFit = 'cover'
        img.style.borderRadius = '4px'
        pageEl.appendChild(img)
      } else if (element.kind === 'dropcap') {
        const span = document.createElement('span')
        span.className = 'drop-cap'
        span.textContent = element.char
        span.style.position = 'absolute'
        span.style.left = `${element.x}px`
        span.style.top = `${element.y}px`
        span.style.font = element.font
        span.style.lineHeight = '1'
        if (element.color) {
          span.style.color = element.color
        }
        pageEl.appendChild(span)
      } else if (element.kind === 'bigtext') {
        // Container box for the pull-quote-style big text
        const box = document.createElement('div')
        box.className = 'big-text'
        box.style.position = 'absolute'
        box.style.left = `${element.x}px`
        box.style.top = `${element.y}px`
        box.style.width = `${element.width}px`
        box.style.height = `${element.height}px`

        // Render each laid-out line
        for (const line of element.lines) {
          const span = document.createElement('span')
          span.className = 'big-text-line'
          span.textContent = line.text
          span.style.position = 'absolute'
          span.style.left = `${line.x - element.x}px`
          span.style.top = `${line.y - element.y}px`
          span.style.font = element.font
          span.style.lineHeight = `${element.lineHeight}px`
          if (element.color) {
            span.style.color = element.color
          }
          box.appendChild(span)
        }
        pageEl.appendChild(box)
      }
    }

    // Page number
    if (config.showPageNumbers) {
      const numEl = document.createElement('div')
      numEl.className = 'page-number'
      numEl.textContent = String(page.pageNumber)
      pageEl.appendChild(numEl)
    }

    container.appendChild(pageEl)
  }
}

// --- Main ---
await document.fonts.ready

const config = readConfig()
const contentBlocks = await resolveContentBlocks(config.text)
const pages = paginateContent(contentBlocks, config)
renderPages(pages, config)

window.__PAGED_RENDER_READY = true
window.__PAGED_PAGE_COUNT = pages.length
window.__PAGED_CONFIG = config
