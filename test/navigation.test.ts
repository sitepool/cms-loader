import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cmsLoader } from '../src/loader.ts';
import { cmsRouteParam } from '../src/locales.ts';
import { cmsBreadcrumbs, cmsLookup, resolveTree, type CmsNavigationEntry } from '../src/navigation.ts';

/**
 * Page trees and menus: the path the CMS computes, the parent as a reference, the trail
 * and a menu resolved against the entries a template has.
 */

function page(slug: string, path: string, title: string, parent: string | null, locale = 'de'): CmsNavigationEntry {
    const id = locale === 'de' ? slug : `${locale}/${slug}`;

    return {
        id,
        collection: 'page',
        data: {
            cms: {
                id: `id-${slug}`,
                slug,
                title,
                type: 'page',
                publishedAt: null,
                updatedAt: null,
                locale,
                locales: { [locale]: slug },
                defaultLocale: 'de',
                path,
                paths: { [locale]: path },
                parent: parent === null ? null : { collection: 'page', id: parent },
            },
        },
    };
}

const offers = page('offers', 'offers', 'Offers', null);
const websites = page('websites', 'offers/websites', 'Websites', 'offers');
const services = page('services', 'services', 'Services', null, 'en');
const webDesign = page('web-design', 'services/web-design', 'Web design', 'en/services', 'en');

describe('page trees', () => {
    it('keeps the slug as store id and puts the path and parent under cms', async () => {
        const entries = new Map<string, { id: string; data: Record<string, unknown> }>();
        const meta = new Map<string, string>();
        const log = () => {};
        const context = {
            collection: 'page',
            store: {
                clear: () => entries.clear(),
                set: (entry: { id: string; data: Record<string, unknown> }) => entries.set(entry.id, entry),
                get: (id: string) => entries.get(id),
                delete: (id: string) => entries.delete(id),
                entries: () => [...entries.entries()],
            },
            meta: {
                get: (key: string) => meta.get(key),
                set: (key: string, value: string) => meta.set(key, value),
                has: (key: string) => meta.has(key),
                delete: (key: string) => meta.delete(key),
            },
            logger: { info: log, warn: log, error: log, debug: log },
            generateDigest: (data: unknown) => JSON.stringify(data),
            parseData: async ({ data }: { id: string; data: Record<string, unknown> }) => data,
        };
        const body = {
            release: 1,
            draft: false,
            version: 'r1',
            data: [
                {
                    id: 'id-web-design',
                    slug: 'web-design',
                    title: 'Web design',
                    type: 'page',
                    publishedAt: null,
                    updatedAt: null,
                    locale: 'en',
                    locales: { de: 'websites', en: 'web-design' },
                    path: 'services/web-design',
                    paths: { de: 'offers/websites', en: 'services/web-design' },
                    parent: 'services',
                    data: {},
                },
            ],
        };
        const fetchDouble = async (url: string | URL | Request) => {
            const href = String(url);
            if (href.endsWith('/locales')) {
                return new Response(
                    JSON.stringify({
                        release: 1,
                        draft: false,
                        version: 'r1',
                        activeRelease: true,
                        data: { default: 'de', locales: ['de', 'en'], fallbacks: {} },
                    }),
                    { status: 200 },
                );
            }
            if (href.includes('/content-types')) {
                return new Response(
                    JSON.stringify({
                        release: 1,
                        draft: false,
                        version: 'r1',
                        data: [{ slug: 'page', name: 'Page', schemaVersion: 1, schema: { type: 'object', properties: {} } }],
                    }),
                    { status: 200 },
                );
            }

            return new Response(JSON.stringify(href.includes('locale=en') ? body : { ...body, data: [] }), {
                status: 200,
                headers: { ETag: '"e"' },
            });
        };

        await cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble as typeof fetch,
            locales: 'all',
        }).load(context as never);

        const cms = entries.get('en/web-design')?.data.cms as Record<string, unknown>;
        assert.equal(cms.path, 'services/web-design');
        assert.deepEqual(cms.paths, { de: 'offers/websites', en: 'services/web-design' });
        assert.deepEqual(cms.parent, { collection: 'page', id: 'en/services' }, 'the store id of the parent in the same locale');
    });

    it('gives the route parameter with the locale prefix and without the slashes', () => {
        assert.equal(cmsRouteParam(websites), 'offers/websites');
        assert.equal(cmsRouteParam(webDesign), 'en/services/web-design');
    });

    it('walks up to the root for the breadcrumbs', () => {
        const lookup = cmsLookup([offers, websites, services, webDesign]);

        assert.deepEqual(cmsBreadcrumbs(websites, lookup), [
            { title: 'Offers', path: '/offers/' },
            { title: 'Websites', path: '/offers/websites/' },
        ]);
        assert.deepEqual(cmsBreadcrumbs(webDesign, lookup), [
            { title: 'Services', path: '/en/services/' },
            { title: 'Web design', path: '/en/services/web-design/' },
        ]);
        assert.deepEqual(cmsBreadcrumbs(offers, lookup), [{ title: 'Offers', path: '/offers/' }]);
    });

    it('marks the overview above a post behind a path prefix', () => {
        const overview = page('blog', 'blog', 'Blog', null);
        const post = page('tomatoes', 'blog/tomatoes', 'Tomatoes', null);
        assert.equal(cmsRouteParam(post), 'blog/tomatoes');

        const menu = resolveTree(
            [
                { _key: 'a', label: 'Blog', target: { collection: 'page', id: 'blog' } },
                { _key: 'b', label: 'Post', target: { collection: 'page', id: 'tomatoes' } },
            ],
            { lookup: cmsLookup([overview, post]), current: '/blog/tomatoes/' },
        );

        assert.deepEqual(
            menu.map((item) => [item.href, item.active]),
            [
                ['/blog/', true],
                ['/blog/tomatoes/', true],
            ],
        );
    });

    it('resolves a menu: references to paths, URLs stay, unknown targets drop with their subtree', () => {
        const lookup = cmsLookup([offers, websites]);
        const menu = resolveTree(
            [
                {
                    _key: 'a',
                    label: 'Offers',
                    target: { collection: 'page', id: 'offers' },
                    _children: [
                        { _key: 'b', target: { collection: 'page', id: 'websites' } },
                        {
                            _key: 'c',
                            label: 'Gone',
                            target: { collection: 'page', id: 'absent' },
                            _children: [{ _key: 'd', label: 'Below' }],
                        },
                    ],
                },
                { _key: 'e', label: 'Blog', url: 'https://example.com/blog' },
                { _key: 'f', label: 'Heading only' },
            ],
            { lookup, current: '/offers/websites' },
        );

        assert.deepEqual(
            menu.map((item) => [item.key, item.label, item.href, item.external, item.active]),
            [
                ['a', 'Offers', '/offers/', false, true],
                ['e', 'Blog', 'https://example.com/blog', true, false],
                ['f', 'Heading only', null, false, false],
            ],
        );
        assert.deepEqual(
            menu[0].children.map((item) => [item.key, item.label, item.href, item.active]),
            [['b', 'Websites', '/offers/websites/', true]],
            'the label falls back to the title; the item without target is gone with everything below it',
        );
    });
});
