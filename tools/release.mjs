// Release preparation is executable evidence, not a checklist someone can forget.
// It verifies every public workspace, packs exactly what npm would receive,
// installs those tarballs into a clean consumer, and boots a generated project.

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { materializeVersion, readVersion } from './version.mjs'
import { NODE_ENGINES } from './node-security.mjs'
import { stagePackage } from './release-files.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const node = process.execPath

// Publish order: every package comes after the packages it depends on.
const workspaces = [
  { name: '@ketvietlab/ketjs-view', dir: 'packages/ketjs-view', maxPackedBytes: 100_000 },
  {
    name: '@ketvietlab/ketjs-view-tools',
    dir: 'packages/ketjs-view-tools',
    maxPackedBytes: 100_000,
  },
  { name: '@ketvietlab/create-view', dir: 'packages/create-view', maxPackedBytes: 75_000 },
  // KetJS intentionally embeds the three Inter faces used by its deterministic PDF renderer.
  // Keep a measured ceiling above that fixed payload while still catching accidental package growth.
  { name: '@ketvietlab/ketjs', dir: 'packages/ketjs', maxPackedBytes: 1_200_000 },
  { name: '@ketvietlab/ketjs-postgres', dir: 'packages/ketjs-postgres', maxPackedBytes: 50_000 },
]

/** @param {string} message @returns {never} */
const fail = (message) => {
  throw new Error(`release check failed: ${message}`)
}

// VERSION has already been validated by readVersion; only prereleases contain a hyphen.
/** @param {string} version */
const isPrerelease = (version) => version.includes('-')

/** @param {string} version @param {string | undefined} tag */
const verifyReleaseTag = (version, tag) => {
  if (tag !== `v${version}`) fail(`release tag ${tag ?? 'missing'} does not match v${version}`)
}

/** @param {string} version @param {string | undefined} tag @param {{ isDraft?: boolean, isPrerelease?: boolean }} release */
export function verifyGitHubRelease(version, tag, release) {
  verifyReleaseTag(version, tag)
  if (release.isDraft !== false) fail(`GitHub release ${tag} must be published`)
  const prerelease = isPrerelease(version)
  if (release.isPrerelease !== prerelease)
    fail(`GitHub release ${tag} must be marked as ${prerelease ? 'a prerelease' : 'a stable release'}`)
}

/** @param {string} version @param {string} tarball */
export function npmPublishArgs(version, tarball) {
  const args = ['publish', tarball, '--access', 'public', '--provenance']
  // Keep npm's implicit latest behavior and its downgrade protection for stable versions.
  if (isPrerelease(version)) args.push('--tag', 'next')
  return args
}

/** @param {string} path */
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

/**
 * @param {string} executable
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, capture?: boolean }} [options]
 */
const run = (executable, args, options = {}) => {
  const result = spawnSync(executable, args, {
    cwd: options.cwd ?? ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...options.env },
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    if (options.capture) process.stderr.write(`${result.stdout ?? ''}${result.stderr ?? ''}`)
    fail(`${basename(executable)} ${args.join(' ')} exited with ${result.status}`)
  }
  return result.stdout ?? ''
}

/** @param {unknown} value @returns {string[]} */
const exportedPaths = (value) => {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  return Object.values(/** @type {Record<string, unknown>} */ (value)).flatMap(exportedPaths)
}

const verifyMetadata = () => {
  const version = materializeVersion({ check: true })
  const license = readFileSync(join(ROOT, 'LICENSE'), 'utf8')

  for (const workspace of workspaces) {
    const directory = join(ROOT, workspace.dir)
    const manifest = readJson(join(directory, 'package.json'))
    if (manifest.name !== workspace.name) fail(`${workspace.dir} declares name ${manifest.name}`)
    if (manifest.version !== version)
      fail(`${workspace.name} is ${manifest.version}; all public packages must be ${version}`)
    if (manifest.private === true) fail(`${workspace.name} is private`)
    if (manifest.license !== 'MIT') fail(`${workspace.name} does not declare the MIT license`)
    if (manifest.engines?.node !== NODE_ENGINES)
      fail(`${workspace.name} must declare engines.node "${NODE_ENGINES}"; see tools/node-security.mjs`)
    if (manifest.publishConfig?.access !== 'public') fail(`${workspace.name} is not configured public`)
    if (manifest.publishConfig?.provenance !== true) fail(`${workspace.name} does not require provenance`)
    if (manifest.publishConfig?.registry !== 'https://registry.npmjs.org/')
      fail(`${workspace.name} does not pin the public npm registry`)
    if (manifest.repository?.url !== 'git+https://github.com/ketvietlab/ketjs.git')
      fail(`${workspace.name} has the wrong repository URL`)
    if (manifest.repository?.directory !== workspace.dir)
      fail(`${workspace.name} has the wrong repository directory`)
    if (!manifest.files?.includes('dist')) fail(`${workspace.name} does not restrict files to dist`)
    if (manifest.scripts?.prepack !== 'npm run build --prefix ../..')
      fail(`${workspace.name} does not build before packing`)
    if (!existsSync(join(directory, 'README.md'))) fail(`${workspace.name} has no package README`)
    // A package may append third-party notices, but must retain the full license.
    if (!readFileSync(join(directory, 'LICENSE'), 'utf8').startsWith(license))
      fail(`${workspace.name} does not carry the repository license`)
    for (const target of exportedPaths(manifest.exports)) {
      const path = join(directory, target)
      if (!existsSync(path)) fail(`${workspace.name} export ${target} does not exist; run the build first`)
    }
    for (const target of Object.values(manifest.bin ?? {})) {
      const path = join(directory, target)
      if (!existsSync(path)) fail(`${workspace.name} bin ${target} does not exist`)
    }
  }

  const byName = new Map(
    workspaces.map((workspace) => [workspace.name, readJson(join(ROOT, workspace.dir, 'package.json'))]),
  )
  for (const [name, manifest] of byName) {
    for (const [dependency, wanted] of Object.entries(manifest.dependencies ?? {})) {
      if (byName.has(dependency) && wanted !== version)
        fail(`${name} must depend on ${dependency}@${version}, not ${wanted}`)
    }
  }

  const scaffold = readFileSync(join(ROOT, 'packages/ketjs/src/scaffold/index.ts'), 'utf8')
  if (!scaffold.includes(`const VERSION = '${version}'`))
    fail(`ket new does not scaffold the release version ${version}`)
  const viewScaffold = readFileSync(join(ROOT, 'packages/create-view/src/index.ts'), 'utf8')
  if (!viewScaffold.includes(`const VERSION = '${version}'`))
    fail(`create-view does not scaffold the release version ${version}`)
  const lock = readJson(join(ROOT, 'package-lock.json'))
  if (lock.version !== undefined && lock.version !== version) fail(`package-lock root is ${lock.version}`)
  for (const workspace of workspaces) {
    const locked = lock.packages?.[workspace.dir]
    if (locked?.version !== version)
      fail(`package-lock has ${workspace.name}@${locked?.version ?? 'missing'}`)
  }
  return version
}

/** @param {string} destination @param {string} version */
const pack = (destination, version) => {
  mkdirSync(destination, { recursive: true })
  /** @type {Map<string, string>} */
  const tarballs = new Map()
  for (const workspace of workspaces) {
    const staged = mkdtempSync(join(tmpdir(), 'ketjs-release-files-'))
    let stdout
    try {
      stagePackage(join(ROOT, workspace.dir), staged)
      stdout = run(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', destination, staged], {
        capture: true,
      })
    } finally {
      rmSync(staged, { recursive: true, force: true })
    }
    const start = stdout.indexOf('[')
    const result =
      /** @type {{ name: string, version: string, size: number, unpackedSize: number, entryCount: number, filename: string, files: Array<{ path: string }> }} */ (
        JSON.parse(start >= 0 ? stdout.slice(start) : stdout)[0]
      )
    if (result.name !== workspace.name || result.version !== version)
      fail(`npm packed ${result.name}@${result.version} from ${workspace.name}`)
    if (result.size > workspace.maxPackedBytes)
      fail(`${workspace.name} grew to ${result.size} packed bytes (limit ${workspace.maxPackedBytes})`)
    const paths = new Set(result.files.map((file) => file.path))
    const requiredPaths = ['LICENSE', 'README.md', 'package.json', 'dist/index.js', 'dist/index.d.ts']
    for (const required of requiredPaths)
      if (!paths.has(required)) {
        fail(`${workspace.name} tarball omitted ${required}`)
      }
    const tarball = join(destination, result.filename)
    if (!existsSync(tarball)) fail(`${workspace.name} tarball was not written`)
    tarballs.set(workspace.name, tarball)
    console.log(
      `packed ${workspace.name}@${version}: ${result.size} bytes, ${result.unpackedSize} unpacked, ${result.entryCount} files`,
    )
  }
  return tarballs
}

/** @param {string} project */
const smokeSourceDev = async (project) => {
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const address = reservation.address()
  await new Promise((resolveClose) => reservation.close(resolveClose))
  if (!address || typeof address === 'string') throw new Error('Could not reserve a source dev port')
  const { port } = address
  const cli = join(project, 'node_modules/@ketvietlab/ketjs/dist/cli.js')
  const child = spawn(node, [cli, 'dev', '--source', '--port', String(port)], {
    cwd: project,
    stdio: 'inherit',
    env: { ...process.env, HOST: '127.0.0.1', DATABASE_URL: undefined },
  })
  const exited = once(child, 'exit')
  try {
    const url = `http://127.0.0.1:${port}/_ket/dev/islands/manifest.json`
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && child.exitCode === null) {
      const result = await fetch(url, { signal: AbortSignal.timeout(300) })
        .then((response) => (response.ok ? response.json() : null))
        .catch(() => null)
      if (result?.islands?.counter) {
        console.log('verified the generated source dev server and its packaged island compiler')
        return
      }
      await delay(100)
    }
    throw new Error('The generated source dev server did not publish its test island')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }
}

/** @param {Map<string, string>} tarballs @param {string} version @param {string} parent */
const smoke = async (tarballs, version, parent) => {
  /** @param {string} name @returns {string} */
  const tarball = (name) => {
    return tarballs.get(name) ?? fail(`missing tarball for ${name}`)
  }
  const consumer = join(parent, 'consumer')
  mkdirSync(consumer)
  writeFileSync(
    join(consumer, 'package.json'),
    `${JSON.stringify({ name: 'ket-release-smoke', private: true, type: 'module' }, null, 2)}\n`,
  )
  run(
    npm,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      ...workspaces.map((workspace) => tarball(workspace.name)),
    ],
    { cwd: consumer },
  )
  run(
    node,
    [
      '--input-type=module',
      '--eval',
      `await Promise.all([import('@ketvietlab/ketjs-view'), import('@ketvietlab/ketjs-view-tools'), import('@ketvietlab/create-view'), import('@ketvietlab/ketjs'), import('@ketvietlab/ketjs/theme'), import('@ketvietlab/ketjs/testing'), import('@ketvietlab/ketjs-postgres')])`,
    ],
    { cwd: consumer },
  )

  const generated = join(parent, 'generated')
  run(node, [
    join(consumer, 'node_modules/@ketvietlab/ketjs/dist/cli.js'),
    'new',
    'release_smoke',
    '--dir',
    generated,
  ])
  const generatedPackage = readJson(join(generated, 'package.json'))
  // `ket new` pins the exact framework version, so a new project cannot drift to a later release.
  if (generatedPackage.dependencies?.['@ketvietlab/ketjs'] !== version)
    fail(
      `ket new generated @ketvietlab/ketjs dependency ${generatedPackage.dependencies?.['@ketvietlab/ketjs']}`,
    )
  run(
    npm,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      '--no-save',
      tarball('@ketvietlab/ketjs-view'),
      tarball('@ketvietlab/ketjs-view-tools'),
      tarball('@ketvietlab/ketjs'),
    ],
    { cwd: generated },
  )
  writeFileSync(
    join(generated, 'ket.dev.json'),
    JSON.stringify({ islands: { counter: { entry: 'modules/counter.ts' } } }, null, 2) + '\n',
  )
  writeFileSync(join(generated, 'modules/counter.ts'), 'export default () => () => null\n')
  await smokeSourceDev(generated)
  run(npm, ['run', 'check'], { cwd: generated })
  run(npm, ['test'], { cwd: generated })
  run(npm, ['run', 'api:docs'], { cwd: generated })
  if (!existsSync(join(generated, '.ket/api-docs/index.html')))
    fail('ket new did not build its static API reference')
  run(
    node,
    [
      join(generated, 'node_modules/@ketvietlab/ketjs/dist/cli.js'),
      'openapi',
      '--deployment',
      'release_smoke',
      '--out',
      '.ket/cli-openapi.json',
    ],
    { cwd: generated },
  )
  if (
    readFileSync(join(generated, '.ket/cli-openapi.json'), 'utf8') !==
    readFileSync(join(generated, 'openapi/release_smoke.json'), 'utf8')
  )
    fail('ket openapi disagrees with the generated project contract')

  const generatedView = join(parent, 'generated-view')
  run(node, [
    join(consumer, 'node_modules/@ketvietlab/create-view/dist/cli.js'),
    'release-view',
    '--dir',
    generatedView,
  ])
  const generatedViewPackage = readJson(join(generatedView, 'package.json'))
  if (generatedViewPackage.dependencies?.['@ketvietlab/ketjs-view'] !== version)
    fail(
      `create-view generated @ketvietlab/ketjs-view dependency ${generatedViewPackage.dependencies?.['@ketvietlab/ketjs-view']}`,
    )
  if (generatedViewPackage.devDependencies?.['@ketvietlab/ketjs-view-tools'] !== version)
    fail(
      `create-view generated tools dependency ${generatedViewPackage.devDependencies?.['@ketvietlab/ketjs-view-tools']}`,
    )
  run(
    npm,
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      tarball('@ketvietlab/ketjs-view'),
      tarball('@ketvietlab/ketjs-view-tools'),
    ],
    { cwd: generatedView },
  )
  run(npm, ['run', 'check'], { cwd: generatedView })
  run(npm, ['run', 'build'], { cwd: generatedView })
  console.log('tarball consumer imports and all generated application smoke tests passed')
}

/** @param {string} name @param {string} version */
const publishedShasum = (name, version) => {
  const result = spawnSync(npm, ['view', `${name}@${version}`, 'dist.shasum', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  if (result.status === 0) return JSON.parse(result.stdout)
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (output.includes('E404')) return undefined
  process.stderr.write(output)
  fail(`could not inspect ${name}@${version} on npm`)
}

/** @param {Map<string, string>} tarballs @param {string} version */
const publish = (tarballs, version) => {
  for (const workspace of workspaces) {
    const tarball = tarballs.get(workspace.name) ?? fail(`missing tarball for ${workspace.name}`)
    const localShasum = createHash('sha1').update(readFileSync(tarball)).digest('hex')
    const remoteShasum = publishedShasum(workspace.name, version)
    if (remoteShasum !== undefined) {
      if (remoteShasum !== localShasum)
        fail(`${workspace.name}@${version} exists with different contents; refusing to continue`)
      console.log(`already published ${workspace.name}@${version} with matching contents; skipping`)
      continue
    }
    run(npm, npmPublishArgs(version, tarball))
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] ?? 'check'
  if (command === 'verify-release') {
    verifyGitHubRelease(readVersion(), process.env.RELEASE_TAG, JSON.parse(readFileSync(0, 'utf8')))
  } else {
    if (!['check', 'pack', 'publish'].includes(command))
      fail('usage: node tools/release.mjs check|pack|publish|verify-release')
    if (command === 'publish') {
      if (process.env.GITHUB_ACTIONS !== 'true') fail('publish is restricted to GitHub Actions')
      verifyReleaseTag(readVersion(), process.env.RELEASE_TAG)
    }
    const version = verifyMetadata()
    const temporary = mkdtempSync(join(tmpdir(), 'ketjs-release-'))
    const destination = command === 'pack' ? join(ROOT, '.release') : join(temporary, 'tarballs')
    if (command === 'pack') {
      rmSync(destination, { recursive: true, force: true })
      mkdirSync(destination, { recursive: true })
    }
    try {
      const tarballs = pack(destination, version)
      if (command === 'publish') publish(tarballs, version)
      else await smoke(tarballs, version, temporary)
      if (command === 'pack') console.log(`release tarballs are ready in ${destination}`)
    } finally {
      rmSync(temporary, { recursive: true, force: true })
    }
  }
}
