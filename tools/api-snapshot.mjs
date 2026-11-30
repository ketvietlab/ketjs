import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getLeadingCommentRanges,
  getTrailingCommentRanges,
  NodeFlags,
  SyntaxKind,
} from 'typescript/unstable/ast'
import { isExportDeclaration, isNamedExports, isNamespaceExport } from 'typescript/unstable/ast/is'
import { API, SymbolFlags } from 'typescript/unstable/sync'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SNAPSHOTS = 'api-snapshots'
const SUFFIX = '.api.txt'

/** @typedef {{ name: string, path: string, snapshot: string }} Entrypoint */
/** @typedef {{ name: string, private?: boolean, exports?: Record<string, { types?: string }>, types?: string }} Manifest */
/** @typedef {import('typescript/unstable/sync').Project} Project */
/** @typedef {import('typescript/unstable/sync').Symbol} Symbol */

/** @param {string} root @returns {Entrypoint[]} */
function publishedEntrypoints(root) {
  const packages = join(root, 'packages')
  return readdirSync(packages, { withFileTypes: true }).flatMap((directory) => {
    const packageRoot = join(packages, directory.name)
    const manifestPath = join(packageRoot, 'package.json')
    if (!directory.isDirectory() || !existsSync(manifestPath)) return []
    const manifest = /** @type {Manifest} */ (JSON.parse(readFileSync(manifestPath, 'utf8')))
    if (manifest.private) return []

    const entries = Object.entries(manifest.exports ?? { '.': { types: manifest.types } })
    if (entries.length === 0) throw new Error(`${manifest.name} has no declared entrypoints`)
    return entries.map(([subpath, target]) => {
      const name = `${manifest.name}${subpath.slice(1)}`
      const types = target?.types
      if (!/^\.(?:\/[\w./-]+)?$/.test(subpath) || typeof types !== 'string' || !/\.d\.[cm]?ts$/.test(types)) {
        throw new Error(`${name} must have an explicit declaration target in ${manifestPath}`)
      }
      const path = resolve(packageRoot, types)
      if (!existsSync(path)) throw new Error(`Missing ${path}. Run npm run build first.`)
      const snapshot = join(
        directory.name,
        `${subpath === '.' ? 'root' : `subpaths/${subpath.slice(2)}`}${SUFFIX}`,
      )
      return { name, path, snapshot }
    })
  })
}

// Scan trivia at AST boundaries so comment-like text in string and template literal types survives.
/** @param {import('typescript/unstable/ast').Node} node */
function declarationText(node) {
  const { text } = node.getSourceFile()
  const start = node.getStart()
  /** @type {Map<number, number>} */
  const comments = new Map()
  /** @param {import('typescript/unstable/ast').Node} child */
  function visit(child) {
    for (const ranges of [
      getLeadingCommentRanges(text, child.pos),
      getTrailingCommentRanges(text, child.end),
    ]) {
      for (const { pos, end } of ranges ?? []) {
        if (pos >= start && end <= node.end) comments.set(pos, end)
      }
    }
    child.forEachChild(visit)
  }
  visit(node)

  let signature = ''
  let cursor = start
  for (const [pos, end] of [...comments].sort(([left], [right]) => left - right)) {
    const lineStart = text.lastIndexOf('\n', pos - 1) + 1
    const lineEnd = text.indexOf('\n', end)
    const wholeLine =
      lineStart >= cursor &&
      lineEnd >= 0 &&
      lineEnd < node.end &&
      !text.slice(lineStart, pos).trim() &&
      !text.slice(end, lineEnd).trim()
    signature += wholeLine ? text.slice(cursor, lineStart) : `${text.slice(cursor, pos)} `
    cursor = wholeLine ? lineEnd + 1 : end
  }
  signature += text.slice(cursor, node.end)
  return signature.replaceAll('\r\n', '\n')
}

// TypeScript's module value type includes values forwarded through `export type *`.
// Follow the export edges so a change between value and type-only exports changes the snapshot.
/** @param {Project} project @param {Symbol} module @param {string} name @param {Set<number>} [ancestors] @returns {boolean} */
function isValueExport(project, module, name, ancestors = new Set()) {
  if (ancestors.has(module.id)) return false
  const { checker, program } = project
  const valueType = checker.getTypeOfSymbol(module)
  const exported = valueType && checker.getPropertyOfType(valueType, name)
  if (!exported) return false
  const source = module.declarations.find((declaration) => declaration.kind === SyntaxKind.SourceFile)
  if (!source) return true
  const file = program.getSourceFile(source.path)
  if (!file) return false

  /** @param {import('typescript/unstable/ast').Expression | undefined} specifier @param {string} imported @returns {boolean} */
  function isForwardedValue(specifier, imported) {
    const target = specifier && checker.getSymbolAtLocation(specifier)
    return !!target && isValueExport(project, target, imported, new Set([...ancestors, module.id]))
  }

  if (
    exported.declarations.some(
      (declaration) =>
        declaration.path === source.path &&
        declaration.kind !== SyntaxKind.ExportSpecifier &&
        declaration.kind !== SyntaxKind.NamespaceExport,
    )
  ) {
    return true
  }
  const forwards = file.statements.filter(isExportDeclaration)
  for (const { exportClause, isTypeOnly, moduleSpecifier } of forwards) {
    if (exportClause && isNamespaceExport(exportClause) && exportClause.name.text === name) return !isTypeOnly
    if (!exportClause || !isNamedExports(exportClause)) continue
    const specifier = exportClause.elements.find((specifier) => specifier.name.text === name)
    if (!specifier) continue
    if (isTypeOnly || specifier.isTypeOnly) return false
    return (
      !moduleSpecifier || isForwardedValue(moduleSpecifier, (specifier.propertyName ?? specifier.name).text)
    )
  }
  return forwards.some(
    ({ exportClause, isTypeOnly, moduleSpecifier }) =>
      !exportClause && !isTypeOnly && isForwardedValue(moduleSpecifier, name),
  )
}

/** @param {Project} project @param {Entrypoint} entrypoint */
function describeExports(project, entrypoint) {
  const { checker, program } = project
  const source = program.getSourceFile(entrypoint.path)
  const module = source && checker.getSymbolAtLocation(source)
  if (!module) throw new Error(`Cannot resolve the declaration module for ${entrypoint.name}`)

  return checker
    .getExportsOfModule(module)
    .map((exported) => {
      const symbol = exported.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
      if (symbol.declarations.length === 0)
        throw new Error(`Cannot resolve ${entrypoint.name} export ${exported.name}`)
      const declarations = symbol.declarations.map((handle) => {
        const node = handle.resolve(project)
        if (!node)
          throw new Error(`Cannot read the declaration for ${entrypoint.name} export ${exported.name}`)
        if (node.kind === SyntaxKind.VariableDeclaration) {
          const flags = node.parent.flags
          const modifier = flags & NodeFlags.Const ? 'const' : flags & NodeFlags.Let ? 'let' : 'var'
          return `${modifier} ${declarationText(node)};`
        }
        return declarationText(node)
      })
      const experimental = checker.getJsDocTagsOfSymbol(symbol).some(({ name }) => name === 'experimental')
      return {
        name: exported.name,
        kind: isValueExport(project, module, exported.name) ? 'value' : 'type',
        experimental,
        declarations,
        origins: [...new Set(symbol.declarations.map(({ path }) => path))],
      }
    })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

/** @param {string} [root] */
export function collectApi(root = ROOT) {
  const entrypoints = publishedEntrypoints(root)
  const scratch = mkdtempSync(join(tmpdir(), 'ketjs-api-'))
  const config = join(scratch, 'tsconfig.json')
  const api = new API({ cwd: root })
  try {
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          target: 'ESNext',
          types: [],
          noEmit: true,
          skipLibCheck: true,
        },
        files: entrypoints.map(({ path }) => path),
      }),
    )
    const project = api.updateSnapshot({ openProjects: [config] }).getProject(config)
    if (!project) throw new Error('TypeScript could not open the public declaration project')
    return entrypoints.map((entrypoint) => ({ ...entrypoint, exports: describeExports(project, entrypoint) }))
  } finally {
    api.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** @param {ReturnType<typeof collectApi>[number]} entrypoint */
function renderSnapshot({ name, exports }) {
  const sections = [`# ${name}\n# Generated by npm run api:snapshot:update.`]
  for (const entry of exports) {
    const status = entry.experimental ? ', experimental' : ''
    sections.push(`## ${entry.name} (${entry.kind}${status})\n${entry.declarations.join('\n')}`)
  }
  return `${sections.join('\n\n')}\n`
}

/** @param {string} [root] @param {boolean} [update] */
export function snapshotApi(root = ROOT, update = false) {
  const directory = join(root, SNAPSHOTS)
  const entrypoints = collectApi(root)
  const expectedFiles = new Set()
  const differences = []
  for (const entrypoint of entrypoints) {
    const path = join(directory, entrypoint.snapshot)
    expectedFiles.add(path)
    const expected = renderSnapshot(entrypoint)
    if (existsSync(path) && readFileSync(path, 'utf8') === expected) continue
    if (update) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, expected)
    } else {
      differences.push(
        `${entrypoint.name}: ${existsSync(path) ? 'changed' : 'missing'} snapshot at ${relative(root, path)}`,
      )
    }
  }

  if (existsSync(directory)) {
    for (const file of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      const path = join(file.parentPath, file.name)
      if (!file.isFile() || !file.name.endsWith(SUFFIX) || expectedFiles.has(path)) continue
      if (update) rmSync(path)
      else differences.push(`Obsolete snapshot at ${relative(root, path)}`)
    }
  }
  return { entrypoints, differences }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const mode = process.argv[2] ?? 'check'
    if (!['check', 'update'].includes(mode) || process.argv.length > 3) {
      throw new Error('Usage: node tools/api-snapshot.mjs [check|update]')
    }
    const { entrypoints, differences } = snapshotApi(ROOT, mode === 'update')
    if (differences.length > 0) {
      throw new Error(
        `${differences.join('\n')}\nRun npm run api:snapshot:update and inspect the resulting API diff.`,
      )
    }
    console.log(`${mode === 'update' ? 'Updated' : 'Checked'} ${entrypoints.length} public API snapshots`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
