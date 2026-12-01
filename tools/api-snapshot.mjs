import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getLeadingCommentRanges,
  getTrailingCommentRanges,
  NodeFlags,
  SyntaxKind,
} from 'typescript/unstable/ast'
import {
  isExportDeclaration,
  isIdentifier,
  isImportTypeNode,
  isLiteralTypeNode,
  isNamedExports,
  isNamespaceExport,
  isPropertyAccessExpression,
  isQualifiedName,
  isStringLiteral,
} from 'typescript/unstable/ast/is'
import { API, SymbolFlags } from 'typescript/unstable/sync'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SNAPSHOTS = 'api-snapshots'
const SUFFIX = '.api.txt'

/** @typedef {{ name: string, path: string, snapshot: string, packageRoot: string }} Entrypoint */
/** @typedef {{ name: string, private?: boolean, exports?: Record<string, { types?: string }>, types?: string }} Manifest */
/** @typedef {import('typescript/unstable/ast').Node} Node */
/** @typedef {import('typescript/unstable/sync').Project} Project */
/** @typedef {import('typescript/unstable/sync').Symbol} Symbol */
/** @typedef {import('typescript/unstable/sync').NodeHandle} NodeHandle */

const REFERENCE_DECLARATIONS = new Set([
  SyntaxKind.ClassDeclaration,
  SyntaxKind.EnumDeclaration,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.ModuleDeclaration,
  SyntaxKind.SourceFile,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.VariableDeclaration,
])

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
      return { name, path, snapshot, packageRoot }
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

/** @param {Node} node */
function signatureText(node) {
  if (node.kind === SyntaxKind.VariableDeclaration) {
    const flags = node.parent.flags
    const modifier = flags & NodeFlags.Const ? 'const' : flags & NodeFlags.Let ? 'let' : 'var'
    return `${modifier} ${declarationText(node)};`
  }
  return declarationText(node)
}

/** @param {Project} project @param {Symbol} symbol */
function resolveAlias(project, symbol) {
  return symbol.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(symbol) : symbol
}

/** @param {Project} project @param {Node} declaration */
function referencedSymbols(project, declaration) {
  /** @type {Node[]} */
  const references = []
  /** @param {Node} node */
  function visit(node) {
    if (isIdentifier(node)) references.push(node)
    if (isStringLiteral(node) && isLiteralTypeNode(node.parent) && isImportTypeNode(node.parent.parent)) {
      if (!node.parent.parent.qualifier) references.push(node)
    }
    node.forEachChild(visit)
  }
  visit(declaration)

  return project.checker.getSymbolAtLocation(references).flatMap((reference, index) => {
    if (!reference) return []
    const symbol = resolveAlias(project, reference)
    if (
      declaration.kind === SyntaxKind.SourceFile &&
      symbol.declarations.every(({ path }) => path === declaration.getSourceFile().path)
    ) {
      return []
    }
    const node = references[index]
    const parent = node.parent
    // For a qualified access, the member is resolved separately. Capture a whole module only when
    // the signature refers to the module itself.
    if (
      symbol.declarations.some(({ kind }) => kind === SyntaxKind.SourceFile) &&
      ((isQualifiedName(parent) && parent.left === node) ||
        (isPropertyAccessExpression(parent) && parent.expression === node))
    ) {
      return []
    }
    return [symbol]
  })
}

/** @param {Project} project @param {Entrypoint} entrypoint @param {(path: NodeHandle['path']) => string | undefined} workspacePath */
function describeEntrypoint(project, entrypoint, workspacePath) {
  const { checker, program } = project
  const source = program.getSourceFile(entrypoint.path)
  const module = source && checker.getSymbolAtLocation(source)
  if (!module) throw new Error(`Cannot resolve the declaration module for ${entrypoint.name}`)

  const publicSymbols = checker.getExportsOfModule(module).map((exported) => ({
    exported,
    symbol: resolveAlias(project, exported),
  }))
  const visited = new Set(publicSymbols.map(({ symbol }) => symbol.id))
  /** @type {Node[]} */
  const pending = []
  /** @param {NodeHandle} handle */
  function readDeclaration(handle) {
    const node = handle.resolve(project)
    if (!node) throw new Error(`Cannot read a declaration for ${entrypoint.name} in ${handle.path}`)
    if (workspacePath(handle.path)) pending.push(node)
    return signatureText(node)
  }

  const exports = publicSymbols
    .map(({ exported, symbol }) => {
      if (symbol.declarations.length === 0)
        throw new Error(`Cannot resolve ${entrypoint.name} export ${exported.name}`)
      const experimental = checker.getJsDocTagsOfSymbol(symbol).some(({ name }) => name === 'experimental')
      return {
        name: exported.name,
        kind: isValueExport(project, module, exported.name) ? 'value' : 'type',
        experimental,
        declarations: symbol.declarations.map(readDeclaration),
        origins: [...new Set(symbol.declarations.map(({ path }) => path))],
      }
    })
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))

  const references = []
  for (const node of pending) {
    for (const symbol of referencedSymbols(project, node)) {
      if (visited.has(symbol.id)) continue
      visited.add(symbol.id)
      const handles = symbol.declarations.flatMap((handle) => {
        const path = REFERENCE_DECLARATIONS.has(handle.kind) && workspacePath(handle.path)
        return path ? [{ handle, path }] : []
      })
      if (handles.length === 0) continue
      const paths = [...new Set(handles.map(({ path }) => path))].sort()
      const label = handles.every(({ handle }) => handle.kind === SyntaxKind.SourceFile)
        ? paths.join(', ')
        : `${paths.join(', ')} — ${symbol.name}`
      references.push(`### ${label}\n${handles.map(({ handle }) => readDeclaration(handle)).join('\n')}`)
    }
  }
  return { ...entrypoint, exports, references: references.sort() }
}

/** @param {string} [root] */
export function collectApi(root = ROOT) {
  root = resolve(root)
  const entrypoints = publishedEntrypoints(root)
  const packagePrefixes = [...new Set(entrypoints.map(({ packageRoot }) => `${packageRoot}${sep}`))]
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
    const { program } = project
    /** @param {NodeHandle['path']} path */
    function workspacePath(path) {
      // Node handles use the compiler's case-normalized keys, which can differ from disk paths.
      const fileName = program.getSourceFile(path)?.fileName
      if (!fileName) return
      const filePath = resolve(fileName)
      const prefix = packagePrefixes.find((packagePrefix) => filePath.startsWith(packagePrefix))
      if (!prefix || filePath.slice(prefix.length).split(sep).includes('node_modules')) return
      return relative(root, fileName).split(sep).join('/')
    }
    return entrypoints.map((entrypoint) => describeEntrypoint(project, entrypoint, workspacePath))
  } finally {
    api.close()
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** @param {ReturnType<typeof collectApi>[number]} entrypoint */
function renderSnapshot({ name, exports, references }) {
  const sections = [`# ${name}\n# Generated by npm run api:snapshot:update.`]
  for (const entry of exports) {
    const status = entry.experimental ? ', experimental' : ''
    sections.push(`## ${entry.name} (${entry.kind}${status})\n${entry.declarations.join('\n')}`)
  }
  if (references.length > 0) sections.push('# Referenced workspace declarations', ...references)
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
