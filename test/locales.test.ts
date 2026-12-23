import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cmsAttrs, processPage } from '../src/editable.ts';
import { cmsLoader } from '../src/loader.ts';
import { cmsAlternates, cmsI18n, cmsPath, getContentLocales } from '../src/locales.ts';
import { localizeReferences, typesForContentType, zodForContentType } from '../src/schema.ts';
import type { ContentTypeSchema } from '../src/types.ts';

/**
 * Content locales: a project in de and en, a page type with a reference, a list of
 * references and a block list with a reference inside.
 */

interface StoredEntry {
    id: string;
    data: Record<string, unknown>;
}

const BASE = 'http://cms.test/api/delivery';

const SCHEMA: ContentTypeSchema = {
    type: 'object',
    required: ['heading'],
    properties: {
        heading: { type: 'string', 'x-localized': true },
        related: { type: 'string', 'x-reference': { contentType: 'page' } },
        links: { type: 'array', items: { type: 'string', 'x-reference': { contentType: 'page' } } },
        sections: { type: 'array', 'x-blocks': { types: ['teaser'] } },
    },
};

const BLOCK_TYPES = {
    teaser: { type: 'object', properties: { target: { type: 'string', 'x-reference': { contentType: 'page' } } } } as ContentTypeSchema,
};

function contextDouble() {
    const entries = new Map<string, StoredEntry>();
    const meta = new Map<string, string>();
    const messages: string[] = [];

    return {
        entries,
        meta,
        messages,
        context: {
            collection: 'page',
            store: {
                clear: () => entries.clear(),
                set: (entry: StoredEntry) => entries.set(entry.id, entry),
                get: (id: string) => entries.get(id),
                entries: () => [...entries.entries()],
                delete: (id: string) => entries.delete(id),
            },
            meta: {
                get: (key: string) => meta.get(key),
                set: (key: string, value: string) => meta.set(key, value),
                has: (key: string) => meta.has(key),
                delete: (key: string) => meta.delete(key),
            },
            logger: {
                info: (m: string) => messages.push(m),
                warn: (m: string) => messages.push(m),
                error: (m: string) => messages.push(m),
                debug: (m: string) => messages.push(m),
            },
            generateDigest: (data: unknown) => JSON.stringify(data),
            parseData: async ({ data }: { id: string; data: Record<string, unknown> }) => data,
        },
    };
}

function json(body: unknown, init: { status?: number; etag?: string } = {}): Response {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (init.etag) {
        headers.set('ETag', init.etag);
    }

    return new Response(init.status === 304 ? null : JSON.stringify(body), { status: init.status ?? 200, headers });
}

const LOCALES = { activeRelease: true, data: { default: 'de', locales: ['de', 'en'], fallbacks: { en: ['de'] } } };

function entry(slug: string, locale: string, data: Record<string, unknown>, locales: Record<string, string>) {
    return { id: `id-${slug}`, slug, title: slug, type: 'page', publishedAt: null, updatedAt: null, locale, locales, data };
}

const DE = {
    release: 4,
    data: [
        entry(
            'about-us',
            'de',
            {
                heading: 'About us',
                related: 'get-in-touch',
                links: ['get-in-touch'],
                sections: [{ _type: 'teaser', _key: 'k1', target: 'get-in-touch' }],
            },
            { de: 'about-us', en: 'about' },
        ),
        entry('get-in-touch', 'de', { heading: 'Get in touch' }, { de: 'get-in-touch', en: 'contact' }),
    ],
};

const EN = {
    release: 4,
    data: [
        entry(
            'about',
            'en',
            { heading: 'About', related: 'contact', links: ['contact'], sections: [{ _type: 'teaser', _key: 'k1', target: 'contact' }] },
            { de: 'about-us', en: 'about' },
        ),
        entry('contact', 'en', { heading: 'Contact' }, { de: 'get-in-touch', en: 'contact' }),
    ],
};

/** A fetch that answers by URL and records what it was asked, with the If-None-Match sent. */
function server(routes: Record<string, () => Response>) {
    const calls: string[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input).replace(BASE, '');
        const conditional = new Headers(init?.headers).get('If-None-Match');
        calls.push(conditional ? `${url} [${conditional}]` : url);
        const route = routes[url];

        return route ? route() : json({ error: 'not found' }, { status: 404 });
    }) as typeof globalThis.fetch;

    return { fetch, calls };
}

const contentTypes = () => json({ release: 4, data: [{ slug: 'page', name: 'Page', schemaVersion: 1, schema: SCHEMA }] });
const blockTypes = () => json({ release: 4, data: [{ slug: 'teaser', name: 'Teaser', schemaVersion: 1, schema: BLOCK_TYPES.teaser }] });

describe('cmsLoader with locales', () => {
    it('loads every locale under its path as id, references pointing into the same locale', async () => {
        const { fetch, calls } = server({
            '/locales': () => json(LOCALES),
            '/entries?type=page&locale=de': () => json(DE, { etag: '"de-4"' }),
            '/entries?type=page&locale=en': () => json(EN, { etag: '"en-4"' }),
            '/content-types': contentTypes,
            '/block-types': blockTypes,
        });
        const { context, entries, meta } = contextDouble();

        await cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch, locales: 'all' }).load(context as never);

        assert.deepEqual([...entries.keys()].sort(), ['about-us', 'en/about', 'en/contact', 'get-in-touch']);

        const about = entries.get('en/about')!.data;
        assert.equal(about.related, 'en/contact');
        assert.deepEqual(about.links, ['en/contact']);
        assert.deepEqual(about.sections, [{ _type: 'teaser', _key: 'k1', target: 'en/contact' }]);
        assert.deepEqual(about.cms, {
            id: 'id-about',
            slug: 'about',
            title: 'about',
            type: 'page',
            publishedAt: null,
            updatedAt: null,
            locale: 'en',
            locales: { de: 'about-us', en: 'about' },
            defaultLocale: 'de',
            // An older CMS sends no path: the slug stands in for it.
            path: 'about',
            paths: { de: 'about-us', en: 'about' },
            parent: null,
        });

        const german = entries.get('about-us')!.data;
        assert.equal(german.related, 'get-in-touch', 'the default locale keeps bare slugs');

        assert.equal(meta.get('etag:de'), '"de-4"');
        assert.equal(meta.get('etag:en'), '"en-4"');
        assert.equal(meta.has('etag'), false);
        assert.deepEqual(calls, [
            '/locales',
            '/entries?type=page&locale=de',
            '/entries?type=page&locale=en',
            '/content-types',
            '/block-types',
        ]);
    });

    it('reloads only the locale that changed', async () => {
        let enTitle = 'About';
        const { fetch, calls } = server({
            '/locales': () => json(LOCALES),
            '/entries?type=page&locale=de': () =>
                calls.at(-1)?.includes('[') ? json(null, { status: 304 }) : json(DE, { etag: '"de-4"' }),
            '/entries?type=page&locale=en': () =>
                json(
                    { ...EN, data: [entry('about', 'en', { heading: enTitle }, { de: 'about-us', en: 'about' })] },
                    { etag: `"en-${enTitle}"` },
                ),
            '/content-types': contentTypes,
            '/block-types': blockTypes,
        });
        const { context, entries } = contextDouble();
        const loader = cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch, locales: 'all' });

        await loader.load(context as never);
        const germanBefore = entries.get('about-us');
        enTitle = 'About us';
        calls.length = 0;
        await loader.load(context as never);

        assert.deepEqual(calls, ['/locales', '/entries?type=page&locale=de ["de-4"]', '/entries?type=page&locale=en ["en-About"]']);
        assert.equal(entries.get('about-us'), germanBefore, 'German untouched');
        assert.equal(entries.get('en/about')!.data.heading, 'About us');
        assert.equal(entries.has('en/contact'), false, 'gone from the English answer, gone from the store');
        assert.equal(entries.has('get-in-touch'), true);
    });

    it('drops a locale the project no longer has', async () => {
        let locales: object = LOCALES;
        const { fetch } = server({
            '/locales': () => json(locales),
            '/entries?type=page&locale=de': () => json(DE, { etag: '"de-4"' }),
            '/entries?type=page&locale=en': () => json(EN, { etag: '"en-4"' }),
            '/content-types': contentTypes,
            '/block-types': blockTypes,
        });
        const { context, entries, meta } = contextDouble();
        const loader = cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch, locales: 'all' });

        await loader.load(context as never);
        locales = { data: { default: 'de', locales: ['de'], fallbacks: [] } };
        await loader.load(context as never);

        assert.deepEqual([...entries.keys()].sort(), ['about-us', 'get-in-touch']);
        assert.equal(meta.has('etag:en'), false);
    });

    it('loads only the locales it is given', async () => {
        const { fetch, calls } = server({
            '/locales': () => json(LOCALES),
            '/entries?type=page&locale=de': () => json(DE),
        });
        const { context, entries } = contextDouble();

        await cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch, locales: ['de'] }).load(context as never);

        assert.deepEqual([...entries.keys()].sort(), ['about-us', 'get-in-touch']);
        assert.deepEqual(calls, ['/locales', '/entries?type=page&locale=de']);
    });

    it('fails when the CMS has no /locales', async () => {
        const { fetch } = server({ '/entries?type=page': () => json({ release: 2, data: [] }) });

        await assert.rejects(
            cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch }).load(contextDouble().context as never),
            /answered 404/,
        );
    });

    it('refuses a locale the project does not have', async () => {
        const { fetch } = server({ '/locales': () => json(LOCALES) });

        await assert.rejects(
            cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch, locales: ['fr'] }).load(contextDouble().context as never),
            /no content locale "fr"\. It has "de", "en"/,
        );
    });

    it('loads every locale without the option', async () => {
        const { fetch, calls } = server({
            '/locales': () => json(LOCALES),
            '/entries?type=page&locale=de': () => json(DE),
            '/entries?type=page&locale=en': () => json(EN),
            '/content-types': contentTypes,
            '/block-types': blockTypes,
        });
        const { context, entries } = contextDouble();

        await cmsLoader({ type: 'page', baseUrl: BASE, token: 't', fetch }).load(context as never);

        assert.deepEqual([...entries.keys()].sort(), ['about-us', 'en/about', 'en/contact', 'get-in-touch']);
        assert.deepEqual(calls.slice(0, 3), ['/locales', '/entries?type=page&locale=de', '/entries?type=page&locale=en']);
    });
});

describe('generated schema and type', () => {
    it('carries the locale fields', async () => {
        const source = { type: 'page', schemaVersion: 1, from: 'release 4' };

        assert.match(
            typesForContentType(SCHEMA, source, BLOCK_TYPES),
            /locale: string; locales: Record<string, string>; defaultLocale: string; path: string; paths: Record<string, string>; parent: \{ collection: string; id: string \} \| null \}/,
        );

        const cms = {
            id: 'id-about',
            slug: 'about',
            title: 'About',
            type: 'page',
            publishedAt: null,
            updatedAt: null,
            locale: 'en',
            locales: { en: 'about' },
            defaultLocale: 'de',
            path: 'about',
            paths: { en: 'about' },
            parent: null,
        };
        const parsed = (await zodForContentType(SCHEMA, BLOCK_TYPES).parseAsync({ heading: 'About', cms })) as { cms: object };
        assert.deepEqual(parsed.cms, cms);
    });

    it('rewrites references at every depth and leaves everything else alone', () => {
        const data = {
            heading: 'About',
            related: 'contact',
            links: ['a', 'b'],
            sections: [
                { _type: 'teaser', _key: 'k', target: 'c' },
                { _type: 'foreign', target: 'd' },
            ],
        };

        assert.deepEqual(
            localizeReferences(SCHEMA, data, (slug) => `en/${slug}`, BLOCK_TYPES),
            {
                heading: 'About',
                related: 'en/contact',
                links: ['en/a', 'en/b'],
                sections: [
                    { _type: 'teaser', _key: 'k', target: 'en/c' },
                    { _type: 'foreign', target: 'd' },
                ],
            },
        );
        assert.equal(data.related, 'contact', 'the input is not changed');
    });
});

describe('paths, alternates and i18n', () => {
    const english = {
        data: {
            cms: { slug: 'about', locale: 'en', locales: { de: 'about-us', en: 'about', 'en-gb': 'about-britain' }, defaultLocale: 'de' },
        },
    };

    it('puts every locale but the default under a prefix', () => {
        assert.equal(cmsPath(english), '/en/about/');
        assert.equal(cmsPath(english, 'de'), '/about-us/');
        assert.equal(cmsPath(english, 'fr'), null);
    });

    it('lists every locale the entry exists in, and x-default on the default one', () => {
        assert.deepEqual(cmsAlternates(english, 'https://example.com'), [
            { hreflang: 'de', href: 'https://example.com/about-us/' },
            { hreflang: 'en', href: 'https://example.com/en/about/' },
            { hreflang: 'en-gb', href: 'https://example.com/en-gb/about-britain/' },
            { hreflang: 'x-default', href: 'https://example.com/about-us/' },
        ]);
        assert.deepEqual(cmsAlternates({ slug: 'x', locale: 'de', locales: { de: 'x' }, defaultLocale: 'de' }, 'https://example.com'), []);
    });

    it('configures Astro only for a project with more than one locale', async () => {
        const two = server({ '/locales': () => json(LOCALES) });
        assert.deepEqual(await cmsI18n({ baseUrl: BASE, token: 't', fetch: two.fetch }), {
            defaultLocale: 'de',
            locales: ['de', 'en'],
            routing: { prefixDefaultLocale: false },
        });

        const one = server({ '/locales': () => json({ data: { default: 'de', locales: ['de'], fallbacks: [] } }) });
        assert.equal(await cmsI18n({ baseUrl: BASE, token: 't', fetch: one.fetch }), undefined);

        const none = server({});
        await assert.rejects(getContentLocales({ baseUrl: BASE, token: 't', fetch: none.fetch }), /answered 404/);
    });
});

describe('edit markers with a locale', () => {
    it('carries the locale and refuses a marker without one', () => {
        const attrs = cmsAttrs({ id: 'e1', type: 'page', updatedAt: '2026-12-03T10:00:00+00:00', locale: 'en-gb' }, 'heading');
        assert.deepEqual(attrs, { 'data-cms': 'page/e1#heading@2026-12-03T10:00:00+00:00~en-gb' });

        const html = `<html><head></head><body><h1 data-cms="${attrs['data-cms']}">x</h1><p data-cms="page/e1#heading@">y</p></body></html>`;
        const { manifest, invalid } = processPage(html, {
            draft: true,
            types: [{ slug: 'page', name: 'Page', schemaVersion: 1, schema: SCHEMA }],
            page: '/en-gb/about/',
            manifestUrl: '/__cms/en-gb/about/index.json',
            builtAt: '2026-12-03T10:00:00Z',
        });

        assert.deepEqual(invalid, ['page/e1#heading@']);
        assert.deepEqual(
            manifest?.fields.map((f) => [f.rev, f.locale]),
            [['2026-12-03T10:00:00+00:00', 'en-gb']],
        );
    });
});
