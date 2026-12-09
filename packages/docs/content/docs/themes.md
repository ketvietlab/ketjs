---
title: Themes and KTL
description: Build KetJS themes with KTL templates, browser JavaScript, styles, tokens, regions, joints, sections, and islands.
group: ketjs-view and KTL
order: 7
---

Themes can use **JavaScript in the browser** for menus, carousels, lightboxes and other interactions.
A theme's presentation can combine KTL markup, styles and browser modules. Trusted application views
use `ketjs-view` and TSX; KTL renders server-side markup from the data and rendering contracts supplied
by the application.

The KTL expression grammar and browser JavaScript are separate execution boundaries. KTL expressions
remain data-only on the server; that does not prohibit a theme from shipping browser JavaScript.
Browser code owns its DOM effects, while server functions retain validation, permissions and tenant
isolation.

## Define a theme

```ts
// File: src/themes/paper/index.ts
import { defineTheme } from '@ketvietlab/ketjs'
import { loadTemplates } from '@ketvietlab/ketjs/theme'

export const paper = defineTheme({
  name: 'theme_paper',
  version: '1.0.0',
  depends: ['website'],
  title: 'Paper',
  templates: loadTemplates(new URL('./templates/', import.meta.url)),
  tokens: {
    'color-background': '#ffffff',
    'color-foreground': '#172033',
    'radius-control': '4px',
  },
  assets: new URL('./assets/', import.meta.url),
  styles: ['paper.css'],
})
```

Themes are selected in `DeploymentSpec` like other modules. `defineTheme()` accepts templates,
assets and styles; it rejects models, model extensions, server functions, jobs, routes, islands and
registered `behaviors`. The last two are module-owned runtime registrations, not a ban on JavaScript
files in a theme's assets. A theme can place an island provided by a normal module.

## Browser JavaScript

Put a theme's browser modules in its assets directory. The application's asset mounts and page
integration determine their public URLs and loading policy. A KTL layout can emit an ordinary
`<script type="module">` element using the URL supplied by that integration. Its JavaScript runs in
the browser, separately from KTL compilation and server-side template evaluation.

For example, a layout can load a browser module at the asset URL supplied by the application's
theme integration:

```liquid
{% comment %} File: src/themes/paper/templates/layout.ktl {% endcomment %}
{% if themeScriptUrl %}
  <script type="module" src="{{ themeScriptUrl }}"></script>
{% endif %}
```

For managed, disposable runtime behavior, use a normal module's [islands and browser behaviors](/docs/rendering/#browser-wide-behaviors).
Keep shared views render-pure, attach listeners with a lifetime and clean up enhancements when their
surface is removed. Browser requests use the application's existing HTTP and permission contracts.

An application may also let each company supply its own stylesheet or browser module, for example from
tenant storage. Serve that script from an origin other than the one staff screens use: script running on
the staff origin carries the staff session cookie and can call `/_ket/fn` as that person. The historical
context is
[decision D3a](/docs/architecture-decisions/#d3a-a-website-theme-may-run-javascript-in-the-browser-2026-10-05).

## Template files

`loadTemplates()` loads direct `.ktl` files from one directory. The filename without `.ktl` becomes
the template name:

```text
# File: packages/docs/content/docs/themes.md
templates/
├── layout.ktl              → layout
├── website.page.ktl        → website.page
├── website.hero.ktl        → website.hero
└── menu.primary.ktl        → menu.primary
```

Errors name the template and line. An empty or missing directory fails early. Two modules providing
one template name is `E_TEMPLATE_DUPLICATE` rather than a silent last-one-wins; a theme providing a
name a module already uses is the override a theme exists for and remains allowed.

Inline `templates` objects remain supported, but files provide clearer ownership, editor tooling, and
location-aware diagnostics.

## Output and expressions

```liquid
{% comment %} File: src/themes/example/templates/example.ktl {% endcomment %}
<h1>{{ page.title }}</h1>
<p>{{ page.summary | default: "No summary" }}</p>
<strong>{{ amount | money: locale }}</strong>
```

Output is escaped by default. KTL supports property reads, literals, comparisons, boolean `not`, and
filters. It does not support function calls, imports, assignment, global access, or prototype access.

Built-in filters include:

- `upper`, `lower`;
- `money`, `number`;
- `default`, `length`, `truncate`;
- `json`, which writes `<`, `>`, `&`, U+2028 and U+2029 as `\u` escapes;
- `_` when a translator is bound.

`{{ raw value }}` bypasses escaping and must only receive markup already produced by a trusted
boundary. Ordinary module data should never require it. The one ordinary use is data for a script:
`json` output cannot close the element, so `{{ raw settings | json }}` inside
`<script type="application/json">` reads back as the same value.

An output that opens a URL attribute value, as in `href="{{ product.url }}"`, is checked like a bound
URL attribute in a view: `javascript:`, `vbscript:` and non-media `data:` URLs render as an inert
`unsafe:` URL. Text before the output, as in `href="/p/{{ product.handle }}"`, already fixes the scheme.
See [URL attributes and inline script](/ketjs/rendering/#url-attributes-and-inline-script).

## Conditions and loops

```liquid
{% comment %} File: src/themes/example/templates/example.ktl {% endcomment %}
{% if order.overdue %}
  <span class="status danger">Overdue</span>
{% else %}
  <span class="status">Current</span>
{% endif %}

<ul>
  {% for line in lines %}
    <li>{{ loop.index }}. {{ line.name }}</li>
  {% endfor %}
</ul>
```

Inside a loop, `loop.index` is zero-based; `loop.first`, `loop.last`, and `loop.length` are also
available. A non-array loop source renders nothing.

## Render another template

Pass an explicit scope to a partial:

```liquid
{% comment %} File: src/themes/example/templates/menu.primary.ktl {% endcomment %}
<ul>
  {% for item in items %}
    {% render 'menu.item', item: item, compact: true %}
  {% endfor %}
</ul>
```

The callee receives only the named arguments, not the caller's complete scope. Missing templates and
recursive render chains fail with location-aware diagnostics and a depth limit.

## Regions

A region renders another named template with the current scope:

```liquid
{% comment %} File: src/themes/example/templates/layout.ktl {% endcomment %}
<!doctype html>
<html>
  <body>
    <main>{% region "website.page" %}</main>
  </body>
</html>
```

Applications declare required regions and themes provide templates. A missing required region is a
composition error rather than a blank page at runtime.

## Joints and fills

Modules publish joints; dependent modules contribute KTL fills; themes choose where the joint appears:

```liquid
{% comment %} File: src/themes/example/templates/product.detail.ktl {% endcomment %}
<article>
  <h1>{{ product.name }}</h1>
  {% joint "product:template.detail.footer" %}
</article>
```

Fills run in dependency order. A fill may render another published joint but cycles and excessive
depth fail. A disabled filler disappears; an installed omission removes the joint completely.

The owner declares joint props. The theme receives only contract fields rather than an unsealed
application object.

## Sections

A section is page data with a declared settings schema:

```ts
// File: src/themes/paper/index.ts
sections: {
  'website.hero': {
    title: 'Hero',
    settings: {
      heading: 'text',
      subheading: 'text?',
      ctaHref: 'text?',
    },
  },
}
```

A page template renders its ordered placements:

```liquid
{% comment %} File: src/themes/example/templates/website.page.ktl {% endcomment %}
<article data-path="{{ page.path }}">
  {% sections %}
</article>
```

The theme provides a template named after each section type, such as `website.hero.ktl`. A section
from a disabled module is skipped but remains in page data for later reinstall. A section unknown to
the entire deployment leaves an HTML diagnostic comment.

`validateLayout()` checks a layout against this schema on the way in, and the renderer projects each
placement to the declared settings on the way out: a stored layout that predates a schema change
reaches the template carrying declared keys only, with missing values as `null`. A section template
also receives `page`, which is context rather than one of its settings.

## Islands

Place module-owned behavior by name:

```liquid
{% comment %} File: src/themes/example/templates/menu.primary.ktl {% endcomment %}
<nav>
  {% island "website.search" %}
</nav>
```

The module declares the island and prop contract; the theme only chooses placement. Unknown islands
are composition errors against the full deployment. At runtime, an island from a disabled module
renders empty.

Built-in themes may mark one stable page boundary with `data-ket-slot` and expose the matching region
through `serve.pages.region`. Internal GET navigation then replaces only that region. Keep global
islands such as menu search outside it when their state should survive page changes. A third-party
theme that declares no slot continues to receive complete documents; fragment navigation is not an
implicit theme contract.

## Safe view models

Modules expose theme-visible fields through `views`:

```ts
// File: src/themes/paper/index.ts
views: {
  productCard: {
    of: 'product.Template',
    fields: ['id', 'name', 'listPrice'],
  },
}
```

A declared view is enforced, not merely named. When a joint or island prop declares a view key, the
value is projected before it crosses: the extension receives an immutable null-prototype object
carrying the declared fields and nothing else, with absent fields as `null`. Passing a whole row is
therefore safe — the extra columns do not travel.

```ts
// File: src/themes/paper/index.ts
joints: {
  'product.detail.footer': { props: { product: 'product.productCard' } },
}
```

The reader matters. A fill sees the fields declared by the view's owner, plus the fields its own
module contributed and declared in a view over the same model. A module that adds a field with `extend`
and then publishes a view over it has declared that field theme-visible and may read it back through the
owner's joint. Listing someone else's field in its own view does not widen what a joint hands it; only
the model's owner decides about the model's own fields.

Two rules bound what any view may declare. A view never exposes a field classified `sensitive`
(`E_VIEW_SENSITIVE_FIELD`), because a sensitive value must never leave the system and a view is what a
template receives. A module declares views only over models of modules its `depends` reach
(`E_VIEW_NOT_DEPENDED`), so a theme cannot project `auth.User` by naming it.

`makeDrop()` and `makeDrops()` build the same projection by hand, for scopes an application composes
itself. `sealScope()` refuses functions anywhere inside a scope value, at any depth, and names the
path it found one at. KTL also rejects `constructor`, `prototype`, and `__proto__` paths and throws
if a readable property resolves to a function.

## Tokens and CSS layers

Declared `tokens` become CSS without a theme doing anything: the framework serves them at
`/_ket/tokens.css` and links that stylesheet into every document a theme renders. The tokens served
are those of the modules that actually render the page — composed modules plus the selected theme —
so a deployment shipping several themes gets the palette of the one the site chose rather than the
one that composed last.

A module layers over the tokens of the modules it depends on, and the selected theme over all of them.
Two modules that do not depend on each other and give one token different values have no such order:
the one the dependency sort puts last wins, and composition reports `E_TOKEN_CONFLICT` as a
`contract_warning` naming both.

`tokensToCss()` performs the conversion to `--ket-*` custom properties and emits the cascade order:

```text
# File: packages/docs/content/docs/themes.md
ket.reset → ket.theme → ket.app → ket.user
```

Tokens land in `ket.theme`; application styles load after them in dependency order.
`scopedCss(section, css)` scopes a block to a section boundary. Keep semantic tokens stable and map
component CSS to tokens instead of hard-coding a second palette. `ThemeRuntime.tokensCss` carries the
same stylesheet for a caller rendering outside the HTTP server.

Every document declares the order in a `<style>` before the first stylesheet, and the token
stylesheet at `/_ket/tokens.css` opens with the same statement. Site tokens from
`serve.pages.siteResolve` land in `ket.app`, above the theme's.

### UI libraries with layers of their own

A component library that writes into layers of its own, such as `ui.reset` or `ui.theme`, declares
them after the document's statement. Every one of its rules then outranks the theme's tokens, the
site's tokens and the application's styles, its reset included. Declare one order that places the
library, with `serve.cascadeLayers`:

```ts
// File: src/deployment.ts
import { defineDeployment, LAYER_ORDER } from '@ketvietlab/ketjs'

export default defineDeployment({
  name: 'shop',
  modules: [/* … */],
  serve: {
    // The whole library under the framework.
    cascadeLayers: ['ui', ...LAYER_ORDER],
  },
})
```

The document, the theme's tokens and the site's tokens all declare that one order. Without
`cascadeLayers` the framework writes exactly the published `ket.reset, ket.theme, ket.app, ket.user`.

The order may name flat layers (`ui-vendor`) or dotted ones (`ui`, `ui.reset`), and adds them
around the framework's four, which stay in their published order. Boot refuses an order that
does not keep them, names a layer twice, or uses something that is not a layer name.

A dotted name is a sublayer: `ui.reset` sits inside `ui`, and `ui` takes one place in the order,
where it first appears. The library's tiers therefore cannot be interleaved with the framework's.
`ui.reset, ket.reset, ui.theme, ket.theme, …` reads like interleaving but places all of `ui` under
all of `ket`, so `checkLayerOrder()` refuses any order that splits a parent and asks for its layers
to be written together.

With the library under the framework, the theme's tokens still win over the library's reset and
theme rules, and the site's tokens over its reset, theme and app rules. Application styles win over
the library in every tier. Unlike a library writing into `ket.*` itself, the library's app and
user rules no longer win over the theme's tokens, and its user rules no longer win over site
tokens. A library that must keep the last word needs its rules in a layer after `ket.user`, and the
order may put one there, for example `['ui', ...LAYER_ORDER, 'ui-overrides']`.

Placing the library under the framework means every `ket.*` rule beats every library rule,
whatever its specificity. Write application CSS with that in mind:

- Do not put element resets such as `button { … }`, `a { … }` or `* { … }` in `ket.reset` while
  a UI library is in use. Under the framework they beat the library's component styles. Leave
  element resets to the library, or scope them to the application's own markup.
- A broad selector in `ket.app`, such as `.toolbar button` or `[disabled]`, overrides the library
  inside its components too, including its `:hover`, `:focus-visible` and `:disabled` states.
  Target the application's own classes instead of the library's elements.
- Do not give a theme token the name of a variable the library defines. A theme token is written as
  `--ket-<name>` in `ket.theme`. If the library also sets that variable, the theme's value now wins
  in every tier, and it overrides the values the library switches for dark mode or other states.
  Map in one direction: the library's variables from the theme's tokens, as shown below.

KetJS does not check for that collision. It would have to read the library's CSS to learn which
variables the library sets, and a stylesheet can define them under any selector, media query or
state.

### Stylesheets without layers

Most third-party component libraries ship CSS without layers. Unlayered CSS outranks every layer,
`ket.user` included, so no theme or site token could override it. A module imports such a
stylesheet into a named layer instead of linking it:

```ts
// File: modules/storefront/module.ts
import { defineModule } from '@ketvietlab/ketjs'

export default defineModule({
  name: 'storefront',
  assets: new URL('./assets/', import.meta.url),
  styles: [
    'storefront.css',
    { href: new URL(import.meta.resolve('vendor-ui/dist/styles.css')), layer: 'ui' },
  ],
})
```

`ctx.styles()` renders that entry as `<style>@import url("…") layer(ui);</style>` in its
dependency-order position. The order must place the layer: name it or a layer enclosing it. Boot
stops with `E_STYLE_LAYER_UNDECLARED` otherwise, because a layer the order does not place would land
after `ket.user`. A layer that only encloses names in the order is not placed: rules directly in `ket`
outrank every `ket.*` sublayer, so `ket` itself is refused. Without `serve.cascadeLayers` the
published order applies, so `ket.app` or `ket.app.vendor` is placed and `ket.vendor` or `ket` is not. Modules found through `modulePaths`
may declare the same entries. `layeredStylesheet(href, layer)` renders the same element for a head
written by hand.

Three things change with the import:

- `!important` reverses layer order, so an `!important` declaration in `ui` beats one in `ket.*`.
- An `@import` starts loading after the `<style>` element is parsed, slightly later than a `<link>`.
- The default `style-src 'self' 'unsafe-inline'` policy admits it. A stricter policy must allow the
  inline element and the imported URL.

### Theming another design system

Theme tokens become `--ket-*` custom properties and nothing else. KetJS does not write them into
another library's variables, such as `--md-sys-color-primary`, `--p-color-bg` or `--cds-interactive`.
To theme such a library, the deployment maps its variables to tokens in a layer above the library's:

```css
/* File: modules/storefront/assets/storefront.css */
@layer ket.app {
  :root {
    --md-sys-color-primary: var(--ket-accent);
    --md-sys-color-surface: var(--ket-surface);
  }
}
```

## Theme verification

Before distributing a theme:

1. Compose it with every required module.
2. Render every provided region with representative view models.
3. Test missing optional data, long translations, and the `qps` pseudo-locale.
4. Verify every joint, region, section, and island name.
5. Confirm KTL receives data only and all raw output has a documented trusted producer.
6. Enable and disable optional modules to verify graceful runtime restriction.
