import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { snapshotApi } from './api-snapshot.mjs'

const manifest = {
  name: '@fixtures/api',
  type: 'module',
  exports: {
    '.': { types: './dist/index.d.ts' },
    './types': { types: './dist/types.d.ts' },
  },
}

const declarations = `
/** @experimental */
export declare function read(input: string): number;
export declare function read(input: number): string;
export interface Result {
  /** Member description */
  value: 'keep /* this */ text';
}
`

/** @param {import('node:test').TestContext} context */
function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'ketjs-api-test-'))
  context.after(() => rmSync(root, { recursive: true, force: true }))
  /** @param {string} file @param {string} text */
  function write(file, text) {
    const path = join(root, 'packages', file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  write('api/package.json', JSON.stringify(manifest))
  write(
    'api/dist/index.d.ts',
    `export { read as fetch } from './library.js';\nexport type { Result } from './library.js';`,
  )
  write('api/dist/types.d.ts', `export type * from './library.js';`)
  write('api/dist/library.d.ts', declarations)
  write('docs/package.json', JSON.stringify({ name: '@fixtures/docs', private: true }))
  snapshotApi(root, true)
  return { root, write }
}

test('checks committed declarations across entrypoints, re-exports and type-only stars', (context) => {
  const { root, write } = fixture(context)
  const { entrypoints, differences } = snapshotApi(root)
  assert.deepEqual(differences, [])
  assert.equal(entrypoints.length, 2)

  const main = readFileSync(join(root, 'api-snapshots/api/root.api.txt'), 'utf8')
  assert.match(main, /## fetch \(value, experimental\)/)
  assert.match(main, /function read\(input: string\): number;/)
  assert.match(main, /function read\(input: number\): string;/)
  assert.match(main, /value: 'keep \/\* this \*\/ text';/)
  assert.doesNotMatch(main, /Member description/)
  const types = readFileSync(join(root, 'api-snapshots/api/subpaths/types.api.txt'), 'utf8')
  assert.match(types, /## read \(type, experimental\)/)

  write('api/dist/library.d.ts', declarations.replace('Member description', 'Updated description'))
  assert.deepEqual(snapshotApi(root).differences, [])
})

test('detects an added export without overwriting the committed snapshot', (context) => {
  const { root, write } = fixture(context)
  const path = join(root, 'api-snapshots/api/root.api.txt')
  const before = readFileSync(path, 'utf8')
  write(
    'api/dist/index.d.ts',
    `export { read as fetch } from './library.js';\nexport type { Result } from './library.js';\nexport declare const added: string;`,
  )
  assert.deepEqual(snapshotApi(root).differences, [
    '@fixtures/api: changed snapshot at api-snapshots/api/root.api.txt',
  ])
  assert.equal(readFileSync(path, 'utf8'), before)

  snapshotApi(root, true)
  assert.match(readFileSync(path, 'utf8'), /## added \(value\)\nconst added: string;/)
  assert.deepEqual(snapshotApi(root).differences, [])
})

test('detects an altered declaration signature through its re-exports', (context) => {
  const { root, write } = fixture(context)
  write('api/dist/library.d.ts', declarations.replace('input: string): number', 'input: string): boolean'))
  assert.deepEqual(snapshotApi(root).differences, [
    '@fixtures/api: changed snapshot at api-snapshots/api/root.api.txt',
    '@fixtures/api/types: changed snapshot at api-snapshots/api/subpaths/types.api.txt',
  ])
})

test('tracks transitive workspace declarations reached through an unexported signature type', (context) => {
  const { root, write } = fixture(context)
  write(
    'api/dist/library.d.ts',
    `import type { Details as ImportedDetails } from './details.js';
${declarations}
interface PrivateResult { details: ImportedDetails }
export declare function readDetails(): PrivateResult;`,
  )
  write('api/dist/index.d.ts', `export { readDetails } from './library.js';`)
  const details = `export interface Details { next?: Nested }
interface Nested { details: Details; count: number }
interface Unused { other: string }`
  write('api/dist/details.d.ts', details)
  snapshotApi(root, true)

  write('api/dist/details.d.ts', details.replace('other: string', 'other: boolean'))
  assert.deepEqual(snapshotApi(root).differences, [])

  write('api/dist/details.d.ts', details.replace('count: number', 'count: bigint'))
  assert.deepEqual(snapshotApi(root).differences, [
    '@fixtures/api: changed snapshot at api-snapshots/api/root.api.txt',
    '@fixtures/api/types: changed snapshot at api-snapshots/api/subpaths/types.api.txt',
  ])

  const snapshot = readFileSync(join(root, 'api-snapshots/api/root.api.txt'), 'utf8')
  assert.match(snapshot, /interface PrivateResult\b/)
  assert.match(snapshot, /interface Nested\b/)
  assert.doesNotMatch(snapshot, /interface Unused\b/)
})

test('detects an obsolete public entrypoint and removes its snapshot in update mode', (context) => {
  const { root, write } = fixture(context)
  write('api/package.json', JSON.stringify({ ...manifest, exports: { '.': manifest.exports['.'] } }))
  assert.deepEqual(snapshotApi(root).differences, [
    'Obsolete snapshot at api-snapshots/api/subpaths/types.api.txt',
  ])

  snapshotApi(root, true)
  assert.deepEqual(snapshotApi(root).differences, [])
})
