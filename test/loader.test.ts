import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { cmsLoader } from '../src/loader.ts';

interface StoredEntry {
    id: string;
    data: Record<string, unknown>;
    digest?: string;
}

/**
 * The parts of LoaderContext this loader touches. Astro's own type carries a good deal more,
 * none of which is reached here.
 */
function contextDouble() {
    const entries = new Map<string, StoredEntry>();
    const meta = new Map<string, string>();
    const messages: string[] = [];

    const context = {
        collection: 'page',
        store: {
            clear: () => entries.clear(),
            set: (entry: StoredEntry) => entries.set(entry.id, entry),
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
        logger: {
            info: (message: string) => messages.push(message),
            warn: (message: string) => messages.push(message),
            error: (message: string) => messages.push(message),
            debug: (message: string) => messages.push(message),
        },
        generateDigest: (data: unknown) => `digest:${JSON.stringify(data)}`,
        parseData: async ({ data }: { id: string; data: Record<string, unknown> }) => data,
    };

    return { context, entries, meta, messages };
}

function jsonResponse(body: unknown, init: { status?: number; etag?: string } = {}): Response {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (init.etag) {
        headers.set('ETag', init.etag);
    }

    return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

/** What GET /locales answers for a project with one content locale. */
const ONE_LOCALE = {
    release: 3,
    draft: false,
    version: 'r3',
    activeRelease: true,
    data: { default: 'de', locales: ['de'], fallbacks: {} },
};

/** The structural fields load() puts under "cms" for the entry below. */
const CMS = {
    id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    slug: 'home',
    title: 'Home',
    type: 'page',
    publishedAt: null,
    updatedAt: null,
    locale: 'de',
    locales: { de: 'home' },
    defaultLocale: 'de',
    path: 'home',
    paths: { de: 'home' },
    parent: null,
};

const payload = {
    release: 3,
    draft: false,
    version: 'r3',
    data: [
        {
            id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
            slug: 'home',
            title: 'Home',
            type: 'page',
            publishedAt: '2026-10-28T12:00:00+00:00',
            updatedAt: null,
            locale: 'de',
            locales: { de: 'home' },
            data: { headline: 'Hello world', body: '<p>Text</p>' },
        },
    ],
};

describe('cmsLoader', () => {
    let calls: Array<{ url: string; headers: Headers }>;

    beforeEach(() => {
        calls = [];
    });

    /** Answers GET /locales itself, with one locale, and records every other call. */
    function fetchDouble(responder: (url: string) => Response | Promise<Response>) {
        return (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);

            if (url.endsWith('/locales')) {
                return jsonResponse(ONE_LOCALE);
            }

            calls.push({ url, headers: new Headers(init?.headers) });

            return responder(url);
        }) as typeof globalThis.fetch;
    }

    it('puts the fields of the content type at the top level', async () => {
        const { context, entries } = contextDouble();
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => jsonResponse(payload)),
        });

        await loader.load(context as never);

        const entry = entries.get('home');
        assert.ok(entry);
        assert.equal(entry.data.headline, 'Hello world');
        assert.equal(entry.data.body, '<p>Text</p>');
    });

    it('keeps the structural fields out of the way under "cms"', async () => {
        const { context, entries } = contextDouble();
        const collidingPayload = {
            ...payload,
            data: [{ ...payload.data[0], data: { title: 'A field called title' } }],
        };
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => jsonResponse(collidingPayload)),
        });

        await loader.load(context as never);

        const entry = entries.get('home');
        assert.equal(entry?.data.title, 'A field called title', 'the content type keeps its own field');
        assert.deepEqual(entry?.data.cms, { ...CMS, publishedAt: '2026-10-28T12:00:00+00:00' });
    });

    it('asks for the type it was configured with, with the token', async () => {
        const { context } = contextDouble();
        const loader = cmsLoader({
            type: 'blog post',
            baseUrl: 'http://cms/api/delivery/',
            token: 'rddel_x',
            fetch: fetchDouble(() => jsonResponse(payload)),
        });

        await loader.load(context as never);

        assert.equal(
            calls[0].url,
            'http://cms/api/delivery/entries?type=blog%20post&locale=de',
            'every locale of the project, without being asked',
        );
        assert.equal(calls[0].headers.get('Authorization'), 'Bearer rddel_x');
        assert.equal(calls[0].headers.has('If-None-Match'), false, 'nothing to revalidate on the first run');
    });

    it('remembers the ETag and sends it on the next run', async () => {
        const { context, meta } = contextDouble();
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => jsonResponse(payload, { etag: 'W/"r3-abc"' })),
        });

        await loader.load(context as never);
        assert.equal(meta.get('etag:de'), 'W/"r3-abc"');
        assert.equal(meta.get('version:de'), 'release 3');

        await loader.load(context as never);
        assert.equal(calls[1].headers.get('If-None-Match'), 'W/"r3-abc"');
    });

    it('leaves the store untouched when the release has not changed', async () => {
        const { context, entries, messages } = contextDouble();
        let answered = 0;
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() =>
                answered++ === 0 ? jsonResponse(payload, { etag: 'W/"r3-abc"' }) : new Response(null, { status: 304 }),
            ),
        });

        await loader.load(context as never);
        await loader.load(context as never);

        assert.equal(entries.size, 1, 'the entry from the first run is still there');
        assert.equal(entries.get('home')?.data.headline, 'Hello world');
        assert.match(messages.at(-1) ?? '', /unchanged \(release 3\)/);
    });

    /**
     * A draft target: no release number, the editorial working copy, nothing approved. The
     * loader is not configured for it — the environment the token belongs to decides.
     */
    it('keeps the id and the revision under cms, and the slug as the store id', async () => {
        const { context, entries } = contextDouble();
        const draftPayload = {
            release: null,
            draft: true,
            version: 'd-9f2c1a8e4b07',
            data: [
                {
                    ...payload.data[0],
                    id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
                    publishedAt: null,
                    updatedAt: '2026-12-02T10:14:03+00:00',
                },
            ],
        };
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => jsonResponse(draftPayload)),
        });

        await loader.load(context as never);

        const cms = entries.get('home')?.data.cms as Record<string, unknown>;
        assert.equal(cms.id, '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');
        assert.equal(cms.locale, 'de');
        assert.equal(cms.updatedAt, '2026-12-02T10:14:03+00:00');
    });

    it('reads a draft target, where there is no release number', async () => {
        const { context, entries, meta, messages } = contextDouble();
        const draftPayload = {
            release: null,
            draft: true,
            version: 'd-9f2c1a8e4b07',
            environment: 'draft',
            data: [{ ...payload.data[0], publishedAt: null }],
        };
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => jsonResponse(draftPayload, { etag: 'W/"d-9f2c1a8e4b07"' })),
        });

        await loader.load(context as never);

        assert.equal(entries.get('home')?.data.headline, 'Hello world');
        const cms = entries.get('home')?.data.cms as Record<string, unknown> | undefined;
        assert.equal(cms?.publishedAt, null, 'nobody approved this');
        assert.equal(meta.get('version:de'), 'draft d-9f2c1a8e4b07');
        assert.match(messages.at(-1) ?? '', /\(draft d-9f2c1a8e4b07\)/);
        assert.doesNotMatch(messages.at(-1) ?? '', /release null/);
    });

    it('revalidates a draft target against the fingerprint it remembered', async () => {
        const { context, messages } = contextDouble();
        let answered = 0;
        const draftPayload = { release: null, draft: true, version: 'd-aaa', data: payload.data };
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() =>
                answered++ === 0 ? jsonResponse(draftPayload, { etag: 'W/"d-aaa"' }) : new Response(null, { status: 304 }),
            ),
        });

        await loader.load(context as never);
        await loader.load(context as never);

        assert.equal(calls[1].headers.get('If-None-Match'), 'W/"d-aaa"');
        assert.match(messages.at(-1) ?? '', /unchanged \(draft d-aaa\)/);
    });

    it('drops entries that are gone from the new release', async () => {
        const { context, entries } = contextDouble();
        let answered = 0;
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() =>
                answered++ === 0 ? jsonResponse(payload) : jsonResponse({ release: 4, draft: false, version: 'r4', data: [] }),
            ),
        });

        await loader.load(context as never);
        assert.equal(entries.size, 1);

        await loader.load(context as never);
        assert.equal(entries.size, 0, 'a withdrawn entry has to disappear from the build too');
    });

    it('gives every entry a digest so unchanged ones can be skipped', async () => {
        const { context, entries } = contextDouble();
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => jsonResponse(payload)),
        });

        await loader.load(context as never);

        assert.ok(entries.get('home')?.digest);
    });

    it('explains a rejected token', async () => {
        const { context } = contextDouble();
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 'wrong',
            fetch: fetchDouble(() => new Response('', { status: 401 })),
        });

        await assert.rejects(() => loader.load(context as never), /rejected the token \(401\).*CMS_DELIVERY_TOKEN/s);
    });

    it('explains a project without an active release', async () => {
        const { context } = contextDouble();
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => new Response('', { status: 404 })),
        });

        await assert.rejects(() => loader.load(context as never), /no active release yet/);
    });

    it('passes on any other failure with its status', async () => {
        const { context } = contextDouble();
        const loader = cmsLoader({
            type: 'page',
            baseUrl: 'http://cms/api/delivery',
            token: 't',
            fetch: fetchDouble(() => new Response('broken', { status: 503 })),
        });

        await assert.rejects(() => loader.load(context as never), /answered 503.*broken/s);
    });

    it('says what to set when the configuration is missing', async () => {
        const { context } = contextDouble();
        delete process.env.CMS_DELIVERY_URL;
        delete process.env.CMS_DELIVERY_TOKEN;

        await assert.rejects(() => cmsLoader({ type: 'page' }).load(context as never), /CMS_DELIVERY_URL/);
        await assert.rejects(
            () => cmsLoader({ type: 'page', baseUrl: 'http://cms/api/delivery' }).load(context as never),
            /CMS_DELIVERY_TOKEN/,
        );
    });

    describe('createSchema', () => {
        const schemaPayload = {
            release: 7,
            data: [
                {
                    slug: 'page',
                    name: 'Page',
                    schemaVersion: 2,
                    schema: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['headline'],
                        properties: {
                            headline: { type: 'string', maxLength: 10 },
                            body: { type: 'string', contentMediaType: 'text/html' },
                        },
                    },
                },
                { slug: 'post', name: 'Post', schemaVersion: 1, schema: { type: 'object', properties: {} } },
            ],
        };

        /** cmsLoader returns Astro's Loader union, which does not surface createSchema by itself. */
        function createSchema(loader: ReturnType<typeof cmsLoader>) {
            return (
                loader as unknown as {
                    createSchema(): Promise<{
                        schema: { safeParse(value: unknown): { success: boolean } };
                        types: string;
                    }>;
                }
            ).createSchema();
        }

        function loaderFor(responder: (url: string) => Response, type = 'page') {
            return cmsLoader({ type, baseUrl: 'http://cms/api/delivery/', token: 'rddel_x', fetch: fetchDouble(responder) });
        }

        it('asks for the schemas of the project, with the token', async () => {
            await createSchema(loaderFor(() => jsonResponse(schemaPayload)));

            assert.equal(calls[0].url, 'http://cms/api/delivery/content-types');
            assert.equal(calls[0].headers.get('Authorization'), 'Bearer rddel_x');
        });

        it('returns the module Astro writes next to the collection', async () => {
            const { types } = await createSchema(loaderFor(() => jsonResponse(schemaPayload)));

            assert.match(types, /^export type Entry = \{$/m);
            assert.match(types, /headline: string;/);
            assert.match(types, /body\?: string;/, 'not in required, so optional');
            assert.match(types, /Content type "page", schema version 2, release 7\./);
        });

        it('returns a schema that fits what load() puts in the store', async () => {
            const { schema } = await createSchema(loaderFor(() => jsonResponse(schemaPayload)));
            const cms = CMS;

            assert.ok(schema.safeParse({ headline: 'Hello', cms }).success);
            assert.ok(!schema.safeParse({ cms }).success, 'headline is required');
            assert.ok(!schema.safeParse({ headline: 'far too long for ten', cms }).success);
        });

        it('asks for no block types when the content type has no block list', async () => {
            await createSchema(loaderFor(() => jsonResponse(schemaPayload)));

            assert.deepEqual(
                calls.map((call) => call.url),
                ['http://cms/api/delivery/content-types'],
            );
        });

        it('reads the block types for a block list and types each block', async () => {
            const withBlocks = {
                release: 7,
                data: [
                    {
                        slug: 'page',
                        name: 'Page',
                        schemaVersion: 3,
                        schema: { type: 'object', properties: { sections: { type: 'array', 'x-blocks': { types: ['hero'] } } } },
                    },
                ],
            };
            const blockTypes = {
                release: 7,
                data: [
                    {
                        slug: 'hero',
                        name: 'Hero',
                        schemaVersion: 1,
                        schema: { type: 'object', required: ['heading'], properties: { heading: { type: 'string' } } },
                    },
                ],
            };

            const { schema, types } = await createSchema(
                loaderFor((url) => jsonResponse(url.endsWith('/block-types') ? blockTypes : withBlocks)),
            );
            const cms = CMS;

            assert.equal(calls[1]?.url, 'http://cms/api/delivery/block-types');
            assert.match(types, /export type HeroBlock = \{/);
            assert.match(types, /sections\?: HeroBlock\[\];/);
            assert.ok(schema.safeParse({ cms, sections: [{ _type: 'hero', _key: 'a', heading: 'Hello' }] }).success);
            assert.ok(!schema.safeParse({ cms, sections: [{ _type: 'hero', _key: 'a' }] }).success);
        });

        it('names the content types there are when the slug is unknown', async () => {
            await assert.rejects(
                () => createSchema(loaderFor(() => jsonResponse(schemaPayload), 'missing')),
                /no content type "missing".*"page", "post"/s,
            );
        });

        it('says so when the project has no content types at all', async () => {
            await assert.rejects(() => createSchema(loaderFor(() => jsonResponse({ release: 1, data: [] }))), /no content types at all/);
        });

        it('explains a failure the same way load() does', async () => {
            await assert.rejects(() => createSchema(loaderFor(() => new Response('', { status: 401 }))), /rejected the token \(401\)/);
            await assert.rejects(() => createSchema(loaderFor(() => new Response('', { status: 404 }))), /no active release yet/);
        });
    });
});
