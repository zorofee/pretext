/**
 * Take per-page screenshots of Pretext paged text rendering.
 *
 * This script:
 * 1. Starts (or reuses) the Bun dev server
 * 2. Opens the paged-render page in headless Chromium via Playwright
 * 3. Waits for Pretext to finish paginating
 * 4. Screenshots each .page element individually
 *
 * Usage:
 *   bun run scripts/screenshot-pages.ts
 *   bun run scripts/screenshot-pages.ts --output=./my-pages
 *   bun run scripts/screenshot-pages.ts --scale=2
 *   bun run scripts/screenshot-pages.ts --format=jpeg --quality=90
 *   bun run scripts/screenshot-pages.ts --config='{"pageWidth":800,"pageHeight":1100}'
 */

import { chromium } from 'playwright'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'

function parseArgs(): {
  outputDir: string
  scale: number
  port: number
  format: 'png' | 'jpeg'
  quality: number | undefined
  configJson: string
  wait: number
} {
  const args = process.argv.slice(2)
  let outputDir = './page-screenshots'
  let scale = 2
  let port = 3210
  let format: 'png' | 'jpeg' = 'png'
  let quality: number | undefined = undefined
  let configJson = ''
  let wait = 1500

  for (const arg of args) {
    if (arg.startsWith('--output=')) {
      outputDir = arg.slice('--output='.length)
    } else if (arg.startsWith('--scale=')) {
      scale = Number.parseFloat(arg.slice('--scale='.length))
    } else if (arg.startsWith('--port=')) {
      port = Number.parseInt(arg.slice('--port='.length), 10)
    } else if (arg.startsWith('--format=')) {
      const f = arg.slice('--format='.length)
      if (f === 'jpeg' || f === 'jpg') format = 'jpeg'
    } else if (arg.startsWith('--quality=')) {
      quality = Number.parseInt(arg.slice('--quality='.length), 10)
    } else if (arg.startsWith('--config=')) {
      configJson = arg.slice('--config='.length)
    } else if (arg.startsWith('--wait=')) {
      wait = Number.parseInt(arg.slice('--wait='.length), 10)
    }
  }

  return { outputDir, scale, port, format, quality, configJson, wait }
}

async function isPortOpen(port: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

async function waitForPort(port: number, timeoutMs = 20_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await isPortOpen(port)) return
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for port ${port}`)
}

async function ensureServer(port: number): Promise<ChildProcess | null> {
  if (await isPortOpen(port)) {
    console.log(`Reusing existing server on port ${port}`)
    return null
  }

  const cwd = resolve(import.meta.dir, '..')
  const bunPath = process.execPath  // absolute path to the bun binary running this script
  console.log(`Starting dev server on port ${port}...`)
  const server = spawn(
    bunPath,
    [
      `--port=${port}`,
      '--no-hmr',
      'pages/paged-render.html',
      'pages/accuracy.html',
      'pages/benchmark.html',
      'pages/corpus.html',
      'pages/demos/index.html',
      'pages/demos/accordion.html',
      'pages/demos/bubbles.html',
      'pages/demos/dynamic-layout.html',
      'pages/demos/editorial-engine.html',
      'pages/demos/justification-comparison.html',
      'pages/demos/rich-note.html',
      'pages/demos/variable-typographic-ascii.html',
      'pages/demos/masonry/index.html',
    ],
    { cwd, stdio: 'ignore', env: { ...process.env, EMSDK_QUIET: '1' } },
  )

  await waitForPort(port)
  console.log('Server ready.')
  return server
}

async function main(): Promise<void> {
  const { outputDir, scale, port, format, quality, configJson, wait } = parseArgs()
  const resolvedOutputDir = resolve(process.cwd(), outputDir)
  mkdirSync(resolvedOutputDir, { recursive: true })

  const serverProcess = await ensureServer(port)

  try {
    // Build the URL with config in hash
    let url = `http://127.0.0.1:${port}/paged-render`
    if (configJson.length > 0) {
      url += `#config=${encodeURIComponent(configJson)}`
    }

    console.log(`Opening paged render page...`)
    const browser = await chromium.launch()
    const context = await browser.newContext({
      // Use a large viewport so all pages are visible
      viewport: { width: 1200, height: 10000 },
      deviceScaleFactor: scale,
    })

    const page = await context.newPage()
    await page.goto(url, { waitUntil: 'networkidle' })

    // Wait for Pretext to finish pagination
    await page.waitForFunction(() => window.__PAGED_RENDER_READY === true, null, { timeout: 30_000 })
    // Extra settle time for font rendering
    await page.waitForTimeout(wait)

    const pageCount = await page.evaluate(() => window.__PAGED_PAGE_COUNT)
    console.log(`Paginated into ${pageCount} page(s).`)

    // Screenshot each .page element
    const pageElements = await page.locator('.page').all()
    const ext = format === 'jpeg' ? 'jpg' : 'png'

    for (let i = 0; i < pageElements.length; i++) {
      const element = pageElements[i]!
      const filename = `page-${String(i + 1).padStart(3, '0')}.${ext}`
      const outputPath = resolve(resolvedOutputDir, filename)

      const screenshotOptions: {
        path: string
        type: 'png' | 'jpeg'
        quality?: number
      } = {
        path: outputPath,
        type: format,
      }
      if (format === 'jpeg' && quality !== undefined) {
        screenshotOptions.quality = quality
      }

      await element.screenshot(screenshotOptions)
      console.log(`  [${i + 1}/${pageCount}] ${filename}`)
    }

    await browser.close()
    console.log(`\nDone! ${pageCount} page screenshot(s) saved to ${resolvedOutputDir}`)
  } finally {
    if (serverProcess !== null) {
      serverProcess.kill('SIGTERM')
    }
  }
}

await main()
