import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { apiArtifact, cacheControl, contentType, webFiles } from './files.ts'

let scratch: string

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'infra-files-'))
})

afterAll(() => {
  fs.rmSync(scratch, { recursive: true, force: true })
})

function write(file: string, content: string): string {
  const full = path.join(scratch, file)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, content)
  return full
}

describe('webFiles', () => {
  it('lists every file under the build, nested ones by their / path, sorted', () => {
    write('dist/index.html', '<!doctype html>')
    write('dist/assets/index-b.js', 'b')
    write('dist/assets/index-a.css', 'a')
    write('dist/favicon.svg', '<svg/>')
    const dist = path.join(scratch, 'dist')
    expect(webFiles(dist)).toEqual([
      { key: 'assets/index-a.css', source: path.join(dist, 'assets', 'index-a.css') },
      { key: 'assets/index-b.js', source: path.join(dist, 'assets', 'index-b.js') },
      { key: 'favicon.svg', source: path.join(dist, 'favicon.svg') },
      { key: 'index.html', source: path.join(dist, 'index.html') },
    ])
  })

  it('refuses a build with no index.html, or no build at all', () => {
    write('half/assets/index.js', 'x')
    fs.mkdirSync(path.join(scratch, 'folder-named-index/index.html'), { recursive: true })
    for (const dist of ['half', 'missing', 'folder-named-index']) {
      expect(() => webFiles(path.join(scratch, dist))).toThrow(
        /has no index.html: build the web app first \(pnpm --dir web run build\)/,
      )
    }
  })
})

describe('apiArtifact', () => {
  it('names the jar by its content', () => {
    const jar = write('libs/api.jar', 'jar bytes')
    const sha256 = createHash('sha256').update('jar bytes').digest('hex')
    expect(apiArtifact(jar)).toEqual({ source: jar, key: `api/${sha256.slice(0, 16)}.jar`, sha256 })
  })

  it('gives another key to another jar', () => {
    const one = apiArtifact(write('one/api.jar', 'one'))
    const two = apiArtifact(write('two/api.jar', 'two'))
    expect(one.key).not.toBe(two.key)
  })

  it('refuses a jar that is not there', () => {
    expect(() => apiArtifact(path.join(scratch, 'none.jar'))).toThrow(
      /none.jar is not there: build the API's jar first \(.\/gradlew :api:bootJar\)/,
    )
  })
})

describe('contentType', () => {
  it.each([
    ['index.html', 'text/html; charset=utf-8'],
    ['assets/index-a.js', 'text/javascript; charset=utf-8'],
    ['assets/index-a.css', 'text/css; charset=utf-8'],
    ['favicon.svg', 'image/svg+xml'],
    ['assets/LOGO.PNG', 'image/png'],
    ['site.webmanifest', 'application/manifest+json'],
    ['assets/font.woff2', 'font/woff2'],
  ])('%s is served as %s', (key, type) => {
    expect(contentType(key)).toBe(type)
  })

  it.each(['data.bin', 'LICENSE'])('%s, a type it does not know, is served as bytes', (key) => {
    expect(contentType(key)).toBe('application/octet-stream')
  })
})

describe('cacheControl', () => {
  it('keeps the content-named assets for a year', () => {
    expect(cacheControl('assets/index-Z4XPo16O.js')).toBe('public, max-age=31536000, immutable')
  })

  it.each(['index.html', 'favicon.svg', 'not-assets/x.js'])(
    'checks %s again on every request',
    (key) => {
      expect(cacheControl(key)).toBe('no-cache')
    },
  )
})
