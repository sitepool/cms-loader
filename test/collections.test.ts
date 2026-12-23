import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { cmsCollections, getBlockTypes, getContentTypes, resetContentTypeCache } from '../src/collections.ts';

const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { headline: { type: 'string' } },
};

function contentTypes(activeRelease: boolean) {
    return {
        release: activeRelease ? 3 : null,
        draft: false,
        version: activeRelease ? 'r3' : 'none',
        activeRelease,
        data: [
            { slug: 'page', name: 'Page', schemaVersion: 1, schema },
            { slug: 'person', name: 'Person', schemaVersion: 2, schema },
        ],
    };
}

function fetchReturning(body: unknown, status = 200) {
    const calls: string[] = [];
    const fetch = (async (url: string | URL) => {
        calls.push(String(url));

        return new Response(JSON.stringify(body), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    }) as typeof globalThis.fetch;

    return { fetch, calls };
}

const connection = { baseUrl: 'http://cms.test/api/delivery/', token: 'rddel_test' };

describe('getContentTypes', () => {
    let savedUrl: string | undefined;
    let savedToken: string | undefined;

    beforeEach(() => {
        savedUrl = process.env.CMS_DELIVERY_URL;
        savedToken = process.env.CMS_DELIVERY_TOKEN;
        delete process.env.CMS_DELIVERY_URL;
        delete process.env.CMS_DELIVERY_TOKEN;
        resetContentTypeCache();
    });

    afterEach(() => {
        if (savedUrl === undefined) delete process.env.CMS_DELIVERY_URL;
        else process.env.CMS_DELIVERY_URL = savedUrl;
        if (savedToken === undefined) delete process.env.CMS_DELIVERY_TOKEN;
        else process.env.CMS_DELIVERY_TOKEN = savedToken;
        resetContentTypeCache();
    });

    it('reports an unconfigured project instead of failing', async () => {
        const result = await getContentTypes();

        assert.deepEqual(result, { configured: false, activeRelease: false, draft: false, types: [] });
    });

    it('refuses a half configuration', async () => {
        process.env.CMS_DELIVERY_URL = 'http://cms.test/api/delivery';

        await assert.rejects(getContentTypes(), /No delivery token/);
    });

    it('reads the types and whether a release is active', async () => {
        const { fetch, calls } = fetchReturning(contentTypes(false));

        const result = await getContentTypes({ ...connection, fetch });

        assert.equal(result.configured, true);
        assert.equal(result.activeRelease, false);
        assert.deepEqual(
            result.types.map((t) => t.slug),
            ['page', 'person'],
        );
        assert.deepEqual(calls, ['http://cms.test/api/delivery/content-types']);
    });

    it('says what a 401 means', async () => {
        const { fetch } = fetchReturning({}, 401);

        await assert.rejects(getContentTypes({ ...connection, fetch }), /rejected the token/);
    });

    it('asks only once per process when configured through the environment', async () => {
        process.env.CMS_DELIVERY_URL = 'http://cms.test/api/delivery';
        process.env.CMS_DELIVERY_TOKEN = 'rddel_test';
        const { fetch, calls } = fetchReturning(contentTypes(true));
        const original = globalThis.fetch;
        globalThis.fetch = fetch;

        try {
            await getContentTypes();
            await getContentTypes();
        } finally {
            globalThis.fetch = original;
        }

        assert.equal(calls.length, 1);
    });
});

describe('cmsCollections', () => {
    beforeEach(() => {
        delete process.env.CMS_DELIVERY_URL;
        delete process.env.CMS_DELIVERY_TOKEN;
        resetContentTypeCache();
    });

    it('defines nothing without a connection', async () => {
        assert.deepEqual(await cmsCollections(), {});
    });

    it('defines one collection per content type, named after its slug', async () => {
        const { fetch } = fetchReturning(contentTypes(true));

        const collections = await cmsCollections({ ...connection, fetch });

        assert.deepEqual(Object.keys(collections), ['page', 'person']);
        assert.equal(collections.page.type, 'content_layer');
    });

    it('loads no entries while no release is active, but keeps the schema', async () => {
        const { fetch, calls } = fetchReturning(contentTypes(false));

        const collections = await cmsCollections({ ...connection, fetch });
        const page = collections.page;
        assert.ok('loader' in page, 'a content-layer collection');
        const loader = page.loader as {
            load: (context: unknown) => Promise<void>;
            createSchema?: () => Promise<unknown>;
        };

        let cleared = false;
        const deleted: string[] = [];
        await loader.load({
            store: { clear: () => (cleared = true) },
            meta: { get: (key: string) => (key === 'locales' ? '["de"]' : undefined), delete: (key: string) => deleted.push(key) },
        });

        assert.equal(cleared, true);
        assert.deepEqual(deleted, ['etag:de', 'version:de', 'locales'], 'the ETags of what it lost');
        assert.equal(typeof loader.createSchema, 'function');
        assert.deepEqual(calls, ['http://cms.test/api/delivery/content-types'], 'No entry route is asked.');
    });
});

describe('getBlockTypes', () => {
    it('asks nothing when no content type has a block list', async () => {
        const { fetch, calls } = fetchReturning(contentTypes(true));

        assert.deepEqual(await getBlockTypes({ ...connection, fetch }), []);
        assert.deepEqual(calls, ['http://cms.test/api/delivery/content-types']);
    });

    it('reads the block types when a block list needs them', async () => {
        const calls: string[] = [];
        const fetch = (async (url: string | URL) => {
            calls.push(String(url));
            const body = String(url).endsWith('/block-types')
                ? { release: 3, data: [{ slug: 'hero', name: 'Hero', schemaVersion: 1, schema }] }
                : {
                      release: 3,
                      data: [
                          {
                              slug: 'page',
                              name: 'Page',
                              schemaVersion: 1,
                              schema: { type: 'object', properties: { sections: { type: 'array', 'x-blocks': { types: ['hero'] } } } },
                          },
                      ],
                  };

            return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }) as typeof globalThis.fetch;

        assert.deepEqual(
            (await getBlockTypes({ ...connection, fetch })).map((type) => type.slug),
            ['hero'],
        );
        assert.equal(calls[1], 'http://cms.test/api/delivery/block-types');
    });

    it('is empty without a connection', async () => {
        const savedUrl = process.env.CMS_DELIVERY_URL;
        const savedToken = process.env.CMS_DELIVERY_TOKEN;
        delete process.env.CMS_DELIVERY_URL;
        delete process.env.CMS_DELIVERY_TOKEN;
        resetContentTypeCache();
        try {
            assert.deepEqual(await getBlockTypes(), []);
        } finally {
            if (savedUrl !== undefined) process.env.CMS_DELIVERY_URL = savedUrl;
            if (savedToken !== undefined) process.env.CMS_DELIVERY_TOKEN = savedToken;
            resetContentTypeCache();
        }
    });
});
