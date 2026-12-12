#!/usr/bin/env node
/**
 * Zero-dependency, read-only npm-compatible registry server for `dsh-plugin-antigravity`.
 *
 * Serves the local plugin packument & `.tgz` tarball directly (no npmjs.org account needed),
 * while transparently proxying runtime dependencies (`@agentclientprotocol/sdk`, `zod`, and any
 * other packages requested during `pnpm add` / `dsh plugin add`) from an upstream npm registry
 * (default: https://registry.npmmirror.com, fallback: https://registry.npmjs.org) with
 * same-origin tarball rewriting.
 *
 * Usage:
 *   node scripts/npm-registry-server.mjs [--host 0.0.0.0] [--port 4873]
 *     [--tarball ./dsh-plugin-antigravity-0.2.1.tgz]
 *     [--public-url https://your-domain.example/npm]
 *     [--base-path /npm]
 *     [--upstream https://registry.npmmirror.com]
 *     [--fallback-upstream https://registry.npmjs.org]
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { networkInterfaces } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const DEFAULT_UPSTREAM = 'https://registry.npmmirror.com'
const DEFAULT_FALLBACK_UPSTREAM = 'https://registry.npmjs.org'
const MAX_TARBALL_CACHE_BYTES = 64 * 1024 * 1024
const UPSTREAM_TIMEOUT_MS = 20_000

const UPSTREAM_TARBALL_ORIGINS = [
  'https://registry.npmmirror.com',
  'https://registry.npmjs.org',
]

/**
 * Count regular files, total unpacked bytes, and optionally extract embedded package.json/README.md
 * from a gzipped tar archive.
 * @param {Buffer} tgzBuffer
 */
export function inspectTarballStats(tgzBuffer) {
  const tar = gunzipSync(tgzBuffer)
  let offset = 0
  let fileCount = 0
  let unpackedSize = 0
  let embeddedManifestText = ''
  let embeddedReadmeText = ''
  let pendingLongName = null

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const fullName = pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName)
    pendingLongName = null

    const sizeField = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim()
    const size = sizeField ? Number.parseInt(sizeField, 8) : 0
    const safeSize = Number.isFinite(size) && size > 0 ? size : 0
    const typeFlag = header[156]
    const dataStart = offset + 512

    if (typeFlag === 0x4c /* 'L' */) {
      pendingLongName = tar.subarray(dataStart, dataStart + safeSize).toString('utf8').replace(/\0.*$/, '')
    } else if ((typeFlag === 0x30 || typeFlag === 0x00) && Number.isFinite(size) && size >= 0) {
      fileCount += 1
      unpackedSize += safeSize
      if (fullName === 'package/package.json') {
        embeddedManifestText = tar.subarray(dataStart, dataStart + safeSize).toString('utf8')
      } else if (fullName === 'package/README.md') {
        embeddedReadmeText = tar.subarray(dataStart, dataStart + safeSize).toString('utf8')
      }
    }
    const dataBlocks = Math.ceil(safeSize / 512)
    offset = dataStart + dataBlocks * 512
  }
  return { fileCount, unpackedSize, embeddedManifestText, embeddedReadmeText }
}

/**
 * Load a standalone `.tgz` plugin tarball directly by reading its embedded `package/package.json`.
 * @param {string} tarballPath
 * @param {{ fallbackManifest?: Record<string, unknown>, fallbackReadme?: string }} [fallback]
 */
export function loadTarballPackage(tarballPath, fallback = {}) {
  const resolvedPath = resolve(tarballPath)
  if (!existsSync(resolvedPath)) {
    throw new Error(`Plugin tarball not found at ${resolvedPath}.`)
  }
  const tarballBytes = readFileSync(resolvedPath)
  const shasum = createHash('sha1').update(tarballBytes).digest('hex')
  const integrity = `sha512-${createHash('sha512').update(tarballBytes).digest('base64')}`
  const { fileCount, unpackedSize, embeddedManifestText, embeddedReadmeText } = inspectTarballStats(tarballBytes)
  const manifest = embeddedManifestText
    ? JSON.parse(embeddedManifestText)
    : fallback.fallbackManifest
  if (!manifest || typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
    throw new Error(`Tarball ${resolvedPath} does not contain a valid package/package.json`)
  }
  const name = String(manifest.name)
  const version = String(manifest.version)
  const safeTarballName = `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`
  const readme = embeddedReadmeText || fallback.fallbackReadme || ''
  const publishedAt = statSync(resolvedPath).mtime.toISOString()

  return {
    name,
    version,
    manifest,
    tarballPath: resolvedPath,
    tarballFilename: safeTarballName,
    tarballBytes,
    shasum,
    integrity,
    fileCount,
    unpackedSize,
    readme,
    publishedAt,
  }
}

/**
 * Load the local plugin manifest, tarball bytes, hashes, and readme.
 * @param {{ packageDir: string, tarballPath?: string }} options
 */
export function loadLocalPluginPackage(options) {
  const packageDir = resolve(options.packageDir)
  const manifestPath = resolve(packageDir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const name = String(manifest.name)
  const version = String(manifest.version)
  const safeTarballName = `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`
  const tarballPath = options.tarballPath
    ? resolve(options.tarballPath)
    : resolve(packageDir, safeTarballName)

  if (!existsSync(tarballPath)) {
    throw new Error(
      `Plugin tarball not found at ${tarballPath}. Run "pnpm run build && npm pack" in ${packageDir} first.`,
    )
  }

  const readmePath = resolve(packageDir, 'README.md')
  const fallbackReadme = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : ''
  return loadTarballPackage(tarballPath, { fallbackManifest: manifest, fallbackReadme })
}

function normalizeBasePath(basePath) {
  if (!basePath || basePath === '/') return ''
  const trimmed = basePath.replace(/\/+$/, '')
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

/**
 * Derive the public base URL (without trailing slash) for a given incoming request.
 */
export function resolvePublicBaseUrl(req, config) {
  if (config.publicUrl) {
    return config.publicUrl.replace(/\/+$/, '')
  }

  let proto = config.tlsEnabled ? 'https' : 'http'
  const forwardedProto = req.headers['x-forwarded-proto']
  if (typeof forwardedProto === 'string' && forwardedProto.trim()) {
    proto = forwardedProto.split(',')[0].trim().toLowerCase()
  } else if (typeof req.headers['cf-visitor'] === 'string') {
    try {
      const parsed = JSON.parse(req.headers['cf-visitor'])
      if (parsed?.scheme === 'https' || parsed?.scheme === 'http') {
        proto = parsed.scheme
      }
    } catch {
      // ignore malformed header
    }
  }

  const rawHost =
    (typeof req.headers['x-forwarded-host'] === 'string' && req.headers['x-forwarded-host'].split(',')[0].trim()) ||
    (typeof req.headers.host === 'string' && req.headers.host.trim()) ||
    `127.0.0.1:${config.port}`

  const forwardedPrefix =
    typeof req.headers['x-forwarded-prefix'] === 'string'
      ? normalizeBasePath(req.headers['x-forwarded-prefix'].split(',')[0].trim())
      : ''

  const prefix = config.basePath || forwardedPrefix
  return `${proto}://${rawHost}${prefix}`
}

/**
 * Build a spec-compliant npm version manifest object.
 */
export function buildVersionManifest(pkg, baseUrl) {
  const tarballUrl = `${baseUrl}/${pkg.name}/-/${pkg.tarballFilename}`
  return {
    ...pkg.manifest,
    _id: `${pkg.name}@${pkg.version}`,
    _nodeVersion: process.versions.node,
    dist: {
      shasum: pkg.shasum,
      integrity: pkg.integrity,
      tarball: tarballUrl,
      fileCount: pkg.fileCount,
      unpackedSize: pkg.unpackedSize,
    },
  }
}

/**
 * Build a spec-compliant npm packument JSON object.
 */
export function buildPackument(pkg, baseUrl) {
  const versionManifest = buildVersionManifest(pkg, baseUrl)
  return {
    _id: pkg.name,
    name: pkg.name,
    description: pkg.manifest.description ?? '',
    'dist-tags': {
      latest: pkg.version,
    },
    versions: {
      [pkg.version]: versionManifest,
    },
    modified: pkg.publishedAt,
    time: {
      created: pkg.publishedAt,
      modified: pkg.publishedAt,
      [pkg.version]: pkg.publishedAt,
    },
    license: pkg.manifest.license ?? 'MIT',
    keywords: Array.isArray(pkg.manifest.keywords) ? pkg.manifest.keywords : [],
    readme: pkg.readme,
    readmeFilename: pkg.readme ? 'README.md' : '',
  }
}

/**
 * Rewrite `dist.tarball` URLs in an upstream packument / version manifest to point to our origin
 * so every download stays same-origin (helpful on LAN/hotspot/mobile clients).
 */
export function rewriteUpstreamTarballs(payload, baseUrl) {
  if (!payload || typeof payload !== 'object') return payload

  const rewriteDist = (dist) => {
    if (!dist || typeof dist !== 'object' || typeof dist.tarball !== 'string') return
    for (const origin of UPSTREAM_TARBALL_ORIGINS) {
      if (dist.tarball.startsWith(`${origin}/`)) {
        dist.tarball = `${baseUrl}${dist.tarball.slice(origin.length)}`
        return
      }
    }
  }

  if (payload.dist) {
    rewriteDist(payload.dist)
  }
  if (payload.versions && typeof payload.versions === 'object') {
    for (const versionObj of Object.values(payload.versions)) {
      if (versionObj && typeof versionObj === 'object' && versionObj.dist) {
        rewriteDist(versionObj.dist)
      }
    }
  }
  return payload
}

function sendJson(req, res, statusCode, body, extraHeaders = {}) {
  const data = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(data.length),
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'accept, authorization, content-type, npm-auth-type, npm-command',
    ...extraHeaders,
  })
  if (req.method === 'HEAD') {
    res.end()
  } else {
    res.end(data)
  }
}

function isSafeRegistryPath(pathname) {
  if (!pathname.startsWith('/')) return false
  if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('\0')) return false
  // Prevent scheme/host injection
  if (pathname.startsWith('//')) return false
  return true
}

/**
 * Create the HTTP registry server (does not call `.listen()`).
 */
export function createRegistryServer(options) {
  const resolvedTarballs = []
  if (Array.isArray(options.tarballPaths)) {
    for (const p of options.tarballPaths) {
      if (p) resolvedTarballs.push(resolve(p))
    }
  }
  if (options.tarballsDir) {
    const dir = resolve(options.tarballsDir)
    if (!existsSync(dir)) {
      throw new Error(`Tarballs directory not found at ${dir}`)
    }
    for (const entry of readdirSync(dir).sort()) {
      if (entry.endsWith('.tgz')) {
        resolvedTarballs.push(join(dir, entry))
      }
    }
  }

  const packages =
    resolvedTarballs.length > 0
      ? resolvedTarballs.map((tgzPath) => loadTarballPackage(tgzPath))
      : [
          loadLocalPluginPackage({
            packageDir: options.packageDir,
            tarballPath: options.tarballPath,
          }),
        ]

  /** @type {Map<string, ReturnType<typeof loadTarballPackage>>} */
  const packageByName = new Map()
  for (const item of packages) {
    packageByName.set(item.name, item)
  }
  const pkg = packages[0]
  const tlsEnabled = Boolean(options.tlsCert && options.tlsKey)
  const config = {
    port: options.port ?? 4873,
    publicUrl: options.publicUrl ? options.publicUrl.replace(/\/+$/, '') : '',
    basePath: normalizeBasePath(options.basePath ?? ''),
    upstream: (options.upstream ?? DEFAULT_UPSTREAM).replace(/\/+$/, ''),
    fallbackUpstream: (options.fallbackUpstream ?? DEFAULT_FALLBACK_UPSTREAM).replace(/\/+$/, ''),
    proxyUpstream: options.proxyUpstream !== false,
    rewriteTarballs: options.rewriteTarballs !== false,
    tlsEnabled,
  }

  // Bounded LRU-like tarball cache for proxied upstream tarballs
  /** @type {Map<string, { bytes: Buffer, contentType: string, etag?: string }>} */
  const tarballCache = new Map()
  let tarballCacheBytes = 0

  function putTarballCache(key, entry) {
    if (entry.bytes.length > MAX_TARBALL_CACHE_BYTES / 2) return
    if (tarballCache.has(key)) {
      const prev = tarballCache.get(key)
      tarballCacheBytes -= prev.bytes.length
      tarballCache.delete(key)
    }
    while (tarballCacheBytes + entry.bytes.length > MAX_TARBALL_CACHE_BYTES && tarballCache.size > 0) {
      const oldestKey = tarballCache.keys().next().value
      const oldest = tarballCache.get(oldestKey)
      tarballCache.delete(oldestKey)
      tarballCacheBytes -= oldest.bytes.length
    }
    tarballCache.set(key, entry)
    tarballCacheBytes += entry.bytes.length
  }

  async function fetchFromUpstreams(upstreamPath, reqHeaders, method = 'GET') {
    const upstreams = [config.upstream]
    if (config.fallbackUpstream && config.fallbackUpstream !== config.upstream) {
      upstreams.push(config.fallbackUpstream)
    }

    let lastResponse = null
    let lastError = null

    for (const base of upstreams) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
      try {
        const headers = {}
        if (typeof reqHeaders.accept === 'string') {
          headers.accept = reqHeaders.accept
        }
        headers['user-agent'] = 'dsh-plugin-antigravity-registry/0.2.1'

        const response = await fetch(`${base}${upstreamPath}`, {
          method,
          headers,
          redirect: 'follow',
          signal: controller.signal,
        })
        clearTimeout(timer)
        if (response.ok) {
          return response
        }
        lastResponse = response
        // If 404 on npmmirror (possible sync delay), try fallback npmjs.org
        if (response.status === 404 || response.status >= 500) {
          continue
        }
        return response
      } catch (error) {
        clearTimeout(timer)
        lastError = error
      }
    }

    if (lastResponse) return lastResponse
    throw lastError ?? new Error(`Upstream fetch failed for ${upstreamPath}`)
  }

  const handleRequest = async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, HEAD, OPTIONS',
          'access-control-allow-headers': 'accept, authorization, content-type, npm-auth-type, npm-command',
        })
        res.end()
        return
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Read-only registry: only GET/HEAD are supported' })
        return
      }

      const parsedUrl = new URL(req.url || '/', 'http://localhost')
      let rawPathname = parsedUrl.pathname

      if (config.basePath) {
        if (rawPathname === config.basePath) {
          rawPathname = '/'
        } else if (rawPathname.startsWith(`${config.basePath}/`)) {
          rawPathname = rawPathname.slice(config.basePath.length)
        } else {
          sendJson(req, res, 404, { error: 'Not found' })
          return
        }
      }

      if (!isSafeRegistryPath(rawPathname)) {
        sendJson(req, res, 400, { error: 'Invalid registry path' })
        return
      }

      const baseUrl = resolvePublicBaseUrl(req, config)
      const normalizedPath = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, '') : rawPathname

      // Health / root / ping endpoints
      if (normalizedPath === '/-/ping') {
        sendJson(req, res, 200, {})
        return
      }

      if (normalizedPath === '/') {
        sendJson(req, res, 200, {
          ok: true,
          registry: `${baseUrl}/`,
          packages: packages.map((item) => ({ name: item.name, version: item.version })),
          install:
            packages.length === 1
              ? `dsh plugin add ${pkg.name} --registry=${baseUrl}/`
              : packages.map((item) => `dsh plugin add ${item.name} --registry=${baseUrl}/`),
        })
        return
      }

      // Registry search endpoint (e.g. GET /-/v1/search?text=antigravity)
      if (normalizedPath === '/-/v1/search') {
        const query = (parsedUrl.searchParams.get('text') ?? '').trim().toLowerCase()
        const objects = []
        for (const item of packages) {
          const haystack = [
            item.name,
            item.manifest.description ?? '',
            ...(Array.isArray(item.manifest.keywords) ? item.manifest.keywords : []),
          ]
            .join(' ')
            .toLowerCase()
          if (!query || haystack.includes(query)) {
            objects.push({
              package: {
                name: item.name,
                scope: 'unscoped',
                version: item.version,
                description: item.manifest.description ?? '',
                keywords: Array.isArray(item.manifest.keywords) ? item.manifest.keywords : [],
                date: item.publishedAt,
                links: {
                  npm: `${baseUrl}/${item.name}`,
                },
              },
              score: {
                final: 1,
                detail: { quality: 1, popularity: 1, maintenance: 1 },
              },
              searchScore: 100000,
            })
          }
        }

        sendJson(req, res, 200, {
          objects,
          total: objects.length,
          time: new Date().toUTCString(),
        })
        return
      }

      // Match any locally hosted package (packument, version manifest, or tarball)
      for (const item of packages) {
        if (normalizedPath === `/${item.name}`) {
          const packument = buildPackument(item, baseUrl)
          sendJson(req, res, 200, packument, {
            etag: `"${item.shasum}"`,
            'cache-control': 'public, max-age=60',
          })
          return
        }
        if (normalizedPath === `/${item.name}/latest` || normalizedPath === `/${item.name}/${item.version}`) {
          const versionManifest = buildVersionManifest(item, baseUrl)
          sendJson(req, res, 200, versionManifest, {
            etag: `"${item.shasum}"`,
            'cache-control': 'public, max-age=60',
          })
          return
        }
        if (normalizedPath === `/${item.name}/-/${item.tarballFilename}` || normalizedPath === `/${item.name}/-/${basename(item.tarballPath)}`) {
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': String(item.tarballBytes.length),
            etag: `"${item.shasum}"`,
            'cache-control': 'public, max-age=3600',
            'access-control-allow-origin': '*',
          })
          if (req.method === 'HEAD') {
            res.end()
          } else {
            res.end(item.tarballBytes)
          }
          return
        }
        if (normalizedPath.startsWith(`/${item.name}/`)) {
          sendJson(req, res, 404, { error: 'Not found' })
          return
        }
      }

      // Proxy runtime dependencies (e.g. @agentclientprotocol/sdk, zod, etc.) from upstream
      if (!config.proxyUpstream) {
        sendJson(req, res, 404, { error: 'Not found' })
        return
      }

      const upstreamPath = parsedUrl.search ? `${rawPathname}${parsedUrl.search}` : rawPathname
      const isTarballRequest = rawPathname.includes('/-/') && rawPathname.endsWith('.tgz')

      if (isTarballRequest) {
        const cached = tarballCache.get(rawPathname)
        if (cached) {
          const headers = {
            'content-type': cached.contentType,
            'content-length': String(cached.bytes.length),
            'cache-control': 'public, max-age=86400',
            'access-control-allow-origin': '*',
          }
          if (cached.etag) headers.etag = cached.etag
          res.writeHead(200, headers)
          if (req.method === 'HEAD') res.end()
          else res.end(cached.bytes)
          return
        }

        const upstreamRes = await fetchFromUpstreams(upstreamPath, req.headers, 'GET')
        if (!upstreamRes.ok) {
          sendJson(req, res, upstreamRes.status, { error: `Upstream returned ${upstreamRes.status}` })
          return
        }
        const bytes = Buffer.from(await upstreamRes.arrayBuffer())
        const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream'
        const etag = upstreamRes.headers.get('etag') || undefined
        putTarballCache(rawPathname, { bytes, contentType, etag })

        const headers = {
          'content-type': contentType,
          'content-length': String(bytes.length),
          'cache-control': 'public, max-age=86400',
          'access-control-allow-origin': '*',
        }
        if (etag) headers.etag = etag
        res.writeHead(200, headers)
        if (req.method === 'HEAD') res.end()
        else res.end(bytes)
        return
      }

      // Upstream metadata / packument request
      const upstreamRes = await fetchFromUpstreams(upstreamPath, req.headers, 'GET')
      const contentType = upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8'
      if (!upstreamRes.ok) {
        const text = await upstreamRes.text().catch(() => '')
        res.writeHead(upstreamRes.status, {
          'content-type': contentType,
          'access-control-allow-origin': '*',
        })
        if (req.method === 'HEAD') res.end()
        else res.end(text || JSON.stringify({ error: `Upstream returned ${upstreamRes.status}` }))
        return
      }

      const bodyText = await upstreamRes.text()
      if (config.rewriteTarballs && contentType.includes('json')) {
        try {
          const parsed = JSON.parse(bodyText)
          rewriteUpstreamTarballs(parsed, baseUrl)
          sendJson(req, res, 200, parsed, {
            'cache-control': 'public, max-age=60',
          })
          return
        } catch {
          // fall through to raw body if JSON parse fails
        }
      }

      const buf = Buffer.from(bodyText, 'utf8')
      res.writeHead(200, {
        'content-type': contentType,
        'content-length': String(buf.length),
        'access-control-allow-origin': '*',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(buf)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) {
        sendJson(req, res, 502, { error: message })
      } else {
        res.end()
      }
    }
  }

  const server = tlsEnabled
    ? https.createServer(
        {
          cert: readFileSync(resolve(options.tlsCert)),
          key: readFileSync(resolve(options.tlsKey)),
        },
        handleRequest,
      )
    : http.createServer(handleRequest)

  return { server, pkg, packages, config }
}

function parseCliArgs(argv) {
  const result = {
    host: process.env.REGISTRY_HOST || '0.0.0.0',
    port: Number(process.env.REGISTRY_PORT || '4873'),
    tarballPaths: process.env.REGISTRY_TARBALL ? [process.env.REGISTRY_TARBALL] : [],
    tarballsDir: process.env.REGISTRY_TARBALLS_DIR || '',
    publicUrl: process.env.REGISTRY_PUBLIC_URL || '',
    basePath: process.env.REGISTRY_BASE_PATH || '',
    upstream: process.env.REGISTRY_UPSTREAM || DEFAULT_UPSTREAM,
    fallbackUpstream: process.env.REGISTRY_FALLBACK_UPSTREAM || DEFAULT_FALLBACK_UPSTREAM,
    tlsCert: process.env.REGISTRY_TLS_CERT || '',
    tlsKey: process.env.REGISTRY_TLS_KEY || '',
    rewriteTarballs: true,
    proxyUpstream: true,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    if (arg === '--host') result.host = next()
    else if (arg === '--port') result.port = Number(next())
    else if (arg === '--tarball') result.tarballPaths.push(next())
    else if (arg === '--tarballs-dir') result.tarballsDir = next()
    else if (arg === '--public-url') result.publicUrl = next()
    else if (arg === '--base-path') result.basePath = next()
    else if (arg === '--upstream') result.upstream = next()
    else if (arg === '--fallback-upstream') result.fallbackUpstream = next()
    else if (arg === '--tls-cert') result.tlsCert = next()
    else if (arg === '--tls-key') result.tlsKey = next()
    else if (arg === '--no-rewrite-tarballs') result.rewriteTarballs = false
    else if (arg === '--no-proxy') result.proxyUpstream = false
    else if (arg === '-h' || arg === '--help') {
      console.log(
        [
          'Usage: node scripts/npm-registry-server.mjs [options]',
          '  --host <ip>                  Bind address (default: 0.0.0.0)',
          '  --port <port>                Bind port (default: 4873)',
          '  --tarball <path>             Path to plugin .tgz (repeatable to serve multiple editions)',
          '  --tarballs-dir <dir>         Directory of plugin .tgz files to serve together (e.g. dist/editions)',
          '  --public-url <url>           Override advertised base URL (e.g. https://example.com/npm)',
          '  --base-path <path>           Optional mount prefix (e.g. /npm)',
          '  --tls-cert <path>            PEM certificate path to enable direct HTTPS',
          '  --tls-key <path>             PEM private key path to enable direct HTTPS',
          `  --upstream <url>             Primary upstream npm registry (default: ${DEFAULT_UPSTREAM})`,
          `  --fallback-upstream <url>    Fallback upstream npm registry (default: ${DEFAULT_FALLBACK_UPSTREAM})`,
          '  --no-rewrite-tarballs        Keep upstream dist.tarball URLs unrewritten',
          '  --no-proxy                   Serve only local plugin packages (no upstream proxy)',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return result
}

function listLanIpv4Addresses() {
  const ifaces = networkInterfaces()
  const results = []
  for (const [name, list] of Object.entries(ifaces)) {
    if (!list) continue
    for (const addr of list) {
      if (addr.family === 'IPv4' && !addr.internal) {
        results.push({ name, address: addr.address })
      }
    }
  }
  return results
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2))
  const scriptDir = dirname(fileURLToPath(import.meta.url))
  const packageDir = resolve(scriptDir, '..')

  const { server, packages, config } = createRegistryServer({
    packageDir,
    tarballPaths: cli.tarballPaths.length > 0 ? cli.tarballPaths : undefined,
    tarballsDir: cli.tarballsDir || undefined,
    port: cli.port,
    publicUrl: cli.publicUrl || undefined,
    basePath: cli.basePath || undefined,
    upstream: cli.upstream,
    fallbackUpstream: cli.fallbackUpstream,
    tlsCert: cli.tlsCert || undefined,
    tlsKey: cli.tlsKey || undefined,
    rewriteTarballs: cli.rewriteTarballs,
    proxyUpstream: cli.proxyUpstream,
  })

  server.listen(cli.port, cli.host, () => {
    const scheme = config.tlsEnabled ? 'https' : 'http'
    const suffix = config.basePath ? `${config.basePath}/` : '/'
    for (const item of packages) {
      console.log(`[dsh-registry] Serving ${item.name}@${item.version} (${item.tarballBytes.length} bytes, ${item.fileCount} files)`)
      console.log(`[dsh-registry]   Tarball: ${item.tarballPath}`)
      console.log(`[dsh-registry]   Integrity: ${item.integrity}`)
    }
    console.log(`[dsh-registry] Upstream proxy: ${config.proxyUpstream ? `${config.upstream} (fallback: ${config.fallbackUpstream})` : 'disabled'}`)
    console.log(`[dsh-registry] Listening on:`)
    console.log(`  - Local:   ${scheme}://127.0.0.1:${cli.port}${suffix}`)
    for (const iface of listLanIpv4Addresses()) {
      console.log(`  - ${iface.name.padEnd(7)} ${scheme}://${iface.address}:${cli.port}${suffix}`)
    }
    if (config.publicUrl) {
      console.log(`  - Public:  ${config.publicUrl}/`)
    }
  })

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => process.exit(0))
    })
  }
}
