import fs from 'node:fs'
import path from 'node:path'
import * as cheerio from 'cheerio'
import {
  SITE_ORIGIN,
  assetUrlToLocal,
  isSitePageUrl,
  normalizeUrl,
  pageUrlToPaths,
} from './paths.mjs'

const ROOT_DIR = path.resolve(import.meta.dirname, '..')
const RAW_DIR = path.join(ROOT_DIR, 'data', 'raw')

const CDN_URL_REGEX =
  /https?:\/\/(?:images\.squarespace-cdn\.com|file\.squarespace-cdn\.com|static1\.squarespace\.com|assets\.squarespace\.com|definitions\.sqspcdn\.com)[^\s"'<>)]+/gi

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
}

function walkFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return []

  const results = []

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)

    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate))
    } else if (predicate(full)) {
      results.push(full)
    }
  }

  return results
}

function localFileExists(localRel) {
  return Boolean(localRel && fs.existsSync(path.join(ROOT_DIR, localRel)))
}

/**
 * Rewrite a single asset URL to its root-relative local path if archived on disk.
 */
function resolveLocalAssetPath(rawUrl, baseUrl, missingAssets) {
  const mapped = assetUrlToLocal(rawUrl, baseUrl)

  if (!mapped) return null

  // CSS files are written from raw/cdn/... to cdn/... during the CSS pass.
  const expectedRel = mapped.localRel
  const rawCssExists = mapped.rawRel && localFileExists(mapped.rawRel)

  if (localFileExists(expectedRel) || rawCssExists) {
    return mapped.webPath
  }

  missingAssets.add(mapped.originalUrl)
  return null
}

/**
 * Rewrite url(...) and @import "..." references in CSS text to local /cdn/... or /content/... paths.
 */
function rewriteCssText(cssText, baseUrl, missingAssets) {
  let updated = cssText.replace(
    /url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi,
    (full, quote, rawRef) => {
      if (
        !rawRef ||
        rawRef.startsWith('data:') ||
        rawRef.startsWith('blob:') ||
        rawRef.startsWith('#') ||
        rawRef.startsWith('%23')
      ) {
        return full
      }

      const localWebPath = resolveLocalAssetPath(rawRef, baseUrl, missingAssets)

      if (!localWebPath) return full

      return `url("${localWebPath}")`
    },
  )

  updated = updated.replace(/@import\s+(['"])([^'"]+)\1/gi, (full, quote, rawRef) => {
    const localWebPath = resolveLocalAssetPath(rawRef, baseUrl, missingAssets)

    if (!localWebPath) return full

    return `@import "${localWebPath}"`
  })

  return updated
}

/**
 * Rewrite all raw CSS files under raw/cdn/ into cdn/.
 */
function rewriteCssFiles(manifest, missingAssets) {
  const rawCdnDir = path.join(RAW_DIR, 'cdn')
  const cssFiles = walkFiles(rawCdnDir, () => true)
  let count = 0

  for (const rawCssAbs of cssFiles) {
    const rawRel = path.relative(ROOT_DIR, rawCssAbs).split(path.sep).join(path.posix.sep)
    const outRel = rawRel.replace(/^data\/raw\//, '')
    const outAbs = path.join(ROOT_DIR, outRel)

    // Reconstruct original CDN URL from manifest, or derive from path cdn/<host>/...
    const derivedUrl = `https://${outRel.replace(/^cdn\//, '')}`
    const sourceUrl = manifest.css?.[rawRel] || derivedUrl

    const cssText = fs.readFileSync(rawCssAbs, 'utf8')
    const rewritten = rewriteCssText(cssText, sourceUrl, missingAssets)

    ensureDirForFile(outAbs)
    fs.writeFileSync(outAbs, rewritten, 'utf8')
    count += 1
  }

  return count
}

/**
 * Rewrite a raw HTML snapshot into a static offline page with zero CDN scripts or images.
 */
function rewriteHtmlPage(rawHtmlAbs, manifest, missingAssets, externalEmbeds) {
  const rawRel = path.relative(ROOT_DIR, rawHtmlAbs).split(path.sep).join(path.posix.sep)
  const outRel = rawRel.replace(/^data\/raw\//, '')
  const outAbs = path.join(ROOT_DIR, outRel)
  const pageUrl = manifest.pages?.[rawRel] || `${SITE_ORIGIN}/${outRel.replace(/index\.html$/, '')}`

  const rawHtml = fs.readFileSync(rawHtmlAbs, 'utf8')
  const $ = cheerio.load(rawHtml)

  // Strip all script tags and CDN resource hints so no remote code or CDN refs remain.
  $('script').remove()

  $('link').each((_, el) => {
    const rel = ($(el).attr('rel') || '').toLowerCase()

    if (
      rel === 'preconnect' ||
      rel === 'dns-prefetch' ||
      rel === 'preload' ||
      rel === 'modulepreload' ||
      rel === 'prefetch'
    ) {
      $(el).remove()
    }
  })

  $('noscript').remove()
  $('link[rel="image_src"]').remove()
  $('[data-client-scripts]').removeAttr('data-client-scripts')
  $('[data-block-scripts]').removeAttr('data-block-scripts')

  // Remove social/SEO image meta tags that reference external CDN URLs not used in page rendering.
  $('meta[content]').each((_, el) => {
    const content = $(el).attr('content') || ''

    if (CDN_URL_REGEX.test(content)) {
      CDN_URL_REGEX.lastIndex = 0
      const localWebPath = resolveLocalAssetPath(content, pageUrl, new Set())

      if (localWebPath) {
        $(el).attr('content', localWebPath)
      } else {
        $(el).remove()
      }
    }
  })

  // Rewrite stylesheet and icon links to local /cdn/... or /content/... files.
  $('link[href]').each((_, el) => {
    const rel = ($(el).attr('rel') || '').toLowerCase()

    if (
      !rel.includes('stylesheet') &&
      !rel.includes('icon') &&
      !rel.includes('apple-touch-icon')
    ) {
      return
    }

    const href = $(el).attr('href')
    const localWebPath = resolveLocalAssetPath(href, pageUrl, missingAssets)

    if (localWebPath) {
      $(el).attr('href', localWebPath)
    }
  })

  // Rewrite images: promote data-src/data-image to static local src and strip srcset.
  $('img').each((_, el) => {
    const $img = $(el)
    const candidateUrl = $img.attr('data-src') || $img.attr('data-image') || $img.attr('src')

    if (candidateUrl) {
      const localWebPath = resolveLocalAssetPath(candidateUrl, pageUrl, missingAssets)

      if (localWebPath) {
        $img.attr('src', localWebPath)
      }
    }

    $img.removeAttr('srcset')
    $img.removeAttr('sizes')
    $img.removeAttr('data-src')
    $img.removeAttr('data-image')
    $img.removeAttr('data-loader')
    $img.removeAttr('data-load')
    $img.removeAttr('loading')
  })

  // Rewrite <source>, <video>, and SVG <image> tags.
  $('source[src], video[src], video[poster]').each((_, el) => {
    const $el = $(el)

    for (const attr of ['src', 'poster']) {
      const val = $el.attr(attr)

      if (val) {
        const localWebPath = resolveLocalAssetPath(val, pageUrl, missingAssets)

        if (localWebPath) $el.attr(attr, localWebPath)
      }
    }
  })

  $('source[srcset]').removeAttr('srcset')

  $('image[href], image[xlink\\:href], use[href], use[xlink\\:href]').each((_, el) => {
    const $el = $(el)

    for (const attr of ['href', 'xlink:href']) {
      const val = $el.attr(attr)

      if (!val || val.startsWith('#')) continue

      const hashIdx = val.indexOf('#')
      const baseRef = hashIdx >= 0 ? val.slice(0, hashIdx) : val
      const fragment = hashIdx >= 0 ? val.slice(hashIdx) : ''
      const localWebPath = resolveLocalAssetPath(baseRef, pageUrl, missingAssets)

      if (localWebPath) $el.attr(attr, `${localWebPath}${fragment}`)
    }
  })

  // Record any external iframes (e.g. embedded Vimeo/YouTube videos) for visibility.
  $('iframe[src]').each((_, el) => {
    const src = $(el).attr('src')

    if (src && /^https?:\/\//i.test(src)) {
      externalEmbeds.add(`${pageUrl} -> ${src}`)
    }
  })

  // Rewrite inline <style> blocks (@font-face src: url(...), etc.) and inline style="...".
  $('style').each((_, el) => {
    $(el).text(rewriteCssText($(el).text(), pageUrl, missingAssets))
  })

  $('[style]').each((_, el) => {
    const style = $(el).attr('style')

    if (style && style.includes('url(')) {
      $(el).attr('style', rewriteCssText(style, pageUrl, missingAssets))
    }
  })

  // Rewrite absolute internal <a href="https://www.mskv.co/..."> links to root-relative paths.
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href')
    const parsed = normalizeUrl(href, pageUrl)

    if (!parsed || !isSitePageUrl(parsed)) return

    const { route } = pageUrlToPaths(parsed.href)
    const suffix = `${parsed.search}${parsed.hash}`
    $(el).attr('href', `${route}${suffix}`)
  })

  // Rewrite any remaining CDN URLs inside meta tags or data-* JSON attributes.
  $('*').each((_, el) => {
    const attribs = el.attribs

    if (!attribs) return

    for (const [name, value] of Object.entries(attribs)) {
      if (!value || !CDN_URL_REGEX.test(value)) continue

      CDN_URL_REGEX.lastIndex = 0
      const replaced = value.replace(CDN_URL_REGEX, (match) => {
        return resolveLocalAssetPath(match, pageUrl, missingAssets) || match
      })

      $(el).attr(name, replaced)
    }
  })

  // Ensure elements aren't stuck hidden waiting for JS animation observers, and load local offline interactions.
  $('head').append(
    '<style id="archive-static-overrides">[data-animation-role]{opacity:1 !important;transform:none !important;}</style>\n' +
      '<script defer src="/cdn/archive-interactive.js"></script>',
  )

  ensureDirForFile(outAbs)
  fs.writeFileSync(outAbs, $.html(), 'utf8')

  // Verify no unrewritten CDN URLs remain in the final HTML output.
  const finalHtml = fs.readFileSync(outAbs, 'utf8')
  const leftover = finalHtml.match(CDN_URL_REGEX) || []

  return { outRel, leftover }
}

function main() {
  if (!fs.existsSync(RAW_DIR)) {
    throw new Error('data/raw/ directory not found. Run pnpm download first.')
  }

  const manifestPath = path.join(RAW_DIR, 'manifest.json')
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { pages: {}, css: {} }

  const missingAssets = new Set()
  const externalEmbeds = new Set()

  const cssCount = rewriteCssFiles(manifest, missingAssets)

  const interactiveSrc = path.join(import.meta.dirname, 'archive-interactive.js')
  const interactiveDest = path.join(ROOT_DIR, 'cdn', 'archive-interactive.js')
  ensureDirForFile(interactiveDest)
  fs.copyFileSync(interactiveSrc, interactiveDest)
  const rawHtmlFiles = walkFiles(
    RAW_DIR,
    (file) => file.endsWith('.html') && !file.startsWith(path.join(RAW_DIR, 'cdn')),
  )

  const pagesWithLeftoverCdn = []

  for (const rawHtmlAbs of rawHtmlFiles) {
    const { outRel, leftover } = rewriteHtmlPage(
      rawHtmlAbs,
      manifest,
      missingAssets,
      externalEmbeds,
    )

    if (leftover.length > 0) {
      pagesWithLeftoverCdn.push({ outRel, sample: [...new Set(leftover)].slice(0, 5) })
    }
  }

  console.log('Rewrite complete:')
  console.log(`  CSS files rewritten:    ${cssCount}`)
  console.log(`  HTML pages rewritten:   ${rawHtmlFiles.length}`)
  console.log(`  Missing local assets:   ${missingAssets.size}`)
  console.log(`  Pages with leftover CDN:${pagesWithLeftoverCdn.length}`)

  if (missingAssets.size > 0) {
    console.log('\nMissing local assets (first 20):')

    for (const url of [...missingAssets].slice(0, 20)) {
      console.log(`  - ${url}`)
    }
  }

  if (pagesWithLeftoverCdn.length > 0) {
    console.log('\nPages with leftover CDN URLs:')

    for (const item of pagesWithLeftoverCdn.slice(0, 10)) {
      console.log(`  - ${item.outRel}: ${item.sample.join(', ')}`)
    }
  }

  if (externalEmbeds.size > 0) {
    console.log('\nExternal iframe embeds detected:')

    for (const embed of externalEmbeds) {
      console.log(`  - ${embed}`)
    }
  }
}

main()
