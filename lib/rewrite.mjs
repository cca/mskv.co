import fs from 'node:fs'
import path from 'node:path'
import * as cheerio from 'cheerio'
import {
  SITE_ORIGIN,
  assetUrlToLocal,
  encodeLocalPath,
  isSitePageUrl,
  normalizeUrl,
  pageUrlToPaths,
  toRelativeWebPath,
} from './paths.mjs'

const ROOT_DIR = path.resolve(import.meta.dirname, '..')
const RAW_DIR = path.join(ROOT_DIR, 'data', 'raw')

const CDN_URL_REGEX =
  /https?:\/\/(?:images\.squarespace-cdn\.com|file\.squarespace-cdn\.com|static1\.squarespace\.com|assets\.squarespace\.com|definitions\.sqspcdn\.com)[^\s"'<>)]+/gi

const LOCAL_ASSET_REF_REGEX = /(?:\/|(?:\.\.\/)+)(?:cdn|content)\/[^\s"'<>)]+/g

const IGNORED_SITE_DIRS = new Set(['.git', 'node_modules', 'cdn', 'content', 'data', 'lib'])

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
}

function walkFiles(dir, predicate, ignoredDirs = null) {
  if (!fs.existsSync(dir)) return []

  const results = []

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirs?.has(entry.name)) continue

    const full = path.join(dir, entry.name)

    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate, ignoredDirs))
    } else if (predicate(full)) {
      results.push(full)
    }
  }

  return results
}

function localFileExists(localRel) {
  return Boolean(localRel && fs.existsSync(path.join(ROOT_DIR, localRel)))
}

function isArchivedCssFile(filePath) {
  const rel = path.relative(ROOT_DIR, filePath).split(path.sep).join(path.posix.sep)
  return rel.endsWith('.css') || /\/fonts\.googleapis\.com\/css(?:[.-]|$)/i.test(rel)
}

/**
 * Resolve a reference that already points to an archived local asset under cdn/ or content/
 * (either root-relative like "/cdn/..." or relative like "../cdn/..."), returning a path
 * relative to fromFileRel. Keeps in-place rewrites idempotent without double-encoding "%25".
 */
function resolveExistingLocalAsset(rawUrl, fromFileRel) {
  if (!rawUrl || typeof rawUrl !== 'string') return null

  const trimmed = rawUrl.trim()

  if (
    !trimmed ||
    /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(trimmed)
  ) {
    return null
  }

  const candidateRel = trimmed.startsWith('/')
    ? path.posix.normalize(trimmed).replace(/^\/+/, '')
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFileRel), trimmed))

  if (!candidateRel.startsWith('cdn/') && !candidateRel.startsWith('content/')) {
    return null
  }

  const decodedRel = candidateRel.replace(/%25/g, '%')
  const rawCandidateRel = path.posix.join('data', 'raw', candidateRel)
  const rawDecodedRel = path.posix.join('data', 'raw', decodedRel)

  let diskRel = null

  if (localFileExists(candidateRel) || localFileExists(rawCandidateRel)) {
    diskRel = candidateRel
  } else if (localFileExists(decodedRel) || localFileExists(rawDecodedRel)) {
    diskRel = decodedRel
  }

  if (!diskRel) return null

  return toRelativeWebPath(fromFileRel, `/${encodeLocalPath(diskRel)}`)
}

/**
 * Rewrite a single asset URL to a path relative to fromFileRel if archived on disk.
 */
function resolveLocalAssetPath(rawUrl, baseUrl, fromFileRel, missingAssets) {
  const existingLocal = resolveExistingLocalAsset(rawUrl, fromFileRel)

  if (existingLocal) return existingLocal

  const mapped = assetUrlToLocal(rawUrl, baseUrl)

  if (!mapped) return null

  // CSS files are written from data/raw/cdn/... to cdn/... during the CSS pass.
  const expectedRel = mapped.localRel
  const rawCssExists = mapped.rawRel && localFileExists(mapped.rawRel)

  if (localFileExists(expectedRel) || rawCssExists) {
    return toRelativeWebPath(fromFileRel, mapped.webPath)
  }

  missingAssets.add(mapped.originalUrl)
  return null
}

/**
 * Rewrite url(...) and @import "..." references in CSS text to paths relative to fromFileRel.
 */
function rewriteCssText(cssText, baseUrl, fromFileRel, missingAssets) {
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

      const localWebPath = resolveLocalAssetPath(rawRef, baseUrl, fromFileRel, missingAssets)

      if (!localWebPath) return full

      return `url("${localWebPath}")`
    },
  )

  updated = updated.replace(/@import\s+(['"])([^'"]+)\1/gi, (full, quote, rawRef) => {
    const localWebPath = resolveLocalAssetPath(rawRef, baseUrl, fromFileRel, missingAssets)

    if (!localWebPath) return full

    return `@import "${localWebPath}"`
  })

  return updated
}

/**
 * Rewrite all CSS files (from data/raw/cdn/ when available, or in-place under cdn/).
 */
function rewriteCssFiles(manifest, missingAssets, useRaw) {
  const cssFiles = useRaw
    ? walkFiles(path.join(RAW_DIR, 'cdn'), () => true)
    : walkFiles(path.join(ROOT_DIR, 'cdn'), isArchivedCssFile)

  let count = 0

  for (const sourceCssAbs of cssFiles) {
    const sourceRel = path.relative(ROOT_DIR, sourceCssAbs).split(path.sep).join(path.posix.sep)
    const outRel = useRaw ? sourceRel.replace(/^data\/raw\//, '') : sourceRel
    const outAbs = path.join(ROOT_DIR, outRel)

    // Reconstruct original CDN URL from manifest, or derive from path cdn/<host>/...
    const derivedUrl = `https://${outRel.replace(/^cdn\//, '')}`
    const sourceUrl = (useRaw && manifest.css?.[sourceRel]) || derivedUrl

    const cssText = fs.readFileSync(sourceCssAbs, 'utf8')
    const rewritten = rewriteCssText(cssText, sourceUrl, outRel, missingAssets)

    ensureDirForFile(outAbs)
    fs.writeFileSync(outAbs, rewritten, 'utf8')
    count += 1
  }

  return count
}

/**
 * Rewrite an HTML page into a static offline page using paths relative to the page file,
 * so the archive works from either site root (/) or any subpath (e.g. GitHub Pages /repo/).
 */
function rewriteHtmlPage(sourceHtmlAbs, manifest, missingAssets, externalEmbeds, useRaw) {
  const sourceRel = path.relative(ROOT_DIR, sourceHtmlAbs).split(path.sep).join(path.posix.sep)
  const outRel = useRaw ? sourceRel.replace(/^data\/raw\//, '') : sourceRel
  const outAbs = path.join(ROOT_DIR, outRel)
  const rawPageUrl =
    (useRaw && manifest.pages?.[sourceRel]) || `${SITE_ORIGIN}/${outRel.replace(/index\.html$/, '')}`

  // Trailing slash ensures relative URLs resolve against this page's directory (index.html).
  const pageBaseUrl = rawPageUrl.endsWith('/') ? rawPageUrl : `${rawPageUrl}/`

  const rawHtml = fs.readFileSync(sourceHtmlAbs, 'utf8')
  const $ = cheerio.load(rawHtml)

  // Strip all script tags and CDN resource hints so no remote code or CDN refs remain.
  $('script').remove()
  $('#archive-static-overrides').remove()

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
      const localWebPath = resolveLocalAssetPath(content, pageBaseUrl, outRel, new Set())

      if (localWebPath) {
        $(el).attr('content', localWebPath)
      } else {
        $(el).remove()
      }
    }
  })

  // Rewrite stylesheet and icon links to relative local cdn/... or content/... files.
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
    const localWebPath = resolveLocalAssetPath(href, pageBaseUrl, outRel, missingAssets)

    if (localWebPath) {
      $(el).attr('href', localWebPath)
    }
  })

  // Rewrite images: promote data-src/data-image to static local src and strip srcset.
  $('img').each((_, el) => {
    const $img = $(el)
    const candidateUrl = $img.attr('data-src') || $img.attr('data-image') || $img.attr('src')

    if (candidateUrl) {
      const localWebPath = resolveLocalAssetPath(candidateUrl, pageBaseUrl, outRel, missingAssets)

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

  // Rewrite <source>, <video>, and SVG <image> / <use> tags.
  $('source[src], video[src], video[poster]').each((_, el) => {
    const $el = $(el)

    for (const attr of ['src', 'poster']) {
      const val = $el.attr(attr)

      if (val) {
        const localWebPath = resolveLocalAssetPath(val, pageBaseUrl, outRel, missingAssets)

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
      const localWebPath = resolveLocalAssetPath(baseRef, pageBaseUrl, outRel, missingAssets)

      if (localWebPath) $el.attr(attr, `${localWebPath}${fragment}`)
    }
  })

  // Record any external iframes (e.g. embedded Vimeo/YouTube videos) for visibility.
  $('iframe[src]').each((_, el) => {
    const src = $(el).attr('src')

    if (src && /^https?:\/\//i.test(src)) {
      externalEmbeds.add(`${pageBaseUrl} -> ${src}`)
    }
  })

  // Rewrite inline <style> blocks (@font-face src: url(...), etc.) and inline style="...".
  $('style').each((_, el) => {
    $(el).text(rewriteCssText($(el).text(), pageBaseUrl, outRel, missingAssets))
  })

  $('[style]').each((_, el) => {
    const style = $(el).attr('style')

    if (style && style.includes('url(')) {
      $(el).attr('style', rewriteCssText(style, pageBaseUrl, outRel, missingAssets))
    }
  })

  // Rewrite internal <a href="..."> links to paths relative to this page.
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href')
    const parsed = normalizeUrl(href, pageBaseUrl)

    if (!parsed || !isSitePageUrl(parsed)) return

    const { route } = pageUrlToPaths(parsed.href)
    const relativeRoute = toRelativeWebPath(outRel, route)
    const suffix = `${parsed.search}${parsed.hash}`
    $(el).attr('href', `${relativeRoute}${suffix}`)
  })

  // Rewrite any remaining CDN URLs (or root-relative local asset refs in data-* JSON attributes).
  $('*').each((_, el) => {
    const attribs = el.attribs

    if (!attribs) return

    for (const [name, value] of Object.entries(attribs)) {
      if (!value) continue

      let replaced = value

      if (CDN_URL_REGEX.test(replaced)) {
        CDN_URL_REGEX.lastIndex = 0
        replaced = replaced.replace(CDN_URL_REGEX, (match) => {
          return resolveLocalAssetPath(match, pageBaseUrl, outRel, missingAssets) || match
        })
      }

      if (name.startsWith('data-') && LOCAL_ASSET_REF_REGEX.test(replaced)) {
        LOCAL_ASSET_REF_REGEX.lastIndex = 0
        replaced = replaced.replace(LOCAL_ASSET_REF_REGEX, (match) => {
          return resolveExistingLocalAsset(match, outRel) || match
        })
      }

      if (replaced !== value) {
        $(el).attr(name, replaced)
      }
    }
  })

  // Ensure elements aren't stuck hidden waiting for JS animation observers, and load local offline interactions.
  const interactiveScriptHref = toRelativeWebPath(outRel, '/cdn/archive-interactive.js')
  const headContents = $('head').contents()

  // Remove trailing whitespace text nodes left when re-rewriting in place.
  for (let i = headContents.length - 1; i >= 0; i -= 1) {
    const node = headContents[i]

    if (node.type === 'text' && /^\s*$/.test(node.data)) {
      $(node).remove()
    } else {
      break
    }
  }

  $('head').append(
    '<style id="archive-static-overrides">[data-animation-role]{opacity:1 !important;transform:none !important;}</style>\n' +
      `<script defer src="${interactiveScriptHref}"></script>`,
  )

  ensureDirForFile(outAbs)
  fs.writeFileSync(outAbs, $.html(), 'utf8')

  // Verify no unrewritten CDN URLs remain in the final HTML output.
  const finalHtml = fs.readFileSync(outAbs, 'utf8')
  const leftover = finalHtml.match(CDN_URL_REGEX) || []

  return { outRel, leftover }
}

function main() {
  const useRaw = fs.existsSync(RAW_DIR)

  const manifestPath = path.join(RAW_DIR, 'manifest.json')
  const manifest =
    useRaw && fs.existsSync(manifestPath)
      ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      : { pages: {}, css: {} }

  const missingAssets = new Set()
  const externalEmbeds = new Set()

  const cssCount = rewriteCssFiles(manifest, missingAssets, useRaw)

  const interactiveSrc = path.join(import.meta.dirname, 'archive-interactive.js')
  const interactiveDest = path.join(ROOT_DIR, 'cdn', 'archive-interactive.js')
  ensureDirForFile(interactiveDest)
  fs.copyFileSync(interactiveSrc, interactiveDest)

  const htmlFiles = useRaw
    ? walkFiles(
        RAW_DIR,
        (file) => file.endsWith('.html') && !file.startsWith(path.join(RAW_DIR, 'cdn')),
      )
    : walkFiles(ROOT_DIR, (file) => file.endsWith('.html'), IGNORED_SITE_DIRS)

  const pagesWithLeftoverCdn = []

  for (const htmlAbs of htmlFiles) {
    const { outRel, leftover } = rewriteHtmlPage(
      htmlAbs,
      manifest,
      missingAssets,
      externalEmbeds,
      useRaw,
    )

    if (leftover.length > 0) {
      pagesWithLeftoverCdn.push({ outRel, sample: [...new Set(leftover)].slice(0, 5) })
    }
  }

  console.log(`Rewrite complete (${useRaw ? 'from data/raw' : 'in-place'}):`)
  console.log(`  CSS files rewritten:    ${cssCount}`)
  console.log(`  HTML pages rewritten:   ${htmlFiles.length}`)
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
