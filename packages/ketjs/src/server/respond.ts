// What a route is allowed to return.
//
// The problem this closes: `body` used to be a `string`, so a value that had been
// through the escaper and a value someone concatenated by hand were the same type.
// Nothing could tell them apart — not the compiler, not a reviewer skimming a diff.
// The document shell was concatenation for exactly that reason: it was allowed.
//
// So RouteResult is branded. The brand is a type-only symbol, erased at runtime,
// which means the shape is unforgeable in TypeScript without saying so: a route
// cannot return `{ body: '<div>' + name }` because that object is not a
// RouteResult. The only ways to make one are below, and the only one that accepts
// a string is `raw`, which is one word to grep for and one word to argue about in
// review. `bytes` and `streamed` carry octets rather than a string, and they refuse
// markup content types so that the same claim holds for them.

import { renderToString, html, when, each } from '@ketvietlab/ketjs-view'
import type { TemplateResult } from '@ketvietlab/ketjs-view'
import type { IncomingMessage } from 'node:http'
import { isLayerName, layerOrderCss } from '../theme/tokens.ts'
import type { WebSocketSession } from './websocket.ts'

/** Markup that has been through the escaper. The only thing that may become HTML. */
export type Html = TemplateResult
export type ResponseBody = string | Uint8Array | AsyncIterable<Uint8Array>
export const NAVIGATION_HEADER = 'x-ket-navigation'
export const NAVIGATION_VERSION = 'fragment-v1'
export const NAVIGATION_TYPE = 'text/vnd.ket.fragments+html'

declare const RESPONSE: unique symbol
export type RouteResult = {
  status?: number
  type?: string
  body: ResponseBody
  /** Extra response headers. A cookie is the reason this exists. */
  headers?: Record<string, string>
  /** Set only by websocket(): the HTTP layer upgrades instead of answering. */
  readonly webSocket?: WebSocketSession
  readonly [RESPONSE]: true
}

const made = (body: ResponseBody, type: string, status?: number): RouteResult =>
  ({ body, type, ...(status === undefined ? {} : { status }) }) as RouteResult

/**
 * A whole document. `<!doctype html>` is a constant rather than a hole, which is
 * why it can be prepended: there is nothing to escape in it.
 */
export function page(o: { body: Html; status?: number }): RouteResult {
  return made('<!doctype html>' + renderToString(o.body), 'text/html', o.status)
}

/** A fragment: no doctype, for a partial response or an island. */
export function fragment(body: Html, o: { status?: number; type?: string } = {}): RouteResult {
  return made(renderToString(body), o.type ?? 'text/html', o.status)
}

/** Whether this browser asks for the progressive-navigation representation. */
export function isNavigationRequest(req: Pick<IncomingMessage, 'headers'>): boolean {
  return req.headers[NAVIGATION_HEADER] === NAVIGATION_VERSION
}

/**
 * Serve either the full document or only its named, replaceable slot bodies.
 * Thunks are deliberate: an island outside the selected representation is never
 * constructed merely to be thrown away by the browser.
 */
export function navigablePage(
  req: Pick<IncomingMessage, 'headers'>,
  o: {
    title: string
    document: () => Html
    slots: Record<string, () => Html>
    status?: number
  },
): RouteResult {
  const vary = { vary: 'X-Ket-Navigation' }
  if (!isNavigationRequest(req)) return withHeaders(page({ body: o.document(), status: o.status }), vary)

  const entries = Object.entries(o.slots)
  for (const [name] of entries) {
    if (!/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(name))
      throw new TypeError(`navigation slot "${name}" must be a lowercase dotted name`)
  }
  const body = html`<ket-fragments data-title=${o.title}>${each(
    entries,
    ([name]) => name,
    ([name, render]) => html`<template data-ket-slot=${name}>${render()}</template>`,
  )}</ket-fragments>`
  return withHeaders(made(renderToString(body), NAVIGATION_TYPE, o.status), vary)
}

export function json(value: unknown, o: { status?: number } = {}): RouteResult {
  return made(JSON.stringify(value, null, 2), 'application/json', o.status)
}

/**
 * Content types a browser renders as an active document: HTML, XHTML, SVG, and
 * every XML type, because an XML document may carry an XHTML or SVG namespace
 * and run its scripts. Only raw() and the escaper's helpers may produce them.
 */
const MARKUP_TYPE =
  /^\s*(?:text\/html|text\/xml|text\/xsl|application\/xml|application\/xslt\+xml|[a-z0-9.!#$&^_-]+\/[a-z0-9.!#$&^_-]+\+xml)\s*(?:;|$)/i

/** Whether a content type is rendered by a browser as markup. */
export const isMarkupType = (type: string): boolean => MARKUP_TYPE.test(type)

/** Plain text in any non-markup type; raw() remains the one word to grep for markup. */
export function text(body: string, o: { type?: string; status?: number } = {}): RouteResult {
  const type = o.type ?? 'text/plain'
  if (isMarkupType(type)) throw new Error(`text() will not serve "${type}"; use raw() if markup is intended`)
  return made(body, type, o.status)
}

/** Octets are not markup, and these two keep it that way; raw() remains the one word to grep for. */
const octets = (type: string): string => {
  if (isMarkupType(type))
    throw new Error(`bytes()/streamed() will not serve "${type}"; use raw() if markup is intended`)
  return type
}

/** Binary data already resident in memory. Unlike raw(), it can never become HTML by accident. */
export function bytes(body: Uint8Array, o: { type: string; status?: number }): RouteResult {
  return made(body, octets(o.type), o.status)
}

/** A backpressure-aware binary response; the HTTP layer consumes it chunk by chunk. */
export function streamed(body: AsyncIterable<Uint8Array>, o: { type: string; status?: number }): RouteResult {
  return made(body, octets(o.type), o.status)
}

/**
 * Upgrade this request to a WebSocket.
 *
 * Returned from a route like any other answer, so whatever ran before the route —
 * the module's sign-in check, the rate limit, the handler's own authentication —
 * has already said yes by the time the socket opens. A plain request to the same
 * route is answered 426, which is what it is: the right place, the wrong protocol.
 */
export function websocket(session: WebSocketSession): RouteResult {
  return {
    ...made('this route speaks websocket', 'text/plain', 426),
    headers: { upgrade: 'websocket', 'sec-websocket-version': '13' },
    webSocket: session,
  } as RouteResult
}

/**
 * The escape hatch, deliberately named so a search finds every use.
 *
 * Reach for it when the bytes did not come from the escaper and cannot: a sitemap
 * assembled by a library, a cached response, markup from a source you have already
 * decided to trust. Never for a value that came from a request.
 */
export function raw(body: string, o: { type?: string; status?: number } = {}): RouteResult {
  return made(body, o.type ?? 'text/html', o.status)
}

/**
 * Add headers to a response without rebuilding it, and without spreading — a
 * spread would produce a plain object that only looks like a RouteResult, which
 * is exactly the hole the brand exists to close.
 */
export function withHeaders(result: RouteResult, headers: Record<string, string>): RouteResult {
  // A header must not turn a response that was refused markup into markup: that
  // would make bytes(), streamed() and text() a second raw() nobody greps for.
  for (const [name, value] of Object.entries(headers)) {
    if (
      name.toLowerCase() === 'content-type' &&
      isMarkupType(value) &&
      !isMarkupType(result.type ?? 'text/html')
    )
      throw new Error(`withHeaders() will not change a ${result.type} response into "${value}"; use raw()`)
  }
  return { ...result, headers: { ...result.headers, ...headers } } as RouteResult
}

/**
 * The cascade order, declared before the first stylesheet can define a layer.
 *
 * `@layer a, b, c;` is what fixes the order; where the layers are then written no
 * longer matters. Without it the order is first-appearance across whatever
 * stylesheets happened to load, so `ket.theme` could outrank `ket.app` purely
 * because a theme's file came second — and `ket.user`, the layer that is supposed
 * to have the last word, had no guarantee at all. It was documented in three
 * places and emitted in none.
 */
// Written out rather than interpolated: a string hole inside <style> is escaped
// text, which is right for data and wrong for a stylesheet. The literal is kept
// honest by a test against LAYER_ORDER_CSS.
const layerOrder = html`<style>@layer ket.reset, ket.theme, ket.app, ket.user;</style>`

// A stylesheet the framework writes is a static part of a template instead, which
// renders as written. Only text that cannot end the <style> element gets here.
const styleElement = (css: string): Html => {
  const markup = `<style>${css}</style>`
  return html(Object.assign([markup], { raw: [markup] }) as TemplateStringsArray)
}

// One entry per configured order, and a deployment configures one, so the cache
// stays as small as the orders a process boots with. checkLayerOrder only lets CSS
// layer names through.
const layerOrders = new Map<string, Html>()
const layerOrderOf = (layers: readonly string[] | undefined): Html => {
  if (!layers) return layerOrder
  const css = layerOrderCss(layers)
  let made = layerOrders.get(css)
  if (!made) layerOrders.set(css, (made = styleElement(css)))
  return made
}

/**
 * A stylesheet imported into a named cascade layer, for CSS written without
 * layers. A <link> cannot name a layer; `@import … layer()` can, and keeps the
 * stylesheet where the head puts it. The URL is a CSS string with every character
 * that could end the string or the element escaped.
 */
export function layeredStylesheet(href: string, layer: string): Html {
  if (!isLayerName(layer)) throw new Error(`cascade layer ${JSON.stringify(layer)} is not a CSS layer name`)
  const url = href.replace(/["\\<>\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)
  return styleElement(`@import url("${url}") layer(${layer});`)
}

/**
 * The document every screen sits in, as markup rather than as a string.
 *
 * `lang` reaches the first attribute on the page, which is where i18n starts and
 * where the old concatenated shell put whatever the query string said.
 */
export function document(o: {
  lang: string
  title?: string
  head?: Html
  body: Html
  /** The host's cascade layer order (see checkLayerOrder); the published order when absent. */
  layers?: readonly string[]
}): Html {
  return html`<html lang=${o.lang}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${when(
    o.title !== undefined,
    () => html`<title>${o.title}</title>`,
  )}${layerOrderOf(o.layers)}${o.head ?? ''}</head><body>${o.body}</body></html>`
}
