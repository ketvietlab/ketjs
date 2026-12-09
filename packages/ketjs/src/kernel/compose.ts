// Composition: turn a set of modules into one manifest.
//
// The manifest is the single artifact the whole framework reads. It is the module
// contract, the database schema, the theme contract and the agent capability
// descriptor at once. Every field records which module contributed it — that
// provenance is what makes upgrade diffs and non-destructive migrations possible.

import { topoSort } from './graph.ts'
import { Diagnostics } from './errors.ts'
import { parseType } from './types.ts'
import { validateSchedule } from './schedule.ts'
import type { KetModule, Manifest, ComposedModel, ModulePermissionsDef } from '../types.ts'
import { ambiguousRoutes, parseRoutePattern } from './routes.ts'
import type { RoutePattern } from './routes.ts'
import { tableNameFor } from '../data/migrate.ts'
import { isLayerName } from '../theme/tokens.ts'
import { compilePermissionBundles } from './permissions.ts'
import { composeHttpBindings, FN_RETURNS } from './http-binding.ts'
import { composeCors } from './cors.ts'
import { bindHandlers } from './handlers.ts'
import { satisfies } from './semver.ts'
import { KETJS_VERSION } from './version.generated.ts'
import type { RoleTemplateDef } from '../types.ts'

const FIELD_KEYS = new Set(['type', 'personal', 'sensitive'])

type NormalizedField =
  | { ok: true; type: string; personal: boolean; sensitive: boolean }
  | { ok: false; code: string; reason: string }

/**
 * Accept both field forms.
 *
 * The vocabulary is closed: a key nobody knows is a build error rather than a flag
 * that silently does nothing, which is how a field ends up believed to be protected
 * when it is not.
 */
function normalizeField(declared: string | import('../types.ts').FieldDef): NormalizedField {
  if (typeof declared === 'string') {
    return { ok: true, type: declared, personal: false, sensitive: false }
  }
  if (declared === null || typeof declared !== 'object') {
    return { ok: false, code: 'E_BAD_FIELD', reason: 'a field is a type string or an object with a type' }
  }
  const unknown = Object.keys(declared).filter((k) => !FIELD_KEYS.has(k))
  if (unknown.length) {
    return {
      ok: false,
      code: 'E_BAD_FIELD',
      reason: `unknown field key(s) ${unknown.join(', ')} (accepted: ${[...FIELD_KEYS].join(', ')})`,
    }
  }
  if (typeof declared.type !== 'string') {
    return { ok: false, code: 'E_BAD_FIELD', reason: 'a field object needs a type string' }
  }
  for (const flag of ['personal', 'sensitive'] as const) {
    if (declared[flag] !== undefined && typeof declared[flag] !== 'boolean') {
      return { ok: false, code: 'E_BAD_FIELD', reason: `"${flag}" must be a boolean` }
    }
  }
  return {
    ok: true,
    type: declared.type,
    personal: declared.personal === true,
    sensitive: declared.sensitive === true,
  }
}

const qualify = (mod: string, name: string) => `${mod}.${name}`

// A field name is a property key everywhere a row travels. `__proto__` assigned to
// a plain object changes its prototype instead of adding a field, so the field
// silently vanished; the other two shadow what every object already has.
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const fieldNameProblem = (name: string): string | null =>
  !FIELD_NAME.test(name)
    ? 'must be letters, digits and underscores, starting with a letter or underscore'
    : RESERVED_FIELD_NAMES.has(name)
      ? 'is reserved by JavaScript objects'
      : null
// A function name is part of a URL (/_ket/fn/module.name) and of a permission key.
// Dots and hyphens may separate segments; spaces and other characters may not.
const FUNCTION_NAME = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/
const jointKey = (mod: string, name: string) => `${mod}:${name}`

export function compose(
  modules: KetModule[],
  opts: {
    requiredRegions?: string[]
    headless?: boolean
    requirePermissionCoverage?: boolean
    roleTemplates?: Record<string, RoleTemplateDef>
    modulePermissionDeclarations?: Record<string, ModulePermissionsDef>
    /** Scope rows by company. Off: every model is shared and requests carry no company. */
    companies?: boolean
  } = {},
): Manifest {
  const diag = new Diagnostics()
  const companies = opts.companies === true
  const order = topoSort(modules)
  const canSee = (m: KetModule, other: string) => m.name === other || m.depends.includes(other)

  // What an effect may name: the module itself, everything its depends reach
  // transitively, and the modules it declares optional. An effect is what the
  // runtime lets a handler touch, so it is held to the same graph a migration and
  // a permission inventory read, not only to the direct depends list.
  const present = new Map(order.map((m) => [m.name, m]))
  const closures = new Map<string, ReadonlySet<string>>()
  const closureOf = (m: KetModule): ReadonlySet<string> => {
    const known = closures.get(m.name)
    if (known) return known
    const seen = new Set([m.name])
    const pending = [...m.depends]
    while (pending.length) {
      const next = pending.pop() as string
      if (seen.has(next)) continue
      seen.add(next)
      pending.push(...(present.get(next)?.depends ?? []))
    }
    closures.set(m.name, seen)
    return seen
  }
  // A module object built without defineModule() has no optional list.
  const optionalOf = (m: KetModule): readonly string[] => m.optional ?? []
  const reaches = (m: KetModule, other: string) => closureOf(m).has(other) || optionalOf(m).includes(other)
  for (const m of order) {
    for (const name of optionalOf(m)) {
      if (typeof name === 'string' && name !== m.name && name.length) continue
      diag.add({
        code: 'E_OPTIONAL_MODULE',
        module: m.name,
        message: `module "${m.name}" declares optional ${JSON.stringify(name)}`,
        hint: 'name another module whose models or jobs this one uses when it is present',
      })
    }
  }

  /**
   * One read or write effect of a function or job. A model in a module that this
   * deployment includes must exist, so a misspelt effect fails. A module outside
   * the depends closure must be declared optional.
   */
  const checkModelEffect = (m: KetModule, kind: 'function' | 'job', key: string, effect: string): void => {
    const match = /^(read|write):(.+)$/.exec(effect)
    const target = match?.[2] ?? ''
    const model = match ? manifest.models[target] : undefined
    const owner = model?.owner ?? target.slice(0, Math.max(0, target.indexOf('.')))
    const code = kind === 'job' ? 'E_JOB_EFFECT' : 'E_FN_EFFECT'
    const outside = (message: string) =>
      diag.add({
        code: `${code}_NOT_DEPENDED`,
        module: m.name,
        message,
        hint: `add "${owner}" to depends, or to optional when the integration is soft`,
      })
    if (model) {
      if (!reaches(m, owner))
        outside(`${kind} "${key}" touches ${target} but neither depends on nor declares optional "${owner}"`)
      return
    }
    // An optional module this deployment does not include: nothing to reach.
    if (owner && !present.has(owner) && optionalOf(m).includes(owner)) return
    if (kind === 'function' && owner && !present.has(owner)) {
      outside(`function "${key}" touches ${target} in "${owner}", which this deployment does not include`)
      return
    }
    diag.add({
      code,
      module: m.name,
      message: `${kind} "${key}" declares unknown effect "${effect}"`,
      ...(present.has(owner) ? { hint: `"${owner}" has no model "${target}"` } : {}),
    })
  }

  const manifest: Manifest = {
    ket: KETJS_VERSION,
    order: order.map((m) => m.name),
    modules: {},
    models: {},
    menus: {},
    joints: {},
    fills: [],
    functions: {},
    permissions: {
      version: 1,
      digest: '',
      coverageRequired: false,
      modules: {},
      bundles: {},
      functions: {},
      exemptions: {},
      roleTemplates: {},
    },
    jobs: {},
    views: {},
    reports: {},
    regions: { required: [...(opts.requiredRegions ?? [])], provided: {} },
    islands: {},
    behaviors: {},
    sections: {},
    contentTypes: {},
    taxonomies: {},
    relations: {},
    tokens: {},
    assets: {},
    styles: [],
    routes: {},
    routePrefixes: {},
    patches: [],
    messages: {},
    companies,
  }

  for (const m of order) {
    for (const raw of m.reserves ?? []) {
      const prefix = raw.trim()
      if (!prefix.startsWith('/') || !prefix.endsWith('/') || prefix.includes('{')) {
        diag.add({
          code: 'E_ROUTE_PREFIX',
          module: m.name,
          message: `"${m.name}" reserves invalid route prefix "${raw}"`,
          hint: 'a reserved prefix is an absolute static path ending in /',
        })
        continue
      }
      const conflict = Object.entries(manifest.routePrefixes).find(
        ([other]) => prefix.startsWith(other) || other.startsWith(prefix),
      )
      if (conflict) {
        diag.add({
          code: 'E_ROUTE_PREFIX_CLASH',
          module: m.name,
          message: `"${m.name}" and "${conflict[1]}" reserve overlapping prefixes "${prefix}" and "${conflict[0]}"`,
          hint: 'one module must own the whole public namespace',
        })
        continue
      }
      manifest.routePrefixes[prefix] = m.name
    }
  }

  for (const m of order) {
    for (const [dependency, range] of Object.entries(m.compatible ?? {})) {
      if (!m.depends.includes(dependency)) {
        diag.add({
          code: 'E_MODULE_COMPATIBILITY_DEPENDENCY',
          module: m.name,
          message: `"${m.name}" declares compatibility with "${dependency}" without depending on it`,
          hint: `add "${dependency}" to depends`,
        })
        continue
      }
      const actual = order.find((candidate) => candidate.name === dependency)?.version
      const matches = actual === undefined ? false : satisfies(actual, range)
      if (matches === null) {
        diag.add({
          code: 'E_MODULE_COMPATIBILITY_RANGE',
          module: m.name,
          message: `"${m.name}" declares an unreadable range ${JSON.stringify(range)} for "${dependency}" (version ${actual})`,
          hint: 'write a version such as 1.2.3, 1.2, ^1.2.3 or ~1.2.3; the dependency version must be x.y.z',
        })
        continue
      }
      if (!matches) {
        diag.add({
          code: 'E_MODULE_VERSION_SKEW',
          module: m.name,
          message: `"${m.name}" requires "${dependency}" ${range}, but the deployment has ${actual ?? 'nothing'}`,
          hint: 'upgrade the extension and its contract owner together',
        })
      }
    }
  }

  for (const m of order) {
    manifest.modules[m.name] = {
      version: m.version,
      kind: m.kind,
      depends: [...m.depends],
      title: m.title,
      summary: m.summary,
      category: m.category,
    }
  }

  // --- the served surface -------------------------------------------------
  //
  // Assets, stylesheets and routes are composed for the same reason models are:
  // otherwise the deployment hand-assembles them, which means knowing another module's
  // file layout and going on serving it after that module leaves the composition.
  //
  // `order` is dependency order, so a module that extends another contributes its
  // stylesheet after it and can override it. That ordering is the point.
  for (const m of order) {
    if (m.assets) manifest.assets[m.name] = typeof m.assets === 'string' ? m.assets : m.assets.pathname
    for (const [index, entry] of m.styles.entries()) {
      const layered = typeof entry === 'object' && !(entry instanceof URL)
      const declared = layered ? entry.href : entry
      if (layered && !isLayerName(entry.layer)) {
        diag.add({
          code: 'E_STYLE_LAYER_NAME',
          module: m.name,
          message: `"${m.name}" imports stylesheet ${index} into ${JSON.stringify(entry.layer)}, which is not a CSS layer name`,
          hint: 'use a name such as "ui" or "ui.vendor", and list it in serve.cascadeLayers',
        })
        continue
      }
      const layer = layered ? { layer: entry.layer } : {}
      if (declared instanceof URL) {
        if (declared.protocol !== 'file:') {
          diag.add({
            code: 'E_STYLE_URL_PROTOCOL',
            module: m.name,
            message: `"${m.name}" declares non-file stylesheet "${declared.href}"`,
            hint: 'package styles must resolve to a local file URL so they ship with the deployment',
          })
          continue
        }
        const slash = declared.pathname.lastIndexOf('/')
        const file = declared.pathname.slice(slash + 1)
        const owner = `${m.name}.style-${index}`
        if (!file) {
          diag.add({
            code: 'E_STYLE_URL_FILE',
            module: m.name,
            message: `"${m.name}" declares stylesheet URL without a file name`,
            hint: 'resolve the package stylesheet file, not its directory',
          })
          continue
        }
        manifest.assets[owner] = declared.pathname.slice(0, slash)
        manifest.styles.push({ by: m.name, href: `/_ket/asset/${owner}/${file}`, ...layer })
        continue
      }
      if (!m.assets) {
        diag.add({
          code: 'E_STYLE_WITHOUT_ASSETS',
          module: m.name,
          message: `"${m.name}" declares style "${declared}" but no assets directory`,
          hint: 'string styles resolve against module assets; use a file URL for a package stylesheet',
        })
        continue
      }
      manifest.styles.push({ by: m.name, href: `/_ket/asset/${m.name}/${declared}`, ...layer })
    }
    for (const [path, make] of Object.entries(m.routes)) {
      let pattern: RoutePattern
      try {
        pattern = parseRoutePattern(path)
      } catch (error) {
        const e = error as { code?: string; message: string; hint?: string | null }
        diag.add({ code: e.code ?? 'E_ROUTE_PATTERN', module: m.name, message: e.message, hint: e.hint })
        continue
      }
      if (path.startsWith('/_ket/')) {
        diag.add({
          code: 'E_ROUTE_RESERVED',
          module: m.name,
          message: `"${m.name}" claims "${path}", which is reserved`,
          hint: '/_ket/ belongs to the framework: health, the agent descriptor, streams and assets',
        })
        continue
      }
      const reservation = Object.entries(manifest.routePrefixes).find(([prefix]) => path.startsWith(prefix))
      if (reservation) {
        const [prefix, owner] = reservation
        const contribution = typeof make === 'function' ? null : make.through
        const allowed = m.name === owner || (contribution === owner && m.depends.includes(owner))
        if (!allowed) {
          diag.add({
            code: 'E_ROUTE_RESERVED',
            module: m.name,
            message: `"${m.name}" claims "${path}", inside the prefix reserved by "${owner}"`,
            hint: `depend on "${owner}" and use its published route factory for "${prefix}"`,
          })
          continue
        }
      }
      const taken = manifest.routes[path]
      if (taken) {
        diag.add({
          code: 'E_ROUTE_CLASH',
          module: m.name,
          message: `both "${taken.by}" and "${m.name}" serve "${path}"`,
          hint: 'two modules cannot own one path — rename one, or have one fill a joint in the other',
        })
        continue
      }
      const ambiguous = Object.keys(manifest.routes).find((other) =>
        ambiguousRoutes(parseRoutePattern(other), pattern),
      )
      if (ambiguous) {
        const owner = manifest.routes[ambiguous]!.by
        diag.add({
          code: 'E_ROUTE_AMBIGUOUS',
          module: m.name,
          message: `routes "${ambiguous}" owned by "${owner}" and "${path}" owned by "${m.name}" can match the same path with equal priority`,
          hint: 'make one route more specific, or let one module own both paths',
        })
        continue
      }
      let cors: Manifest['routes'][string]['cors']
      if (typeof make !== 'function' && make.cors !== undefined) {
        try {
          cors = composeCors(make.cors, path, make.binding?.method)
        } catch (error) {
          const e = error as { code: string; message: string }
          diag.add({ code: e.code, module: m.name, message: e.message })
          continue
        }
      }
      manifest.routes[path] =
        typeof make === 'function'
          ? { by: m.name, anonymous: false, make }
          : {
              by: m.name,
              anonymous: make.anonymous === true,
              ...(make.through ? { through: make.through } : {}),
              ...(make.contract ? { contract: make.contract } : {}),
              ...(cors === undefined ? {} : { cors }),
              make: make.handler,
            }
    }
  }

  // --- models -------------------------------------------------------------
  const physicalTables = new Map<string, string>()
  for (const m of order) {
    for (const [modelName, def] of Object.entries(m.models)) {
      const key = qualify(m.name, modelName)
      const physicalTable = tableNameFor(key)
      const existingPhysicalModel = physicalTables.get(physicalTable)
      if (existingPhysicalModel && existingPhysicalModel !== key) {
        diag.add({
          code: 'E_TABLE_NAME_COLLISION',
          module: m.name,
          message: `models "${existingPhysicalModel}" and "${key}" both map to table "${physicalTable}"`,
          hint: 'rename one model or module so every composed model has a unique physical table',
        })
      } else {
        physicalTables.set(physicalTable, key)
      }
      if (manifest.models[key]) {
        diag.add({
          code: 'E_MODEL_DUPLICATE',
          module: m.name,
          message: `model "${key}" is already defined`,
          hint: 'rename it, or extend the existing one via `extend`',
        })
        continue
      }
      // Without companies every model is shared and saying so is optional. With
      // them there is no default, because the safe-looking one is the one that leaks.
      if (!def.scope && companies) {
        diag.add({
          code: 'E_MODEL_NO_SCOPE',
          module: m.name,
          message: `model "${key}" does not declare a scope`,
          hint: "this deployment scopes by company, so every model must say 'shared', 'company' or 'company+branch' — there is no default, because the safe-looking one is the one that leaks",
        })
        continue
      }
      const scope = def.scope ?? 'shared'
      if (!['shared', 'company', 'company+branch'].includes(scope)) {
        diag.add({
          code: 'E_MODEL_BAD_SCOPE',
          module: m.name,
          message: `model "${key}" has unknown scope "${scope}"`,
        })
        continue
      }
      if (scope !== 'shared' && !companies) {
        diag.add({
          code: 'E_COMPANIES_DISABLED',
          module: m.name,
          message: `model "${key}" is scoped '${scope}', but the deployment does not scope by company`,
          hint: "set companies: true on the deployment, or make the model 'shared'",
        })
        continue
      }

      const fields: ComposedModel['fields'] = {}
      // The scope columns are added by the composer, never by the module: a module
      // that spelled them itself could spell them differently, and the filter would
      // silently stop matching.
      if (scope !== 'shared') fields['companyId'] = { base: 'text', optional: false, by: '(scope)' }
      if (scope === 'company+branch') fields['branchId'] = { base: 'text', optional: false, by: '(scope)' }
      if (def.timestamps) {
        fields['createdAt'] = { base: 'datetime', optional: true, by: '(timestamps)' }
        fields['updatedAt'] = { base: 'datetime', optional: true, by: '(timestamps)' }
      }
      for (const [fname, declared] of Object.entries(def.fields ?? {})) {
        const problem = fieldNameProblem(fname)
        if (problem) {
          diag.add({
            code: 'E_FIELD_NAME',
            module: m.name,
            message: `${key}: field name "${fname}" ${problem}`,
          })
          continue
        }
        // The scope column is the company boundary. Declared by the module it would
        // replace the composer's (and could be optional), so the filter's column and
        // the model's could disagree.
        if (
          (scope !== 'shared' && fname === 'companyId') ||
          (scope === 'company+branch' && fname === 'branchId')
        ) {
          diag.add({
            code: 'E_SCOPE_FIELD_RESERVED',
            module: m.name,
            message: `${key}.${fname} is supplied by scope: '${scope}'`,
            hint: 'remove the field; a scoped model gets its tenant columns from the composer',
          })
          continue
        }
        if (def.timestamps && (fname === 'createdAt' || fname === 'updatedAt')) {
          diag.add({
            code: 'E_TIMESTAMP_FIELD_RESERVED',
            module: m.name,
            message: `${key}.${fname} is supplied by timestamps: true`,
            hint: `remove the explicit field or disable timestamps`,
          })
          continue
        }
        // A field is a type string, or an object when it has more to say. The two
        // forms compose to the same thing, so nothing downstream learns the difference.
        const spec = normalizeField(declared)
        if (!spec.ok) {
          diag.add({ code: spec.code, module: m.name, message: `${key}.${fname}: ${spec.reason}` })
          continue
        }
        const tspec = spec.type
        const t = parseType(tspec)
        if (!t.ok) {
          diag.add({ code: 'E_BAD_TYPE', module: m.name, message: `${key}.${fname}: ${t.reason}` })
          continue
        }
        if (t.base === 'ref' && t.target === key && !t.optional) {
          diag.add({
            code: 'E_SELF_REF_REQUIRED',
            module: m.name,
            message: `field "${key}.${fname}" is a required reference to its own model`,
            hint: `the first row could never satisfy it — write "${tspec}?"`,
          })
          continue
        }
        fields[fname] = {
          base: t.base,
          optional: t.optional,
          target: t.target,
          by: m.name,
          ...(spec.personal ? { personal: true } : {}),
          ...(spec.sensitive ? { sensitive: true } : {}),
        }
      }
      const indexes: ComposedModel['indexes'] = {}
      for (const [indexName, index] of Object.entries(def.indexes ?? {})) {
        if (!/^[a-z][a-z0-9_]*$/.test(indexName)) {
          diag.add({
            code: 'E_INDEX_NAME',
            module: m.name,
            message: `${key} index name ${JSON.stringify(indexName)} must be lowercase snake_case`,
          })
          continue
        }
        if (!index.fields.length) {
          diag.add({ code: 'E_INDEX_EMPTY', module: m.name, message: `${key}.${indexName} has no fields` })
          continue
        }
        const unknown = index.fields.filter((field) => !fields[field])
        if (unknown.length) {
          diag.add({
            code: 'E_INDEX_UNKNOWN_FIELD',
            module: m.name,
            message: `${key}.${indexName} references unknown field(s): ${unknown.join(', ')}`,
          })
          continue
        }
        if (new Set(index.fields).size !== index.fields.length) {
          diag.add({
            code: 'E_INDEX_DUPLICATE_FIELD',
            module: m.name,
            message: `${key}.${indexName} repeats a field`,
          })
          continue
        }
        indexes[indexName] = { fields: [...index.fields], unique: index.unique === true, by: m.name }
      }
      manifest.models[key] = {
        owner: m.name,
        scope,
        timestamps: def.timestamps === true,
        append: def.append === true,
        fields,
        indexes,
      }
    }
  }

  // --- model extension: the core of the lego pillar ------------------------
  for (const m of order) {
    for (const [target, addl] of Object.entries(m.extend)) {
      const model = manifest.models[target]
      if (!model) {
        diag.add({
          code: 'E_EXTEND_UNKNOWN_MODEL',
          module: m.name,
          message: `cannot extend "${target}" - no such model`,
          hint: `known models: ${Object.keys(manifest.models).join(', ') || '(none)'}`,
        })
        continue
      }
      if (!canSee(m, model.owner)) {
        diag.add({
          code: 'E_EXTEND_NOT_DEPENDED',
          module: m.name,
          message: `extends "${target}" but does not depend on "${model.owner}"`,
          hint: `add "${model.owner}" to ${m.name}.depends`,
        })
        continue
      }
      for (const [fname, declared] of Object.entries(addl)) {
        // Checked ahead of the collision below so the message names the real cause:
        // these columns are the isolation boundary, not a name somebody took first.
        if (fname === 'companyId' || fname === 'branchId') {
          diag.add({
            code: 'E_SCOPE_FIELD_RESERVED',
            module: m.name,
            message: `"${target}.${fname}" is managed by the model's scope and cannot be extended`,
            hint: 'the scope columns are the company boundary — a module able to redefine them would be able to move rows across it',
          })
          continue
        }
        const problem = fieldNameProblem(fname)
        if (problem) {
          diag.add({
            code: 'E_FIELD_NAME',
            module: m.name,
            message: `${target}: field name "${fname}" ${problem}`,
          })
          continue
        }
        const existing = Object.hasOwn(model.fields, fname) ? model.fields[fname] : undefined
        if (existing) {
          diag.add({
            code: 'E_FIELD_COLLISION',
            module: m.name,
            message: `field "${target}.${fname}" already contributed by "${existing.by}"`,
            hint: `pick a distinct name, e.g. "${m.name}_${fname}"`,
          })
          continue
        }
        // Extension takes both field forms too. A bridge is exactly the module that
        // adds a phone number to somebody else's partner, so it is exactly the module
        // that has to be able to say the column is personal data.
        const spec = normalizeField(declared)
        if (!spec.ok) {
          diag.add({ code: spec.code, module: m.name, message: `${target}.${fname}: ${spec.reason}` })
          continue
        }
        const tspec = spec.type
        const t = parseType(tspec)
        if (!t.ok) {
          diag.add({ code: 'E_BAD_TYPE', module: m.name, message: `${target}.${fname}: ${t.reason}` })
          continue
        }
        // A field added to somebody else's model must be optional: rows already
        // exist and have no value for it. This is enforced, not documented.
        if (!t.optional && t.base !== 'json') {
          diag.add({
            code: 'E_EXTEND_REQUIRES_OPTIONAL',
            module: m.name,
            message: `field "${target}.${fname}" added to another module's model must be optional`,
            hint: `write "${tspec}?" - existing rows have no value for it`,
          })
          continue
        }
        model.fields[fname] = {
          base: t.base,
          optional: t.optional,
          target: t.target,
          by: m.name,
          ...(spec.personal ? { personal: true } : {}),
          ...(spec.sensitive ? { sensitive: true } : {}),
        }
      }
    }
  }

  // --- relations -----------------------------------------------------------
  //
  // Checked against the models that exist and the key the relation travels on, so a
  // typo is a build error rather than a query that quietly returns nothing. Reaching
  // another module follows the same rule as extending it: only what you depend on.
  for (const m of order) {
    for (const [modelKey, rels] of Object.entries(m.relations)) {
      const model = manifest.models[modelKey]
      if (!model) {
        diag.add({
          code: 'E_RELATION_UNKNOWN_MODEL',
          module: m.name,
          message: `relation declared on "${modelKey}", which is not a model`,
        })
        continue
      }
      if (!canSee(m, model.owner)) {
        diag.add({
          code: 'E_RELATION_NOT_DEPENDED',
          module: m.name,
          message: `declares a relation on "${modelKey}" but does not depend on "${model.owner}"`,
          hint: `add "${model.owner}" to ${m.name}.depends`,
        })
        continue
      }
      for (const [name, def] of Object.entries(rels)) {
        const kind = 'belongsTo' in def ? 'belongsTo' : 'hasMany'
        const target = 'belongsTo' in def ? def.belongsTo : def.hasMany
        const targetModel = manifest.models[target]
        if (!targetModel) {
          diag.add({
            code: 'E_RELATION_UNKNOWN_TARGET',
            module: m.name,
            message: `relation "${modelKey}.${name}" points at "${target}", which is not a model`,
            hint: `known models: ${Object.keys(manifest.models).join(', ')}`,
          })
          continue
        }
        if (!canSee(m, targetModel.owner)) {
          diag.add({
            code: 'E_RELATION_NOT_DEPENDED',
            module: m.name,
            message: `relation "${modelKey}.${name}" reaches "${target}" but "${m.name}" does not depend on "${targetModel.owner}"`,
          })
          continue
        }
        // The key lives on whichever side carries the foreign id: the model itself
        // for belongsTo, the far side for hasMany.
        const holderKey = kind === 'belongsTo' ? modelKey : target
        const holder = kind === 'belongsTo' ? model : targetModel
        if (!holder.fields[def.by]) {
          diag.add({
            code: 'E_RELATION_NO_KEY',
            module: m.name,
            message: `relation "${modelKey}.${name}" travels on "${holderKey}.${def.by}", which does not exist`,
            hint: `fields on ${holderKey}: ${Object.keys(holder.fields).join(', ')}`,
          })
          continue
        }
        // Crossing the company boundary through a relation would be a leak the
        // scope check never sees, because the child query is built from parent ids.
        if (model.scope !== 'shared' && targetModel.scope === 'shared') {
          /* narrowing: fine */
        } else if (model.scope === 'shared' && targetModel.scope !== 'shared') {
          diag.add({
            code: 'E_RELATION_WIDENS_SCOPE',
            module: m.name,
            message: `relation "${modelKey}.${name}" reaches company-scoped "${target}" from shared "${modelKey}"`,
            hint: 'a shared row would expose rows of every company through it — put the relation on the scoped side',
          })
          continue
        }
        ;(manifest.relations[modelKey] ??= {})[name] = { kind, target, by: def.by, declaredBy: m.name }
      }
    }
  }

  // --- navigation ----------------------------------------------------------
  //
  // Ids are global and chosen by the module, the way a joint key is: a second
  // module claiming one is a build error naming both, rather than one of them
  // quietly winning. Parenting onto somebody else's entry needs the same declared
  // dependency filling their joint would.
  for (const m of order) {
    for (const [id, def] of Object.entries(m.menus)) {
      const taken = manifest.menus[id]
      if (taken) {
        diag.add({
          code: 'E_MENU_DUPLICATE',
          module: m.name,
          message: `both "${taken.by}" and "${m.name}" declare menu "${id}"`,
          hint: 'menu ids are global — prefix yours with the module name',
        })
        continue
      }
      manifest.menus[id] = { ...def, by: m.name }
    }
  }
  for (const [id, def] of Object.entries(manifest.menus)) {
    if (def.parent !== undefined) {
      const parent = manifest.menus[def.parent]
      if (!parent) {
        diag.add({
          code: 'E_MENU_UNKNOWN_PARENT',
          module: def.by,
          message: `menu "${id}" hangs under "${def.parent}", which nothing declares`,
          hint: `declared menus: ${Object.keys(manifest.menus).join(', ') || '(none)'}`,
        })
        continue
      }
      const owner = manifest.modules[def.by]
      if (
        parent.by !== def.by &&
        !canSee({ name: def.by, depends: owner?.depends ?? [] } as never, parent.by)
      ) {
        diag.add({
          code: 'E_MENU_NOT_DEPENDED',
          module: def.by,
          message: `menu "${id}" hangs under "${def.parent}", owned by "${parent.by}", which "${def.by}" does not depend on`,
          hint: `add "${parent.by}" to ${def.by}.depends`,
        })
      }
    }
  }
  // A parent chain that returns to where it started has no root, so buildMenu()
  // would render none of it and nobody would be told why.
  const inCycle = new Set<string>()
  for (const id of Object.keys(manifest.menus)) {
    const path: string[] = []
    let at: string | undefined = id
    while (at !== undefined && manifest.menus[at] && !path.includes(at) && !inCycle.has(at)) {
      path.push(at)
      at = manifest.menus[at]?.parent
    }
    if (at === undefined || !path.includes(at)) continue
    const cycle = path.slice(path.indexOf(at))
    for (const member of cycle) inCycle.add(member)
    diag.add({
      code: 'E_MENU_CYCLE',
      module: manifest.menus[at]?.by ?? null,
      message: `menus hang under each other in a cycle: ${[...cycle, at].join(' -> ')}`,
      hint: 'one entry of the cycle must hang under a root menu or have no parent',
    })
  }

  // --- joints (published extension points) and fills -----------------------
  for (const m of order) {
    for (const [name, def] of Object.entries(m.joints)) {
      manifest.joints[jointKey(m.name, name)] = {
        owner: m.name,
        props: def.props ?? {},
        multiple: def.multiple !== false,
        omittedBy: [],
      }
    }
  }
  for (const m of order) {
    for (const [key, value] of Object.entries(m.fills)) {
      const joint = manifest.joints[key]
      if (!joint) {
        const near = Object.keys(manifest.joints).filter((k) => k.split(':')[1] === key.split(':')[1])
        diag.add({
          code: 'E_FILL_UNKNOWN_JOINT',
          module: m.name,
          message: `fills joint "${key}", which no composed module publishes`,
          hint: near.length
            ? `did you mean "${near[0]}"?`
            : `published joints: ${Object.keys(manifest.joints).join(', ') || '(none)'}`,
        })
        continue
      }
      if (!canSee(m, joint.owner)) {
        diag.add({
          code: 'E_FILL_NOT_DEPENDED',
          module: m.name,
          message: `fills "${key}" but does not depend on "${joint.owner}"`,
          hint: `add "${joint.owner}" to ${m.name}.depends`,
        })
        continue
      }
      manifest.fills.push({ joint: key, by: m.name, template: value })
    }
  }
  for (const [key, joint] of Object.entries(manifest.joints)) {
    if (joint.multiple) continue
    const fillers = manifest.fills.filter((fill) => fill.joint === key).map((fill) => fill.by)
    if (fillers.length > 1) {
      diag.add({
        code: 'E_JOINT_CARDINALITY',
        module: joint.owner,
        message: `joint "${key}" accepts one fill but ${fillers.length} modules fill it`,
        hint: `fillers: ${fillers.join(', ')}; set multiple:true or keep one contributor`,
      })
    }
  }
  // Omissions travel the same road as fills: a declared joint, and a declared
  // dependency on whoever published it.
  for (const m of order) {
    for (const key of m.omits) {
      const joint = manifest.joints[key]
      if (!joint) {
        diag.add({
          code: 'E_OMIT_UNKNOWN_JOINT',
          module: m.name,
          message: `omits joint "${key}", which no composed module publishes`,
          hint: `published joints: ${Object.keys(manifest.joints).join(', ') || '(none)'}`,
        })
        continue
      }
      if (!canSee(m, joint.owner)) {
        diag.add({
          code: 'E_OMIT_NOT_DEPENDED',
          module: m.name,
          message: `omits "${key}" but does not depend on "${joint.owner}"`,
          hint: `add "${joint.owner}" to ${m.name}.depends`,
        })
        continue
      }
      joint.omittedBy.push(m.name)
    }
  }
  // An omitted joint that somebody else fills is a fill nobody will ever see. It
  // is not an error — the two modules may be deliberate — but it is exactly the
  // kind of thing that gets discovered six months later, so it is recorded where
  // `ket check` and the upgrade diff will show it.
  for (const [key, joint] of Object.entries(manifest.joints)) {
    if (!joint.omittedBy.length) continue
    const fillers = manifest.fills.filter((f) => f.joint === key).map((f) => f.by)
    if (fillers.length) {
      manifest.patches.push({
        by: joint.omittedBy.join(', '),
        target: key,
        reason: `omitted, so fills from ${fillers.join(', ')} will not render`,
      })
    }
  }

  // --- server functions ----------------------------------------------------
  for (const m of order) {
    for (const [fname, def] of Object.entries(m.functions)) {
      if (!FUNCTION_NAME.test(fname)) {
        diag.add({
          code: 'E_FUNCTION_NAME',
          module: m.name,
          message: `invalid function name ${JSON.stringify(fname)}`,
          hint: 'use letters, digits, "_" and "-", with "." between segments',
        })
        continue
      }
      if (def.transactional && (def.idempotent !== true || def.dryRun === true)) {
        diag.add({
          code: 'E_FUNCTION_TRANSACTION',
          module: m.name,
          message: `transactional function "${qualify(m.name, fname)}" requires idempotent: true and cannot enable dry runs`,
        })
      }
      if (def.exposure !== undefined && def.exposure !== 'http' && def.exposure !== 'internal') {
        diag.add({
          code: 'E_FUNCTION_EXPOSURE',
          module: m.name,
          message: `function "${qualify(m.name, fname)}" has unknown exposure "${String(def.exposure)}"`,
          hint: 'use "http" or "internal"',
        })
      }
      if (def.provision === true && def.exposure !== 'internal') {
        diag.add({
          code: 'E_PROVISION_EXPOSED',
          module: m.name,
          message: `provision function "${qualify(m.name, fname)}" must be internal`,
          hint: 'set exposure: "internal" so bootstrap credentials never have a generic endpoint',
        })
      }
      if (def.returns !== undefined && !FN_RETURNS.has(def.returns)) {
        diag.add({
          code: 'E_FUNCTION_RETURNS',
          module: m.name,
          message: `function "${qualify(m.name, fname)}" has unknown returns "${String(def.returns)}"`,
          hint: 'use "one", "optional", "many" or "none"',
        })
      } else if (def.returns === 'none' && Object.keys(def.output ?? {}).length) {
        diag.add({
          code: 'E_FUNCTION_RETURNS',
          module: m.name,
          message: `function "${qualify(m.name, fname)}" declares output fields but returns "none"`,
          hint: 'drop the output fields, or say how many rows it returns',
        })
      }
      for (const effect of def.effects ?? [])
        if (effect.startsWith('read:') || effect.startsWith('write:'))
          checkModelEffect(m, 'function', qualify(m.name, fname), effect)
      manifest.functions[qualify(m.name, fname)] = {
        by: m.name,
        input: def.input ?? {},
        output: def.output ?? {},
        // Only when declared: a manifest written before `returns` existed stays byte-identical.
        ...(def.returns !== undefined ? { returns: def.returns } : {}),
        effects: [...(def.effects ?? [])],
        crossCompany: def.crossCompany === true,
        anonymous: def.anonymous === true,
        exposure: def.exposure ?? 'http',
        provision: def.provision === true,
        idempotent: def.idempotent === true,
        ...(def.transactional === true ? { transactional: true as const } : {}),
        dryRun: def.transactional ? false : def.dryRun === true,
        agent: def.agent === true,
      }
    }
  }

  manifest.permissions = compilePermissionBundles(order, manifest, {
    requireCoverage: opts.requirePermissionCoverage,
    roleTemplates: opts.roleTemplates,
    moduleDeclarations: opts.modulePermissionDeclarations,
  })

  // --- printable reports ---------------------------------------------------
  for (const m of order) {
    for (const [name, def] of Object.entries(m.reports ?? {})) {
      const id = qualify(m.name, name)
      if (!/^[a-z][a-zA-Z0-9_]*$/.test(name)) {
        diag.add({ code: 'E_REPORT_NAME', module: m.name, message: `invalid report name "${name}"` })
        continue
      }
      if (!manifest.models[def.target]) {
        diag.add({
          code: 'E_REPORT_UNKNOWN_MODEL',
          module: m.name,
          message: `report "${id}" targets unknown model "${def.target}"`,
        })
        continue
      }
      const source = manifest.functions[def.source]
      if (!source) {
        diag.add({
          code: 'E_REPORT_UNKNOWN_SOURCE',
          module: m.name,
          message: `report "${id}" uses unknown function "${def.source}"`,
        })
        continue
      }
      if (source.effects.some((effect) => effect.startsWith('write:') || effect.startsWith('enqueue:'))) {
        diag.add({
          code: 'E_REPORT_SOURCE_WRITES',
          module: m.name,
          message: `report "${id}" source "${def.source}" is not read-only`,
        })
        continue
      }
      if (!def.template.trim()) {
        diag.add({
          code: 'E_REPORT_TEMPLATE_EMPTY',
          module: m.name,
          message: `report "${id}" has no template`,
        })
        continue
      }
      manifest.reports[id] = { ...def, by: m.name, id }
    }
  }

  // --- background jobs -----------------------------------------------------
  //
  // Jobs run later and often on another process, but they touch the same data.
  // Their contract is therefore composed and checked as strictly as a function's
  // rather than being left as an import-time registry only the worker can see.
  for (const m of order) {
    for (const [name, def] of Object.entries(m.jobs)) {
      const key = qualify(m.name, name)
      if (!/^[a-z][a-zA-Z0-9_]*$/.test(name)) {
        diag.add({ code: 'E_JOB_NAME', module: m.name, message: `invalid job name "${name}"` })
        continue
      }
      const queue = def.queue ?? 'default'
      if (!/^[a-z][a-z0-9_-]*$/.test(queue)) {
        diag.add({
          code: 'E_JOB_QUEUE',
          module: m.name,
          message: `job "${key}" has invalid queue "${queue}"`,
          hint: 'use lowercase letters, digits, underscore or dash',
        })
        continue
      }
      if (def.idempotent !== true) {
        diag.add({
          code: 'E_JOB_NOT_IDEMPOTENT',
          module: m.name,
          message: `job "${key}" must declare idempotent: true`,
          hint: 'workers provide at-least-once delivery, so a crashed job may run again',
        })
        continue
      }
      const maxAttempts = def.maxAttempts ?? 20
      const timeoutMs = def.timeoutMs ?? 300_000
      if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
        diag.add({ code: 'E_JOB_ATTEMPTS', module: m.name, message: `job "${key}" needs maxAttempts >= 1` })
        continue
      }
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
        diag.add({ code: 'E_JOB_TIMEOUT', module: m.name, message: `job "${key}" needs timeoutMs >= 1` })
        continue
      }
      for (const [input, spec] of Object.entries(def.input ?? {})) {
        const parsed = parseType(spec)
        if (!parsed.ok)
          diag.add({ code: 'E_BAD_TYPE', module: m.name, message: `${key} input ${input}: ${parsed.reason}` })
      }
      if (def.schedule) {
        try {
          validateSchedule(def.schedule)
        } catch (error) {
          diag.add({
            code: 'E_BAD_SCHEDULE',
            module: m.name,
            message: `job "${key}": ${(error as Error).message}`,
            hint: (error as { hint?: string | null }).hint ?? null,
          })
          continue
        }
        // Nobody is there to supply arguments to a schedule, so a required input is
        // a job that can only ever fail validation at three in the morning.
        const required = Object.entries(def.input ?? {})
          .filter(([, spec]) => {
            const parsed = parseType(spec)
            return parsed.ok && !parsed.optional
          })
          .map(([name]) => name)
        if (required.length) {
          diag.add({
            code: 'E_SCHEDULED_JOB_INPUT',
            module: m.name,
            message: `scheduled job "${key}" requires input ${required.join(', ')}`,
            hint: 'a schedule enqueues no arguments — make them optional, or drop the schedule',
          })
          continue
        }
      }
      for (const effect of def.effects ?? []) {
        // Enqueue targets are validated after every job has been collected, so a
        // producer may refer to a job contributed later in dependency order.
        if (effect.startsWith('enqueue')) continue
        if (
          effect === 'storage:read' ||
          effect === 'storage:write' ||
          effect === 'storage:remove' ||
          effect === 'transport:send'
        )
          continue
        checkModelEffect(m, 'job', key, effect)
      }
      manifest.jobs[key] = {
        by: m.name,
        queue,
        input: { ...(def.input ?? {}) },
        effects: [...(def.effects ?? [])],
        crossCompany: def.crossCompany === true,
        idempotent: true,
        maxAttempts,
        timeoutMs,
        ...(def.schedule ? { schedule: def.schedule } : {}),
      }
    }
  }

  // Enqueue is a first-class effect. Moving a write to another process must not
  // let the producer bypass the operation boundary: both functions and jobs must
  // name the exact background operation they are allowed to schedule.
  for (const m of order) {
    const producers: Array<{ kind: 'function' | 'job'; key: string; effects: string[] }> = [
      ...Object.entries(m.functions).map(([name, def]) => ({
        kind: 'function' as const,
        key: qualify(m.name, name),
        effects: def.effects ?? [],
      })),
      ...Object.entries(m.jobs).map(([name, def]) => ({
        kind: 'job' as const,
        key: qualify(m.name, name),
        effects: def.effects ?? [],
      })),
    ]
    for (const producer of producers) {
      for (const effect of producer.effects) {
        if (!effect.startsWith('enqueue')) continue
        const match = /^enqueue:(.+)$/.exec(effect)
        const target = match ? manifest.jobs[match[1] as string] : null
        const owner = (match?.[1] ?? '').slice(0, (match?.[1] ?? '').indexOf('.'))
        // A job of an optional module this deployment does not include.
        if (match && !target && !present.has(owner) && optionalOf(m).includes(owner)) continue
        if (!match || !target) {
          diag.add({
            code: producer.kind === 'job' ? 'E_JOB_EFFECT' : 'E_FN_EFFECT',
            module: m.name,
            message: `${producer.kind} "${producer.key}" declares unknown effect "${effect}"`,
          })
          continue
        }
        if (!reaches(m, target.by)) {
          diag.add({
            code: producer.kind === 'job' ? 'E_JOB_EFFECT_NOT_DEPENDED' : 'E_FN_EFFECT_NOT_DEPENDED',
            module: m.name,
            message: `${producer.kind} "${producer.key}" enqueues ${match[1]} but does not depend on "${target.by}"`,
          })
        }
      }
    }
  }

  // A gate on a function that does not exist. Checked here rather than with the
  // rest of navigation, because the functions it names are only collected above.
  //
  // Which of two things it is depends on whether the module is here. If it is and
  // the function is not, somebody mistyped, and hiding the entry would hide the
  // mistake — that is a build error. If the module is absent, the entry is gated on
  // something this deployment simply does not ship, which is a soft dependency and
  // exactly what a gate is for: buildMenu drops it and nobody is told off.
  for (const [id, def] of Object.entries(manifest.menus)) {
    if (def.needs === undefined || manifest.functions[def.needs]) continue
    const owner = def.needs.split('.')[0]!
    if (!manifest.modules[owner]) continue
    diag.add({
      code: 'E_MENU_UNKNOWN_FUNCTION',
      module: def.by,
      message: `menu "${id}" needs "${def.needs}", which "${owner}" does not declare`,
      hint: 'the entry is hidden from anyone who may not call it, so the name has to exist',
    })
  }

  for (const [id, def] of Object.entries(manifest.menus)) {
    if (def.needs && !manifest.functions[def.needs]) continue
    for (const key of def.requires ?? []) {
      if (!manifest.functions[key])
        diag.add({
          code: 'E_MENU_UNKNOWN_FUNCTION',
          module: def.by,
          message: `menu "${id}" requires unknown function "${key}"`,
          hint: 'declare only the reads and lookups required to render this screen',
        })
    }
  }

  // --- view models: the only data surface a theme may read -----------------
  for (const m of order) {
    for (const [vname, def] of Object.entries(m.views)) {
      const key = qualify(m.name, vname)
      const model = manifest.models[def.of]
      if (!model) {
        diag.add({
          code: 'E_VIEW_UNKNOWN_MODEL',
          module: m.name,
          message: `view "${key}" projects unknown model "${def.of}"`,
        })
        continue
      }
      const missing = (def.fields ?? []).filter((f) => !model.fields[f])
      if (missing.length) {
        diag.add({
          code: 'E_VIEW_UNKNOWN_FIELD',
          module: m.name,
          message: `view "${key}" exposes field(s) not on ${def.of}: ${missing.join(', ')}`,
          hint: `available: ${Object.keys(model.fields).join(', ')}`,
        })
        continue
      }
      // A view is what a theme receives. A sensitive field must never leave the
      // system, and a view is the one declaration that would hand it to a template.
      const sensitive = (def.fields ?? []).filter((f) => model.fields[f]?.sensitive)
      if (sensitive.length) {
        diag.add({
          code: 'E_VIEW_SENSITIVE_FIELD',
          module: m.name,
          message: `view "${key}" exposes sensitive field(s) of ${def.of}: ${sensitive.join(', ')}`,
          hint: 'a sensitive field never reaches presentation; derive a non-sensitive field if a template needs one',
        })
        continue
      }
      if (!closureOf(m).has(model.owner)) {
        diag.add({
          code: 'E_VIEW_NOT_DEPENDED',
          module: m.name,
          message: `view "${key}" projects ${def.of} but "${m.name}" does not depend on "${model.owner}"`,
          hint: `add "${model.owner}" to depends; a module publishes views only over models it builds on`,
        })
        continue
      }
      manifest.views[key] = { of: def.of, fields: [...(def.fields ?? [])], by: m.name }
    }
  }

  // Joint and island props use the scalar vocabulary or a declared view-model key.
  // Views are composed first so a contract may name one regardless of module order.
  const validContractType = (spec: unknown): spec is string => {
    if (typeof spec !== 'string') return false
    if (parseType(spec).ok) return true
    const view = spec.endsWith('?') ? spec.slice(0, -1) : spec
    return manifest.views[view] !== undefined
  }
  for (const [key, joint] of Object.entries(manifest.joints)) {
    for (const [name, spec] of Object.entries(joint.props)) {
      if (!validContractType(spec)) {
        diag.add({
          code: 'E_JOINT_PROP_TYPE',
          module: joint.owner,
          message: `joint "${key}" prop "${name}" has unknown type "${spec}"`,
          hint: 'use a scalar type or a composed view-model key',
        })
      }
    }
  }

  // --- browser behaviours --------------------------------------------------
  for (const m of order) {
    for (const [name, def] of Object.entries(m.behaviors)) {
      const existing = manifest.behaviors[name]
      if (existing) {
        diag.add({
          code: 'E_BEHAVIOR_DUPLICATE',
          module: m.name,
          message: `browser behavior "${name}" is already provided by "${existing.by}"`,
        })
        continue
      }
      if (!def || typeof def !== 'object' || typeof def.client !== 'string' || !def.client) {
        diag.add({
          code: 'E_BEHAVIOR_SHAPE',
          module: m.name,
          message: `browser behavior "${name}" needs a non-empty client module`,
        })
        continue
      }
      if (!m.assets) {
        diag.add({
          code: 'E_BEHAVIOR_WITHOUT_ASSETS',
          module: m.name,
          message: `browser behavior "${name}" declares "${def.client}" but "${m.name}" has no assets directory`,
        })
        continue
      }
      if (
        def.client.startsWith('/') ||
        def.client.includes('\\') ||
        def.client.includes('?') ||
        def.client.includes('#') ||
        def.client.split('/').includes('..')
      ) {
        diag.add({
          code: 'E_BEHAVIOR_CLIENT_PATH',
          module: m.name,
          message: `browser behavior "${name}" client path must stay inside the module assets directory`,
        })
        continue
      }
      if (def.when !== undefined && (typeof def.when !== 'string' || !def.when.trim())) {
        diag.add({
          code: 'E_BEHAVIOR_SELECTOR',
          module: m.name,
          message: `browser behavior "${name}" when must be a non-empty selector`,
        })
        continue
      }
      manifest.behaviors[name] = {
        by: m.name,
        client: {
          src: `/_ket/asset/${m.name}/${def.client}`,
          export: def.export ?? 'default',
        },
        ...(def.when === undefined ? {} : { when: def.when }),
      }
    }
  }

  // --- islands -------------------------------------------------------------
  for (const m of order) {
    for (const [name, def] of Object.entries(m.islands)) {
      const existing = manifest.islands[name]
      if (existing) {
        diag.add({
          code: 'E_ISLAND_DUPLICATE',
          module: m.name,
          message: `island "${name}" is already provided by "${existing.by}"`,
        })
        continue
      }
      if (!def || typeof def !== 'object' || typeof def.view !== 'function') {
        diag.add({
          code: 'E_ISLAND_SHAPE',
          module: m.name,
          message: `island "${name}" needs a view factory`,
          hint: 'declare { view: props => () => html`...`, props, client? }',
        })
        continue
      }
      for (const [prop, spec] of Object.entries(def.props ?? {})) {
        if (!validContractType(spec)) {
          diag.add({
            code: 'E_ISLAND_PROP_TYPE',
            module: m.name,
            message: `island "${name}" prop "${prop}" has unknown type "${spec}"`,
            hint: 'use a scalar type or a composed view-model key',
          })
        }
      }
      if (def.key !== undefined && !Array.isArray(def.key)) {
        diag.add({
          code: 'E_ISLAND_KEY',
          module: m.name,
          message: `island "${name}" key must be an array of required scalar prop names`,
        })
      } else if (Array.isArray(def.key)) {
        if (new Set(def.key).size !== def.key.length) {
          diag.add({ code: 'E_ISLAND_KEY', module: m.name, message: `island "${name}" repeats a key prop` })
        }
        for (const field of def.key) {
          const spec = def.props?.[field]
          const parsed = spec === undefined ? null : parseType(spec)
          if (!parsed?.ok || parsed.optional || parsed.base === 'json') {
            diag.add({
              code: 'E_ISLAND_KEY',
              module: m.name,
              message: `island "${name}" key prop "${field}" must be a declared, required scalar`,
            })
          }
        }
      }
      const client = def.client
      if (client !== undefined && (typeof client !== 'string' || client.length === 0)) {
        diag.add({
          code: 'E_ISLAND_CLIENT',
          module: m.name,
          message: `island "${name}" client must be a non-empty relative path`,
        })
      }
      if (typeof client === 'string' && client && !m.assets) {
        diag.add({
          code: 'E_ISLAND_CLIENT_WITHOUT_ASSETS',
          module: m.name,
          message: `island "${name}" declares client module "${client}" but "${m.name}" has no assets directory`,
          hint: 'declare module assets and place the prebuilt browser module inside it',
        })
      }
      if (
        typeof client === 'string' &&
        client &&
        (client.startsWith('/') ||
          client.includes('\\') ||
          client.includes('?') ||
          client.includes('#') ||
          client.split('/').includes('..'))
      ) {
        diag.add({
          code: 'E_ISLAND_CLIENT_PATH',
          module: m.name,
          message: `island "${name}" client path must stay inside the module assets directory`,
        })
      }
      manifest.islands[name] = {
        by: m.name,
        props: { ...(def.props ?? {}) },
        ...(def.key === undefined ? {} : { key: [...def.key] }),
        ...(typeof client === 'string' && client
          ? {
              client: {
                src: `/_ket/asset/${m.name}/${client}`,
                export: def.export ?? 'default',
              },
            }
          : {}),
      }
    }
  }

  // --- sections: placeable by data, so their settings must be declared -------
  for (const m of order) {
    for (const [name, def] of Object.entries(m.sections)) {
      const existing = manifest.sections[name]
      if (existing) {
        diag.add({
          code: 'E_SECTION_DUPLICATE',
          module: m.name,
          message: `section "${name}" is already provided by "${existing.by}"`,
        })
        continue
      }
      if (def.resolve !== undefined) {
        const resolver = manifest.functions[def.resolve]
        if (!resolver) {
          diag.add({
            code: 'E_SECTION_UNKNOWN_RESOLVER',
            module: m.name,
            message: `section "${name}" resolves its data with unknown function "${def.resolve}"`,
          })
          continue
        }
        // A public page is served to anyone, so what it calls must be callable by anyone and
        // must not change anything by being looked at.
        if (
          !resolver.anonymous ||
          resolver.effects.some((effect) => effect.startsWith('write:') || effect.startsWith('enqueue:'))
        ) {
          diag.add({
            code: 'E_SECTION_RESOLVER_UNSAFE',
            module: m.name,
            message: `section "${name}" resolver "${def.resolve}" must be anonymous and read-only`,
          })
          continue
        }
      }
      manifest.sections[name] = { ...def, by: m.name }
    }
  }

  // --- CMS content registry --------------------------------------------------
  // Local names are qualified exactly like models and views. A module may point
  // at another module's type or taxonomy only when it depends on that module.
  const registryRef = (m: KetModule, name: string): string =>
    name.includes('.') ? name : qualify(m.name, name)
  for (const m of order) {
    for (const [name, def] of Object.entries(m.contentTypes ?? {})) {
      const key = qualify(m.name, name)
      const fields: Record<string, string> = {}
      for (const [field, type] of Object.entries(def.fields ?? {})) {
        const parsed = parseType(type)
        if (!parsed.ok) {
          diag.add({
            code: 'E_CONTENT_FIELD_TYPE',
            module: m.name,
            message: `${key}.${field}: ${parsed.reason}`,
          })
          continue
        }
        fields[field] = type
      }
      if (def.detailPath && !def.detailPath.includes('{slug}')) {
        diag.add({
          code: 'E_CONTENT_DETAIL_PATH',
          module: m.name,
          message: `content type "${key}" detailPath must contain {slug}`,
        })
      }
      manifest.contentTypes[key] = {
        ...def,
        by: m.name,
        fields,
        taxonomies: (def.taxonomies ?? []).map((ref) => registryRef(m, ref)),
      }
    }
    for (const [name, def] of Object.entries(m.taxonomies ?? {})) {
      const key = qualify(m.name, name)
      manifest.taxonomies[key] = {
        ...def,
        by: m.name,
        hierarchical: def.hierarchical === true,
        contentTypes: def.contentTypes.map((ref) => registryRef(m, ref)),
      }
    }
  }
  for (const [key, type] of Object.entries(manifest.contentTypes)) {
    for (const taxonomy of type.taxonomies) {
      const target = manifest.taxonomies[taxonomy]
      if (!target) {
        diag.add({
          code: 'E_CONTENT_TAXONOMY_MISSING',
          module: type.by,
          message: `content type "${key}" references unknown taxonomy "${taxonomy}"`,
        })
        continue
      }
      if (!canSee(order.find((m) => m.name === type.by)!, target.by))
        diag.add({
          code: 'E_CONTENT_TAXONOMY_DEPENDENCY',
          module: type.by,
          message: `content type "${key}" reaches taxonomy "${taxonomy}" without depending on "${target.by}"`,
        })
    }
  }
  for (const [key, taxonomy] of Object.entries(manifest.taxonomies)) {
    for (const contentType of taxonomy.contentTypes) {
      const target = manifest.contentTypes[contentType]
      if (!target) {
        diag.add({
          code: 'E_TAXONOMY_CONTENT_MISSING',
          module: taxonomy.by,
          message: `taxonomy "${key}" references unknown content type "${contentType}"`,
        })
        continue
      }
      if (!canSee(order.find((m) => m.name === taxonomy.by)!, target.by))
        diag.add({
          code: 'E_TAXONOMY_CONTENT_DEPENDENCY',
          module: taxonomy.by,
          message: `taxonomy "${key}" reaches content type "${contentType}" without depending on "${target.by}"`,
        })
    }
  }

  // --- theme <-> deployment region contract --------------------------------
  for (const m of order) {
    for (const r of m.provides) (manifest.regions.provided[r] ??= []).push(m.name)
    for (const name of Object.keys(m.templates)) {
      const list = (manifest.regions.provided[name] ??= [])
      if (!list.includes(m.name)) list.push(m.name)
    }
    for (const r of m.requires) if (!manifest.regions.required.includes(r)) manifest.regions.required.push(r)
  }
  // A headless deployment renders nothing, so the region contract does not apply to it.
  // Requirements are still recorded, so adding a theme later checks them.
  for (const r of opts.headless ? [] : manifest.regions.required) {
    if (!manifest.regions.provided[r]) {
      diag.add({
        code: 'E_REGION_MISSING',
        message: `region "${r}" is required but no installed theme provides it`,
        hint: `add a template named "${r}" to your theme, or drop the requirement`,
      })
    }
  }

  // --- messages: prefixed by module, so two modules may both own a "title" ---
  for (const m of order) {
    for (const [locale, catalog] of Object.entries(m.messages)) {
      const target = (manifest.messages![locale] ??= {})
      for (const [key, message] of Object.entries(catalog)) target[`${m.name}.${key}`] = message
    }
  }

  // --- tokens: later modules layer over earlier ones ------------------------
  //
  // Layering is the point when one module builds on another, and a theme overriding
  // modules is what a theme is for. Two unrelated modules giving one token different
  // values is neither: the winner is whichever the dependency sort put last.
  const tokenSetBy: Record<string, KetModule> = {}
  for (const m of order) {
    if (m.kind !== 'theme') {
      for (const [name, value] of Object.entries(m.tokens ?? {})) {
        const previous = tokenSetBy[name]
        if (previous && previous.tokens[name] !== value && !closureOf(m).has(previous.name))
          diag.warn({
            code: 'E_TOKEN_CONFLICT',
            module: m.name,
            message: `"${previous.name}" and "${m.name}" both set token "${name}" (${String(previous.tokens[name])} and ${String(value)}) and neither depends on the other; "${m.name}" wins by composition order only`,
            hint: 'leave the token to one module or to the theme, or make one module depend on the other',
          })
        tokenSetBy[name] = m
      }
    }
    Object.assign(manifest.tokens, m.tokens)
  }

  // --- HTTP bindings: last, because they read functions, routes and messages ---
  composeHttpBindings(order, manifest, diag)

  diag.throwIfAny()
  manifest.diagnostics = diag.warnings
  bindHandlers(manifest, order)
  return manifest
}
