import { baseUrl, describeFailure, token } from './connection.ts';
import type { CmsConnectionOptions, CmsContentLocales, CmsEntryMeta, DeliveryLocaleList } from './types.ts';

/**
 * Content locales.
 *
 * The URL rule of every site built on this loader lives here and nowhere else on the TypeScript
 * side: the default locale has no prefix (`/about-us/`), every other locale has one
 * (`/en/about/`) — Astro's `i18n.routing.prefixDefaultLocale: false`. Adding a locale to a
 * project therefore moves no URL that exists. The same rule decides the id an entry is stored
 * under (`about` → `en/about`), so the id is the path.
 */

let cached: Promise<CmsContentLocales | null> | null = null;

/**
 * The project's content locales, read once per process from GET /locales.
 *
 * Null without a CMS connection — the freshly cloned project, as for getContentTypes().
 */
export function getContentLocales(options: CmsConnectionOptions = {}): Promise<CmsContentLocales | null> {
    const injected = options.baseUrl !== undefined || options.token !== undefined || options.fetch !== undefined;

    if (injected) {
        return fetchContentLocales(options);
    }

    cached ??= fetchContentLocales(options);

    return cached;
}

/** Drops the process-wide answer. For tests. */
export function resetContentLocaleCache(): void {
    cached = null;
}

async function fetchContentLocales(options: CmsConnectionOptions): Promise<CmsContentLocales | null> {
    const hasUrl = Boolean(options.baseUrl ?? process.env.CMS_DELIVERY_URL);
    const hasToken = Boolean(options.token ?? process.env.CMS_DELIVERY_TOKEN);

    if (!hasUrl && !hasToken) {
        return null;
    }

    const doFetch = options.fetch ?? globalThis.fetch;
    const response = await doFetch(`${baseUrl(options)}/locales`, {
        headers: { Authorization: `Bearer ${token(options)}`, Accept: 'application/json' },
    });

    if (!response.ok) {
        throw new Error(await describeFailure(response, {}));
    }

    const { data } = (await response.json()) as DeliveryLocaleList;

    return { defaultLocale: data.default, locales: data.locales, fallbacks: Array.isArray(data.fallbacks) ? {} : data.fallbacks };
}

/**
 * The `i18n` block for astro.config.mjs, or undefined — without a CMS connection and for a
 * project with one locale. Undefined leaves Astro's i18n off: no prefixes, nothing to switch.
 *
 * ```js
 * // astro.config.mjs
 * import { cmsI18n } from '@sitepool/cms-loader';
 * export default defineConfig({ i18n: await cmsI18n() });
 * ```
 *
 * No `fallback`: the CMS fills a missing field from the project's fallback chain itself, and a
 * page without a translation is meant to be absent — Astro's fallback would make it a copy of the
 * German one.
 */
export async function cmsI18n(
    options: CmsConnectionOptions = {},
): Promise<{ defaultLocale: string; locales: string[]; routing: { prefixDefaultLocale: false } } | undefined> {
    const locales = await getContentLocales(options);

    if (locales === null || locales.locales.length < 2) {
        return undefined;
    }

    return { defaultLocale: locales.defaultLocale, locales: [...locales.locales], routing: { prefixDefaultLocale: false } };
}

/** The store id of an entry: its slug, behind `<locale>/` unless the locale is the default. */
export function localizedId(slug: string, locale: string | null | undefined, defaultLocale: string | null | undefined): string {
    return locale && defaultLocale && locale !== defaultLocale ? `${locale}/${slug}` : slug;
}

type MetaSource = Partial<CmsEntryMeta> | { cms?: Partial<CmsEntryMeta> } | { data?: { cms?: Partial<CmsEntryMeta> } };

function metaOf(source: MetaSource): Partial<CmsEntryMeta> {
    if ('data' in source && source.data && typeof source.data === 'object' && 'cms' in source.data && source.data.cms) {
        return source.data.cms;
    }
    if ('cms' in source && source.cms && typeof source.cms === 'object') {
        return source.cms;
    }

    return source as Partial<CmsEntryMeta>;
}

/**
 * The path of an entry's page: `/about-us/`, `/en/about/`, in a hierarchical content type
 * `/offers/websites/`. Takes a collection entry, its `data` or its `cms`.
 *
 * With `locale` the path of the same entry in another locale, from `cms.paths` (`cms.locales`
 * from an older CMS) — null when the entry does not exist there.
 */
export function cmsPath(source: MetaSource, locale?: string): string | null {
    const meta = metaOf(source);
    const target = locale ?? meta.locale;
    const path = locale === undefined ? (meta.path ?? meta.slug) : (meta.paths?.[locale] ?? meta.locales?.[locale]);

    if (typeof path !== 'string' || path === '') {
        return null;
    }

    return `/${localizedId(path, target, meta.defaultLocale)}/`;
}

/**
 * The route parameter of an entry's page for a `[...slug].astro`: its path without the slashes,
 * `offers/websites` or `en/services/web-design`. Not the store id — that stays the slug, so
 * a reference does not change when a page moves.
 */
export function cmsRouteParam(source: MetaSource): string {
    return (cmsPath(source) ?? '/').replace(/^\/|\/$/g, '');
}

export interface CmsAlternate {
    /** A locale code, or "x-default". */
    hreflang: string;
    /** Absolute. */
    href: string;
}

/**
 * The `<link rel="alternate" hreflang>` set of an entry: one per locale it exists in, the page
 * itself included, plus `x-default` on the default locale's version. Empty for an entry that
 * exists in a single locale — there is nothing to point at.
 *
 * `site` is `Astro.site`; the links have to be absolute.
 */
export function cmsAlternates(source: MetaSource, site: URL | string | undefined): CmsAlternate[] {
    const meta = metaOf(source);
    const locales = Object.keys(meta.locales ?? {});

    if (locales.length < 2 || site === undefined) {
        return [];
    }

    const alternates: CmsAlternate[] = [];
    for (const locale of locales) {
        const path = cmsPath(meta, locale);
        if (path !== null) {
            alternates.push({ hreflang: locale, href: new URL(path, site).href });
        }
    }

    const fallback = meta.defaultLocale === undefined ? null : cmsPath(meta, meta.defaultLocale);
    if (fallback !== null) {
        alternates.push({ hreflang: 'x-default', href: new URL(fallback, site).href });
    }

    return alternates;
}
