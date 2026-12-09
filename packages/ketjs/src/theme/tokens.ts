// Theme tokens become CSS custom properties inside an explicit cascade layer, so
// override order is a declared contract rather than a specificity accident:
//   ket.reset < ket.theme < ket.app < ket.user
// Native CSS only — no preprocessor, no CSS-in-JS, nothing to install.

export const LAYER_ORDER = ['ket.reset', 'ket.theme', 'ket.app', 'ket.user'] as const

/**
 * The statement that fixes the order, for the document to emit before the first
 * stylesheet loads. `@layer a, b, c;` establishes precedence on its own; where the
 * layers are then written no longer matters.
 */
export const LAYER_ORDER_CSS = `@layer ${LAYER_ORDER.join(', ')};`

// A CSS layer name, dotted or not. Nothing a stylesheet could read as a second
// statement, and nothing markup could end on.
const LAYER_NAME = /^[A-Za-z_][A-Za-z0-9_-]*(?:\.[A-Za-z_][A-Za-z0-9_-]*)*$/

export const isLayerName = (value: unknown): value is string =>
  typeof value === 'string' && LAYER_NAME.test(value)

// `a.b.c` sits inside `a.b`, which sits inside `a`.
const enclosing = (name: string): string[] => {
  const parts = name.split('.')
  return parts.map((_, i) => parts.slice(0, i + 1).join('.'))
}

/**
 * A host's cascade layer order, checked.
 *
 * A UI library that writes into layers of its own (`ui.reset`, `vendor`, …)
 * declares them after the framework's statement, so every one of them outranks
 * theme and site tokens, and an unlayered stylesheet outranks every layer there
 * is. The host fixes both by declaring one order that names the library's layers
 * too. Names may be flat (`ui-vendor`) or dotted (`ui`, `ui.reset`).
 *
 * A dotted name is a sublayer: `ui.reset` sits inside `ui`, and `ui` takes one
 * place in the order — where it first appears. So the entries of one parent must
 * be written together. `ui.reset, ket.reset, ui.theme` reads like interleaving and
 * is not: it places all of `ui` under all of `ket`, and is refused rather than
 * left to mean something other than what it says.
 *
 * The framework's four stay, in their published order: theme tokens are written
 * into `ket.theme`, site tokens into `ket.app`, and `ket.user` keeps the last word
 * over `ket.app`.
 */
export function checkLayerOrder(order: readonly string[] = LAYER_ORDER): readonly string[] {
  const seen = new Set<string>()
  const groups = new Map<string, { first: number; last: number; count: number }>()
  order.forEach((name, index) => {
    if (!isLayerName(name)) throw new Error(`cascade layer ${JSON.stringify(name)} is not a CSS layer name`)
    if (seen.has(name)) throw new Error(`cascade layer "${name}" is declared twice`)
    seen.add(name)
    for (const parent of enclosing(name)) {
      const group = groups.get(parent)
      if (group) {
        group.last = index
        group.count++
      } else groups.set(parent, { first: index, last: index, count: 1 })
    }
  })
  for (const [parent, group] of groups) {
    if (group.last - group.first + 1 === group.count) continue
    const between = order.slice(group.first, group.last + 1).find((name) => !enclosing(name).includes(parent))
    throw new Error(
      `cascade layer "${parent}" is split by "${between}": dotted names are sublayers, so every layer inside "${parent}" takes the place "${parent}" first appears; write them together`,
    )
  }
  const framework = order.filter((name) => (LAYER_ORDER as readonly string[]).includes(name))
  if (framework.join() !== LAYER_ORDER.join())
    throw new Error(
      `cascade layer order must contain ${LAYER_ORDER.join(', ')} in that order; got ${framework.join(', ') || 'none of them'}`,
    )
  return Object.freeze([...order])
}

/** The `@layer` statement for an order; the published order when none is given. */
export const layerOrderCss = (order: readonly string[] = LAYER_ORDER): string =>
  `@layer ${checkLayerOrder(order).join(', ')};`

/**
 * A custom-property value that cannot leave the declaration it is in.
 *
 * Theme tokens are written by whoever wrote the theme, so this never mattered
 * for them. Site tokens are typed into a form, and `}` alone would end the
 * rule and hand the rest of the page to the person typing.
 */
const CSS_VALUE = /^[\w\s#.,%()/+*-]{0,200}$/

export const isTokenValue = (value: unknown): value is string =>
  typeof value === 'string' && CSS_VALUE.test(value)

/**
 * The tokens of a record that are safe to render, and nothing else.
 *
 * Silently dropping a bad value would be worse than refusing it, so the caller
 * gets both halves and decides: the writer refuses, the reader renders what is
 * left rather than serving a broken stylesheet over an old bad value.
 */
export const partitionTokens = (
  tokens: Record<string, unknown>,
): { safe: Record<string, string>; rejected: string[] } => {
  const safe: Record<string, string> = {}
  const rejected: string[] = []
  for (const [key, value] of Object.entries(tokens)) {
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(key) || !isTokenValue(value)) rejected.push(key)
    else safe[key] = value
  }
  return { safe, rejected }
}

export function tokensToCss(
  tokens: Record<string, string>,
  layer: (typeof LAYER_ORDER)[number] = 'ket.theme',
  order: readonly string[] = LAYER_ORDER,
): string {
  const decls = Object.entries(tokens)
    .map(([k, v]) => `  --ket-${k.replace(/[^a-zA-Z0-9-]/g, '-')}: ${v};`)
    .join('\n')
  return `${layerOrderCss(order)}\n\n@layer ${layer} {\n  :root {\n${decls}\n  }\n}\n`
}

export function scopedCss(section: string, css: string): string {
  return `@layer ket.theme {\n  @scope ([data-ket-section="${section}"]) {\n${css}\n  }\n}\n`
}
