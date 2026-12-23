import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createSearch, segmentNodes } from '../src/search.ts';
import { getSearchConfig } from '../src/search-config.ts';

/** The site search: the build reads where to search, the page asks the service. */

const BASE = 'http://cms.test/api/delivery';
const ENV = '01jfa3k7m2q8r9s0t1v2w3x4y5';

function answering(status: number, body: unknown) {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), init });

        return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof globalThis.fetch;

    return { fetch, calls };
}

describe('getSearchConfig', () => {
    it('reads the configuration with the delivery token', async () => {
        const data = { enabled: true, endpoint: 'http://search.localhost:8080', environment: ENV, locales: ['de', 'en'] };
        const { fetch, calls } = answering(200, { data });

        assert.deepEqual(await getSearchConfig({ baseUrl: BASE, token: 'rddel_x', fetch }), data);
        assert.equal(calls[0].url, `${BASE}/search`);
        assert.deepEqual(calls[0].init?.headers, { Authorization: 'Bearer rddel_x', Accept: 'application/json' });
    });

    it('says off without endpoint or environment, whatever enabled claims', async () => {
        const { fetch } = answering(200, { data: { enabled: true, endpoint: null, environment: ENV, locales: ['de'] } });

        assert.deepEqual(await getSearchConfig({ baseUrl: BASE, token: 't', fetch }), {
            enabled: false,
            endpoint: null,
            environment: null,
            locales: ['de'],
        });
    });

    it('builds without a search against an older CMS', async () => {
        const { fetch } = answering(404, { error: 'No route' });
        const warn = console.warn;
        console.warn = () => {};

        try {
            assert.equal(await getSearchConfig({ baseUrl: BASE, token: 't', fetch }), null);
        } finally {
            console.warn = warn;
        }
    });

    it('fails a build on a refused token', async () => {
        const { fetch } = answering(401, {});

        await assert.rejects(getSearchConfig({ baseUrl: BASE, token: 't', fetch }), /401/);
    });
});

describe('createSearch', () => {
    it('asks the service for one environment and one language', async () => {
        const answer = { query: 'anna', locale: 'en', total: 0, hits: [] };
        const { fetch, calls } = answering(200, answer);
        const search = createSearch({ endpoint: 'http://search.localhost:8080/', environment: ENV }, fetch);

        assert.deepEqual(await search.query('  anna  ', { locale: 'en', type: 'faq', limit: 5 }), answer);

        const url = new URL(calls[0].url);
        assert.equal(url.origin + url.pathname, `http://search.localhost:8080/v1/environments/${ENV}/search`);
        assert.deepEqual(Object.fromEntries(url.searchParams), { q: 'anna', locale: 'en', type: 'faq', limit: '5' });
    });

    it('cuts the query to what the service takes', async () => {
        const { fetch, calls } = answering(200, { query: '', locale: 'de', total: 0, hits: [] });

        await createSearch({ endpoint: 'http://s', environment: ENV }, fetch).query('x'.repeat(500), { locale: 'de' });

        assert.equal(new URL(calls[0].url).searchParams.get('q')?.length, 200);
    });

    it('gives null where the site has no search and throws on any other failure', async () => {
        const missing = answering(404, { error: 'No search for this site.' });
        assert.equal(await createSearch({ endpoint: 'http://s', environment: ENV }, missing.fetch).query('x', { locale: 'de' }), null);

        const down = answering(503, { error: 'The search is not available.' });
        await assert.rejects(
            createSearch({ endpoint: 'http://s', environment: ENV }, down.fetch).query('x', { locale: 'de' }),
            /503: The search is not available/,
        );
    });

    it('passes the abort signal on', async () => {
        const { fetch, calls } = answering(200, { query: 'x', locale: 'de', total: 0, hits: [] });
        const controller = new AbortController();

        await createSearch({ endpoint: 'http://s', environment: ENV }, fetch).query('x', { locale: 'de', signal: controller.signal });

        assert.equal(calls[0].init?.signal, controller.signal);
    });

    it('refuses a configuration without a search', () => {
        assert.throws(() => createSearch({ endpoint: null, environment: null }));
    });
});

describe('segmentNodes', () => {
    it('keeps markup as text and marks only matches', () => {
        assert.deepEqual(
            segmentNodes([
                { text: '<img src=x onerror=alert(1)> ', match: false },
                { text: 'Anna', match: true },
            ]),
            [
                { mark: false, text: '<img src=x onerror=alert(1)> ' },
                { mark: true, text: 'Anna' },
            ],
        );
    });
});
