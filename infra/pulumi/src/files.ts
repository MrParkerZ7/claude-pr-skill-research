import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** One file of the web build: its path from the build's root (with `/`), and its absolute path on disk. */
export type WebFile = { key: string; source: string }

/** The API's jar, and the key it is stored under: `api/<the first 16 hex characters of its SHA-256>.jar`. */
export type ApiArtifact = { source: string; key: string; sha256: string }

function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() ?? false
}

/** Every file under the web build, sorted, so the stack's resources keep their order from one run to the next. */
export function webFiles(dist: string): WebFile[] {
  if (!isFile(path.join(dist, 'index.html'))) {
    throw new Error(`${dist} has no index.html: build the web app first (pnpm --dir web run build)`)
  }
  const files: WebFile[] = []
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.push({ key: path.relative(dist, full).split(path.sep).join('/'), source: full })
    }
  }
  walk(dist)
  // By code point, so the order is the same on every machine whatever the folder listing's own order.
  return files.sort((a, b) => Number(a.key > b.key) - Number(a.key < b.key))
}

/** The API's boot jar and its content-named key. */
export function apiArtifact(jar: string): ApiArtifact {
  if (!isFile(jar)) {
    throw new Error(`${jar} is not there: build the API's jar first (./gradlew :api:bootJar)`)
  }
  const sha256 = createHash('sha256').update(fs.readFileSync(jar)).digest('hex')
  return { source: jar, key: `api/${sha256.slice(0, 16)}.jar`, sha256 }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

/** The `Content-Type` S3 serves a web file with. */
export function contentType(key: string): string {
  return CONTENT_TYPES[path.posix.extname(key).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * The `Cache-Control` S3 serves a web file with. Vite names every file under `assets/` by its content, so those are
 * kept for a year; anything else (`index.html` first) is checked again on every request, so a new build shows at once.
 */
export function cacheControl(key: string): string {
  return key.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
}
