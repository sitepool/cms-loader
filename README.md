# @sitepool/cms-loader

Astro content loader for [sitepool](https://sitepool.io) CMS. It reads the released content of a project from the
delivery API and gives Astro typed collections, content locales, menus, a sitemap and the site search.
It needs a project in sitepool CMS; without one it has nothing to load.

> This repository is a read-only mirror. Every release is one commit and one tag, written by our build
> pipeline; development happens elsewhere, and changes made here would be overwritten.

## Setup

```sh
npm install @sitepool/cms-loader
```

Astro 7 or newer, Node 24 or newer. A project created in the CMS starts from a template that has all of
this set up already.

One collection for every content type of the project:

```ts
// src/content.config.ts
import { cmsCollections } from '@sitepool/cms-loader';

export const collections = await cmsCollections();
```

or one by hand:

```ts
// src/content.config.ts
import { defineCollection } from 'astro:content';
import { cmsLoader } from '@sitepool/cms-loader';

export const collections = {
    page: defineCollection({ loader: cmsLoader({ type: 'page' }) }),
};
```

`CMS_DELIVERY_URL` and `CMS_DELIVERY_TOKEN` carry the rest; both can also be passed to
`cmsLoader()` directly. The CMS sets both up for a cloned project. The token reads the project's content, so keep
it out of the repository.

## It gives Astro two things

`load()` reads `GET /api/delivery/entries?type=…` — the **active release** of the environment the
token belongs to, so a rollback in the CMS arrives here as ordinary changed content. The fields of
the content type land at the top level; the structural ones (`id`, `slug`, `title`, `type`,
`publishedAt`, `updatedAt`, `locale`, `locales`, `defaultLocale`) sit under `cms`, so a content
type may define a field called `title` itself. The
ETag of the last answer is kept between builds, so an unchanged site answers `304`.

One kind of environment answers differently, and nothing here has to be configured for it: a
**draft target** serves the editorial working copy instead of a release. Its answers carry
`release: null`, `draft: true` and a `version` derived from the content rather than from a release
number, and most entries have `publishedAt: null` because nobody approved them. The ETag still
works — it moves with the working copy — which is what keeps a draft build from being answered
`304` with its own stale state.

`createSchema()` reads `GET /api/delivery/content-types` and turns the content type's JSON Schema
into a Zod schema plus the TypeScript for it. Astro calls this during sync, writes the type to
`.astro/loaders/<collection>.ts` and types `entry.data` from it — and it passes the Zod schema to
`parseData()`, so an entry that no longer fits its schema fails the build naming the entry and the
field, instead of rendering an empty page. Both outputs come out of one table in `src/schema.ts`.

## Content locales

The loader loads every content locale of the project. A site that walks
`getCollection('page')` by hand therefore filters by `entry.data.cms.locale` — or narrows the
loader to the locales it renders:

```ts
// src/content.config.ts — every locale of the project
export const collections = await cmsCollections();
// or only some, for every collection or for one by hand
export const collections = await cmsCollections({ locales: ['de'] });
cmsLoader({ type: 'page', locales: ['de', 'en'] });
```

The loader reads `GET /locales` once, then `/entries?type=…&locale=…` per locale, each
with **its own ETag** (`etag:<locale>` in meta) — a change to the English texts reloads English
alone, and a locale answering `304` keeps its entries. Entries of the default locale keep their
slug as id, every other gets `<locale>/<slug>`: the id is the path. A reference in a translation
is rewritten the same way before `parseData()`, so `getEntry(page.data.author)` lands on the
author in the same locale. The CMS has already resolved every field through the project's
fallback chain and dropped a reference whose target has no page in that locale, so the generated
type is the same flat one in every locale; `cms.locale` names the locale, `cms.locales` maps
every locale the entry exists in to its slug, and `cms.defaultLocale` is the project's. A CMS that
cannot answer `/locales` fails the build.

The URL rule lives in one place: the default locale has no prefix, every other one has
(`prefixDefaultLocale: false`), so adding a locale moves no URL.

```js
// astro.config.mjs — undefined without a connection or with one locale: i18n stays off
import { cmsI18n } from '@sitepool/cms-loader';
export default defineConfig({ i18n: await cmsI18n() });
```

`cmsPath(entry)` is `/en/about/`, `cmsPath(entry, 'de')` the same entry's German path or `null`. A
path prefix of the content type (`/en/blog/about/`) comes from the CMS and is already in it;
`cmsAlternates(entry, Astro.site)` is the `hreflang` set with `x-default` on the default locale.
`cmsAttrs()` ends every marker with the entry's locale (`…@<rev>~en`), and the manifest carries
it as `locale`.

## Editing on the draft site

`@sitepool/cms-loader/editable` marks what a page shows, for the browser extension:

```astro
---
import { cmsAttrs } from '@sitepool/cms-loader/editable';
---
<h1 {...cmsAttrs(page, '$title')}>{page.data.cms.title}</h1>
<div {...cmsAttrs(page, 'body')} set:html={page.data.body} />
```

```js
// astro.config.mjs
import { cmsManifest } from '@sitepool/cms-loader/editable';
export default defineConfig({ integrations: [cmsManifest()] });
```

After a **draft** build the integration writes `/__cms/<page>/index.json` and leaves a
`data-cms-id` on each marked element; after any other build it removes every marker, and the page
is byte for byte what it would have been without them. Whether a build is a draft build is what
the delivery API says (`draft: true`), not a setting. The markers use `cms.id`, `cms.updatedAt`
and `cms.locale`, which every entry carries. `$title` stands for the title, which is a column and not a field.
`@sitepool/cms-loader/widget` is the schema → widget mapping on its own, free of `node:*`.

One item of a list can be marked on its own, with its zero-based position:
`cmsAttrs(page, 'gallery', i)` writes `#gallery/2`, and the manifest field carries `index: 2` and
the widget of the list's `items`. A field marked without a position has `index: null`. An older
extension reads the item marker as the list as a whole.

## Site search

`getSearchConfig()` reads `GET /api/delivery/search` once per build: `{ enabled, endpoint,
environment, locales }`, or `null` without a CMS connection. Draw
a search box only when `enabled` is true.

`@sitepool/cms-loader/search` is the browser half, free of `node:*` and Astro:

```ts
import { createSearch, renderSegments } from '@sitepool/cms-loader/search';

const search = createSearch(config); // { endpoint, environment } from getSearchConfig()
const answer = await search.query('anna', { locale: 'de', type: 'faq', limit: 10, signal });
// null: this site has no search (switched off since the build). Throws on 4xx/5xx otherwise.
for (const hit of answer?.hits ?? []) {
    renderSegments(titleElement, hit.title);   // text nodes and <mark>, never HTML
    renderSegments(snippetElement, hit.snippet);
}
```

`hit.url` is a path without host, so it holds on every alias of the site. The service takes at
most 200 characters (`MAX_QUERY_LENGTH`), `limit` 1–20 and `offset` 0–200.

## Sitemap

`cmsSitemap()` writes `/sitemap.xml` after every build, from the finished HTML, so pages built by hand
are in it too:

```js
// astro.config.mjs
import { cmsSitemap } from '@sitepool/cms-loader/seo';

export default defineConfig({ site: 'https://example.com', integrations: [cmsSitemap()] });
```

- Left out: pages whose `<meta name="robots">` says `noindex` or `none`, pages whose canonical names
  another address, `404.html` and `500.html`. The build log counts the first two.
- `<loc>` is the canonical, else the page's address below `site` and `base`. `<link rel="alternate"
  hreflang>` becomes `xhtml:link`, without the versions that are not in the sitemap themselves.
- `<lastmod>` is `<meta name="sitepool:modified" content={entry.data.cms.publishedAt}>`. Leave the tag out
  on a page that lists other entries: it changes with them, and a wrong date is worse than none.
- Beyond 10,000 pages `sitemap.xml` is an index of `sitemap-1.xml` and so on.
- No file on a draft build, without `site`, or without a single page. A `sitemap.xml` the project brings
  itself, in `public/` or as a route, stays as it is.

## robots.txt

`cmsRobots()` from the same module writes `/robots.txt`. It goes behind `cmsSitemap()`, whose file it names:

```js
import { cmsRobots, cmsSitemap } from '@sitepool/cms-loader/seo';

integrations: [cmsSitemap(), cmsRobots()]
```

```
User-agent: *
Disallow:

Sitemap: https://example.com/sitemap.xml
```

- `cmsRobots({ disallow: ['/search/', '/*?sort='] })` blocks paths, with `*` and a closing `$`. This is about
  what a crawler reads, not about what may be found: for that a page needs `noindex`, and a crawler has to
  be able to read it. The build warns about a page that has both. A blocked page stays in the sitemap.
- `cmsRobots({ aiTraining: false })` blocks the crawlers in `AI_TRAINING_CRAWLERS` (`src/seo.ts`, each with its
  source). The same vendors' search services, which link to the website, stay allowed. The list gets old: before
  adding a name, read it in the vendor's documentation.
- No file on a draft build. A `robots.txt` the project brings itself, in `public/` or as a route, stays as it is;
  the build warns if it does not name the sitemap.
- Crawlers read the file at the root of a host only, so it has no effect on a website below a `base`.
- Whether an environment may appear in search engines at all is a switch in the CMS (`X-Robots-Tag`, at once,
  without a build) and has nothing to do with this file.

## Versions

[CHANGELOG.md](https://github.com/sitepool/cms-loader/blob/main/CHANGELOG.md). Below 1.0 a new minor version may
break something, a patch version does not, so `^0.17.0` is a safe range.

## Questions and security

Issues and pull requests are switched off here. Customers reach us through the support of the platform. Please report
a vulnerability privately under
[Security → Report a vulnerability](https://github.com/sitepool/cms-loader/security/advisories/new).

## License

[MIT](https://github.com/sitepool/cms-loader/blob/main/LICENSE)
