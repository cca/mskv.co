import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright'
import * as cheerio from 'cheerio'
import {
  assetUrlToLocal,
  loadTargetPageUrls,
  normalizeUrl,
  pageUrlToPaths,
  shouldSkipHost,
} from './paths.mjs'

const ROOT_DIR = path.resolve(import.meta.dirname, '..')
const FORCE = process.argv.includes('--force')
const CONCURRENCY_DELAY_MS = 250

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
}

function isCssResource(url, contentType = '') {
  if (contentType.toLowerCase().includes('text/css')) return true

  try {
    return new URL(url).pathname.toLowerCase().endsWith('.css')
  } catch {
    return false
  }
}

function isDownloadableAsset(resourceType, contentType = '', url = '') {
  if (['stylesheet', 'font', 'image', 'media', 'manifest'].includes(resourceType)) {
    return true
  }

  const ct = contentType.toLowerCase()

  if (
    ct.includes('text/css') ||
    ct.startsWith('image/') ||
    ct.startsWith('font/') ||
    ct.includes('application/font') ||
    ct.includes('application/x-font') ||
    ct.includes('font-woff')
  ) {
    return true
  }

  return /\.(css|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico)(\?|$)/i.test(url)
}

/**
 * Extract url(...) and @import "..." references from CSS text.
 */
function extractCssUrls(cssText) {
  const urls = []
  const urlRegex = /url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi

  for (const match of cssText.matchAll(urlRegex)) {
    urls.push(match[2])
  }

  const importRegex = /@import\s+(['"])([^'"]+)\1/gi

  for (const match of cssText.matchAll(importRegex)) {
    urls.push(match[2])
  }

  return urls
}

/**
 * Extract asset URLs referenced in rendered HTML that Playwright may not have requested
 * (such as alternate media favicons, lazy data-src images, or @font-face subsets).
 */
function extractHtmlAssetUrls(html, pageUrl) {
  const $ = cheerio.load(html)
  const urls = new Set()

  $('link[href]').each((_, el) => {
    const rel = ($(el).attr('rel') || '').toLowerCase()

    if (
      rel.includes('stylesheet') ||
      rel.includes('icon') ||
      rel.includes('apple-touch-icon')
    ) {
      urls.add($(el).attr('href'))
    }
  })

  $('img').each((_, el) => {
    for (const attr of ['data-src', 'data-image', 'src']) {
      const val = $(el).attr(attr)

      if (val) urls.add(val)
    }
  })

  $('source[src], video[poster], video[src]').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('poster')

    if (src) urls.add(src)
  })

  $('style').each((_, el) => {
    for (const u of extractCssUrls($(el).text())) {
      urls.add(u)
    }
  })

  $('[style]').each((_, el) => {
    for (const u of extractCssUrls($(el).attr('style') || '')) {
      urls.add(u)
    }
  })

  return [...urls]
    .map((u) => normalizeUrl(u, pageUrl)?.href)
    .filter(Boolean)
}

async function main() {
  const targetUrls = loadTargetPageUrls(ROOT_DIR)
  console.log(`Loaded ${targetUrls.length} page URLs (including /)`)

  const manifestPath = path.join(ROOT_DIR, 'data', 'raw', 'manifest.json')
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { pages: {}, css: {}, failedAssets: [] }

  const stats = {
    pagesSaved: 0,
    pagesFailed: 0,
    reusedExisting: 0,
    assetsDownloaded: 0,
    assetsFailed: 0,
  }

  const seenAssets = new Set()
  const cssQueue = []
  const failedSet = new Set()

  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  })

  // Abort analytics and telemetry requests so pages settle fast and cleanly.
  await context.route('**/*', (route) => {
    const reqUrl = route.request().url()

    try {
      const hostname = new URL(reqUrl).hostname

      if (shouldSkipHost(hostname)) {
        return route.abort()
      }
    } catch {
      // Ignore malformed URLs
    }

    return route.continue()
  })

  /**
   * Persist an asset either from a live Playwright response buffer or via context.request.
   */
  async function ensureAssetSaved(rawUrl, baseUrl, response = null, contentType = '') {
    const mapped = assetUrlToLocal(rawUrl, baseUrl)

    if (!mapped) return

    const isCss = isCssResource(mapped.originalUrl, contentType)
    const destRel = isCss && mapped.rawRel ? mapped.rawRel : mapped.localRel
    const destAbs = path.join(ROOT_DIR, destRel)

    if (seenAssets.has(destRel)) return

    seenAssets.add(destRel)

    if (isCss) {
      manifest.css[destRel] = mapped.originalUrl
    }

    if (!FORCE && fs.existsSync(destAbs)) {
      stats.reusedExisting += 1

      if (isCss) {
        cssQueue.push({
          rawRel: destRel,
          sourceUrl: mapped.originalUrl,
          text: fs.readFileSync(destAbs, 'utf8'),
        })
      }

      return
    }

    let buffer = null

    // For ?format=... Squarespace images, prefer downloading the original full-res file.
    if (mapped.isContentImage && mapped.fetchUrl !== mapped.originalUrl) {
      try {
        const fullRes = await context.request.get(mapped.fetchUrl, { timeout: 20000 })

        if (fullRes.ok()) {
          buffer = await fullRes.body()
        }
      } catch {
        // Fall back to the browser's response body below
      }
    }

    if (!buffer && response) {
      try {
        buffer = await response.body()
      } catch {
        // Response body can be unavailable on aborted/redirected navigations
      }
    }

    if (!buffer) {
      try {
        const res = await context.request.get(mapped.fetchUrl, { timeout: 20000 })

        if (res.ok()) {
          buffer = await res.body()
          contentType = contentType || res.headers()['content-type'] || ''
        } else {
          throw new Error(`HTTP ${res.status()}`)
        }
      } catch (err) {
        stats.assetsFailed += 1
        failedSet.add(`${mapped.fetchUrl} (${err.message})`)
        return
      }
    }

    ensureDirForFile(destAbs)
    fs.writeFileSync(destAbs, buffer)
    stats.assetsDownloaded += 1

    if (isCssResource(mapped.originalUrl, contentType)) {
      manifest.css[destRel] = mapped.originalUrl
      cssQueue.push({
        rawRel: destRel,
        sourceUrl: mapped.originalUrl,
        text: buffer.toString('utf8'),
      })
    }
  }

  const page = await context.newPage()
  const pendingResponseSaves = []

  page.on('response', (response) => {
    const status = response.status()

    if (status < 200 || status >= 300) return

    const req = response.request()
    const url = response.url()
    const contentType = response.headers()['content-type'] || ''

    if (!isDownloadableAsset(req.resourceType(), contentType, url)) return

    const task = ensureAssetSaved(url, url, response, contentType).catch(() => {})
    pendingResponseSaves.push(task)
  })

  for (let i = 0; i < targetUrls.length; i += 1) {
    const pageUrl = targetUrls[i]
    const { rawRel } = pageUrlToPaths(pageUrl)
    const rawAbs = path.join(ROOT_DIR, rawRel)

    console.log(`[${i + 1}/${targetUrls.length}] Rendering ${pageUrl}`)

    try {
      try {
        await page.goto(pageUrl, { waitUntil: 'networkidle', timeout: 45000 })
      } catch {
        // Proceed even if networkidle times out after initial load
        await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {})
      }

      // Scroll through the page to trigger lazy-loaded images and reveal animations.
      const scrollPage = async () => {
        await page.evaluate(async () => {
          const step = Math.max(window.innerHeight * 0.75, 400)

          for (let y = 0; y <= document.body.scrollHeight; y += step) {
            window.scrollTo(0, y)
            await new Promise((r) => setTimeout(r, 120))
          }

          window.scrollTo(0, document.body.scrollHeight)
          await new Promise((r) => setTimeout(r, 300))
          window.scrollTo(0, 0)
        })
      }

      try {
        await scrollPage()
      } catch (err) {
        if (err.message.includes('Execution context was destroyed')) {
          await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {})
          await page.waitForTimeout(500)
          await scrollPage()
        } else {
          throw err
        }
      }

      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {})
      await page.waitForTimeout(300)

      const html = await page.content()

      ensureDirForFile(rawAbs)
      fs.writeFileSync(rawAbs, html, 'utf8')
      manifest.pages[rawRel] = pageUrl
      stats.pagesSaved += 1

      const extraUrls = extractHtmlAssetUrls(html, pageUrl)

      for (const assetUrl of extraUrls) {
        await ensureAssetSaved(assetUrl, pageUrl)
      }
    } catch (err) {
      stats.pagesFailed += 1
      failedSet.add(`PAGE ${pageUrl} (${err.message})`)
      console.error(`  Failed ${pageUrl}: ${err.message}`)
    }

    await page.waitForTimeout(CONCURRENCY_DELAY_MS)
  }

  await Promise.allSettled(pendingResponseSaves)

  // Drain any CSS files discovered during rendering or inside other CSS files (@import, fonts, etc.).
  while (cssQueue.length > 0) {
    const { sourceUrl, text } = cssQueue.shift()
    const nestedUrls = extractCssUrls(text)

    for (const nested of nestedUrls) {
      await ensureAssetSaved(nested, sourceUrl)
    }
  }

  await browser.close()

  manifest.failedAssets = [...failedSet].sort()
  ensureDirForFile(manifestPath)
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')

  console.log('\nDownload complete:')
  console.log(`  Pages saved:            ${stats.pagesSaved}`)
  console.log(`  Existing files reused:  ${stats.reusedExisting}`)
  console.log(`  New assets downloaded:  ${stats.assetsDownloaded}`)
  console.log(`  Failed assets:          ${stats.assetsFailed}`)

  if (manifest.failedAssets.length > 0) {
    console.log('  See data/raw/manifest.json for failedAssets details.')
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
