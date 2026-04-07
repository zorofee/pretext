/**
 * Take screenshots of Pretext demo pages using Playwright.
 *
 * Usage:
 *   bun run scripts/screenshot.ts                          # screenshot all demos
 *   bun run scripts/screenshot.ts --page=/demos/dynamic-layout  # one page
 *   bun run scripts/screenshot.ts --width=1440 --height=900     # custom viewport
 *   bun run scripts/screenshot.ts --output=./my-screenshots     # custom output dir
 *   bun run scripts/screenshot.ts --full-page                   # full page capture
 */

import { chromium } from 'playwright'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'

const DEMO_PAGES = [
  '/demos/index',
  '/demos/accordion',
  '/demos/bubbles',
  '/demos/dynamic-layout',
  '/demos/justification-comparison',
  '/demos/masonry',
  '/demos/rich-note',
  '/demos/editorial-engine',
  '/demos/variable-typographic-ascii',
]

function parseArgs(): {
  pages: string[]
  width: number
  height: number
  outputDir: string
  fullPage: boolean
  port: number
  wait: number
} {
  const args = process.argv.slice(2)
  let pages: string[] = []
  let width = 1440
  let height = 900
  let outputDir = './screenshots'
  let fullPage = false
  let port = 3210
  let wait = 2000

  for (const arg of args) {
    if (arg.startsWith('--page=')) {
      pages.push(arg.slice('--page='.length))
    } else if (arg.startsWith('--width=')) {
      width = Number.parseInt(arg.slice('--width='.length), 10)
    } else if (arg.startsWith('--height=')) {
      height = Number.parseInt(arg.slice('--height='.length), 10)
    } else if (arg.startsWith('--output=')) {
      outputDir = arg.slice('--output='.length)
    } else if (arg === '--full-page') {
      fullPage = true
    } else if (arg.startsWith('--port=')) {
      port = Number.parseInt(arg.slice('--port='.length), 10)
    } else if (arg.startsWith('--wait=')) {
      wait = Number.parseInt(arg.slice('--wait='.length), 10)
    }
  }

  if (pages.length === 0) pages = DEMO_PAGES

  return { pages, width, height, outputDir, fullPage, port, wait }
}

async function waitForPort(port: number, timeoutMs = 20_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const open = await new Promise<boolean>(resolve => {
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
    if (open) return
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for port ${port}`)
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

async function ensureServer(port: number): Promise<ChildProcess | null> {
  if (await isPortOpen(port)) {
    console.log(`Using existing server on port ${port}`)
    return null
  }

  const bunPath = process.execPath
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
    { cwd: resolve(import.meta.dir, '..'), stdio: 'ignore', env: { ...process.env, EMSDK_QUIET: '1' } },
  )

  await waitForPort(port)
  console.log('Server ready.')
  return server
}

function pagePathToFilename(pagePath: string): string {
  return pagePath
    .replace(/^\//, '')
    .replace(/\//g, '-')
    + '.png'
}

async function main(): Promise<void> {
  const { pages, width, height, outputDir, fullPage, port, wait } = parseArgs()
  const resolvedOutputDir = resolve(process.cwd(), outputDir)
  mkdirSync(resolvedOutputDir, { recursive: true })

  const serverProcess = await ensureServer(port)

  try {
    const browser = await chromium.launch()
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
    })

    for (const pagePath of pages) {
      const url = `http://127.0.0.1:${port}${pagePath}`
      const filename = pagePathToFilename(pagePath)
      const outputPath = resolve(resolvedOutputDir, filename)

      console.log(`Capturing ${pagePath} ...`)
      const page = await context.newPage()

      await page.goto(url, { waitUntil: 'networkidle' })
      // Extra wait for canvas rendering / font loading / animations to settle
      await page.waitForTimeout(wait)

      await page.screenshot({
        path: outputPath,
        fullPage,
      })

      console.log(`  -> ${outputPath}`)
      await page.close()
    }

    await browser.close()
    console.log(`\nDone! ${pages.length} screenshot(s) saved to ${resolvedOutputDir}`)
  } finally {
    if (serverProcess !== null) {
      serverProcess.kill('SIGTERM')
    }
  }
}

await main()
