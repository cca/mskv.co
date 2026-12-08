import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const SITE_ORIGIN = 'https://www.mskv.co'

const SITE_HOSTS = new Set(['www.mskv.co', 'mskv.co'])

const SKIP_HOSTS = new Set([
  'www.googletagmanager.com',
  'www.google-analytics.com',
  'analytics.google.com',
  'connect.facebook.net',
  'rikyu.squarespace.com',
])

const IGNORED_QUERY_KEYS = new Set(['format', 'nocache', 'cache', 'v'])

/**
 * Normalize a raw URL (handles protocol-relative //host/... and relative paths).
 */
export function normalizeUrl(rawUrl, baseUrl = SITE_ORIGIN) {
  if (!rawUrl || typeof rawUrl !== 'string') return null

  const trimmed = rawUrl.trim()

  if (
    !trimmed ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('tel:')
  ) {
    return null
  }

  try {
    const resolved = trimmed.startsWith('//')
      ? new URL(`https:${trimmed}`)
      : new URL(trimmed, baseUrl)

    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return null
    }

    return resolved
  } catch {
    return null
  }
}

/**
 * Returns true for analytics, telemetry, and third-party tracking hosts we never archive.
 */
export function shouldSkipHost(hostname) {
  return SKIP_HOSTS.has(hostname.toLowerCase())
}

/**
 * Returns true if the URL points to a page on www.mskv.co / mskv.co.
 */
export function isSitePageUrl(urlObj) {
  return SITE_HOSTS.has(urlObj.hostname.toLowerCase())
}

/**
 * Load page URLs from urls.txt (or fallback to sitemap.xml), always including the homepage /.
 */
export function loadTargetPageUrls(rootDir) {
  const urlsTxtPath = path.join(rootDir, 'data', 'urls.txt')
  const sitemapPath = path.join(rootDir, 'data', 'sitemap.xml')
  const rawUrls = [`${SITE_ORIGIN}/`]

  if (fs.existsSync(urlsTxtPath)) {
    const lines = fs
      .readFileSync(urlsTxtPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)

    rawUrls.push(...lines)
  } else if (fs.existsSync(sitemapPath)) {
    const xml = fs.readFileSync(sitemapPath, 'utf8')
    const matches = xml.matchAll(/<loc>(https?:\/\/[^<]+)<\/loc>/g)

    for (const match of matches) {
      rawUrls.push(match[1].trim())
    }
  } else {
    throw new Error('Neither urls.txt nor sitemap.xml was found in workspace root')
  }

  const seen = new Set()
  const result = []

  for (const raw of rawUrls) {
    const parsed = normalizeUrl(raw)

    if (!parsed || !isSitePageUrl(parsed)) continue

    const cleanPath = parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/+$/, '')
    const canonical = `${SITE_ORIGIN}${cleanPath}`

    if (seen.has(canonical)) continue

    seen.add(canonical)
    result.push(canonical)
  }

  return result
}

/**
 * Map a site page URL to its raw snapshot path, final output path, and local route.
 */
export function pageUrlToPaths(pageUrl) {
  const parsed = normalizeUrl(pageUrl)
  const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, '')

  if (!cleanPath) {
    return {
      rawRel: 'data/raw/index.html',
      outRel: 'index.html',
      route: '/',
    }
  }

  return {
    rawRel: path.posix.join('data', 'raw', cleanPath, 'index.html'),
    outRel: path.posix.join(cleanPath, 'index.html'),
    route: `/${cleanPath}/`,
  }
}

/**
 * Compute a short deterministic suffix when meaningful query parameters exist.
 */
function buildQuerySuffix(urlObj) {
  const meaningful = []

  for (const [key, value] of urlObj.searchParams.entries()) {
    if (!IGNORED_QUERY_KEYS.has(key)) {
      meaningful.push(`${key}=${value}`)
    }
  }

  if (meaningful.length === 0) return ''

  const hash = crypto
    .createHash('sha1')
    .update(meaningful.sort().join('&'))
    .digest('hex')
    .slice(0, 8)

  return `-${hash}`
}

/**
 * Encode literal % characters in a local relative filesystem path so web servers decode them back.
 */
export function encodeLocalPath(localRel) {
  return localRel.replace(/%/g, '%25')
}

/**
 * Convert a root-relative web path (e.g. "/cdn/..." or "/work/") into a relative path
 * from the directory containing fromFileRel (e.g. "work/22degrees-3gerz/index.html").
 * Preserves trailing slashes for directory routes and uses "./" for same-directory routes.
 */
export function toRelativeWebPath(fromFileRel, rootRelativeWebPath) {
  const fromDir = path.posix.dirname(fromFileRel)
  const isDirRoute = rootRelativeWebPath.endsWith('/')
  const targetRel = rootRelativeWebPath.replace(/^\/+/, '').replace(/\/+$/, '')

  if (!targetRel) {
    const relToRoot = path.posix.relative(fromDir, '.')
    return relToRoot ? `${relToRoot}/` : './'
  }

  const rel = path.posix.relative(fromDir, targetRel)

  if (isDirRoute) {
    return rel ? `${rel}/` : './'
  }

  return rel || './'
}

/**
 * Map an external/CDN asset URL to its local filesystem path and root-relative web URL.
 * Reuses content/... for images.squarespace-cdn.com/content/... so existing download.fish files match.
 */
export function assetUrlToLocal(rawUrl, baseUrl = SITE_ORIGIN) {
  const urlObj = normalizeUrl(rawUrl, baseUrl)

  if (!urlObj) return null

  const host = urlObj.hostname.toLowerCase()

  if (shouldSkipHost(host)) return null

  // Squarespace content images already live under content/v1/... via download.fish.
  // Strip ?format=... and trailing ? so we reuse and serve the full-resolution image.
  if (host === 'images.squarespace-cdn.com' && urlObj.pathname.startsWith('/content/')) {
    const cleanRel = urlObj.pathname.replace(/^\/+/, '')
    const fetchUrl = `${urlObj.origin}${urlObj.pathname}`

    return {
      localRel: cleanRel,
      rawRel: null,
      webPath: `/${encodeLocalPath(cleanRel)}`,
      fetchUrl,
      originalUrl: urlObj.href,
      isContentImage: true,
    }
  }

  let pathname = urlObj.pathname || '/'

  if (pathname.endsWith('/')) {
    pathname = `${pathname}index`
  }

  const suffix = buildQuerySuffix(urlObj)
  let relPath = pathname.replace(/^\/+/, '')

  if (suffix) {
    const ext = path.posix.extname(relPath)
    const stem = ext ? relPath.slice(0, -ext.length) : relPath
    relPath = `${stem}${suffix}${ext}`
  }

  const localRel = path.posix.join('cdn', host, relPath)
  const rawRel = path.posix.join('data', 'raw', localRel)

  return {
    localRel,
    rawRel,
    webPath: `/${encodeLocalPath(localRel)}`,
    fetchUrl: urlObj.href,
    originalUrl: urlObj.href,
    isContentImage: false,
  }
}
