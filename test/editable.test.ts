import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';

import { cmsAttrs, cmsManifest, manifestPathFor, processPage, widgetFor } from '../src/editable.ts';
import type { DeliveryContentType } from '../src/types.ts';

/**
 * Edit markers and per-page manifests. The one promise that matters most is the second
 * describe block: a build that is not a draft build carries nothing of this.
 */

const ID = '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const REV = '2026-12-02T10:14:03+00:00';
const CMS = { id: ID, slug: 'home', title: 'Home', type: 'page', publishedAt: null, updatedAt: REV, locale: 'de' };

const TYPES: DeliveryContentType[] = [
    {
        slug: 'page',
        name: 'Page',
        schemaVersion: 1,
        schema: {
            type: 'object',
            properties: {
                headline: { type: 'string' },
                body: { type: 'string', contentMediaType: 'text/html' },
                image: { type: 'string', 'x-asset': { kind: 'image' } },
                gallery: { type: 'array', items: { type: 'string', 'x-asset': { kind: 'image' } } },
            },
        },
    },
];

const page = (body: string) => `<!DOCTYPE html><html><head><title>T</title></head><body>${body}</body></html>`;
const marker = (field: string, rev = REV) => `data-cms="page/${ID}#${field}@${rev}~de"`;

const options = { types: TYPES, page: '/home/', manifestUrl: '/__cms/home/index.json', builtAt: '2026-12-02T10:20:00.000Z' };

describe('cmsAttrs', () => {
    it('marks a field with type, id, field and revision in one attribute', () => {
        assert.deepEqual(cmsAttrs({ data: { cms: CMS } }, 'headline'), { 'data-cms': `page/${ID}#headline@${REV}~de` });
        assert.deepEqual(cmsAttrs({ cms: CMS }, '$title'), { 'data-cms': `page/${ID}#$title@${REV}~de` }, 'data instead of the entry');
        assert.deepEqual(cmsAttrs(CMS, 'body'), { 'data-cms': `page/${ID}#body@${REV}~de` }, 'the cms object itself');
    });

    it('leaves the revision empty on a release, where there is none', () => {
        assert.deepEqual(cmsAttrs({ ...CMS, updatedAt: null }, 'headline'), { 'data-cms': `page/${ID}#headline@~de` });
    });

    it('marks one item of a list with its position', () => {
        assert.deepEqual(cmsAttrs(CMS, 'gallery', 2), { 'data-cms': `page/${ID}#gallery/2@${REV}~de` });
        assert.deepEqual(cmsAttrs(CMS, 'gallery', 0), { 'data-cms': `page/${ID}#gallery/0@${REV}~de` }, 'zero is a position');
        assert.deepEqual(cmsAttrs(CMS, 'gallery', -1), { 'data-cms': `page/${ID}#gallery@${REV}~de` }, 'no position, the whole list');
        assert.deepEqual(cmsAttrs(CMS, 'gallery', 1.5), { 'data-cms': `page/${ID}#gallery@${REV}~de` });
    });

    it('marks nothing without an entry — a bare build', () => {
        assert.deepEqual(cmsAttrs({}, 'headline'), {});
        assert.deepEqual(cmsAttrs(undefined, 'headline'), {});
    });
});

describe('a build that is not a draft build', () => {
    it('removes every marker and writes no manifest', () => {
        const html = page(`<h1 ${marker('$title')}>Home</h1><div class="x" ${marker('body')}><p>Hi</p></div>`);
        const result = processPage(html, { ...options, draft: false });

        assert.equal(result.manifest, null);
        assert.equal(result.html, page('<h1>Home</h1><div class="x"><p>Hi</p></div>'), 'every other byte as Astro wrote it');
        assert.doesNotMatch(result.html, /data-cms|cms-manifest/);
    });
});

describe('a draft build', () => {
    it('turns markers into ids, writes the manifest and names it in the head', () => {
        const html = page(`<h1 ${marker('$title')}>Home</h1><div ${marker('body')}><p>Hi</p></div><img ${marker('image')} src="x">`);
        const result = processPage(html, { ...options, draft: true });

        assert.match(result.html, new RegExp(`<h1 data-cms-id="page/${ID}#\\$title~1">`));
        assert.match(result.html, /<meta name="cms-manifest" content="\/__cms\/home\/index.json"><\/head>/);
        assert.doesNotMatch(result.html, /data-cms="/);
        assert.deepEqual(result.manifest, {
            page: '/home/',
            builtAt: '2026-12-02T10:20:00.000Z',
            fields: [
                {
                    id: `page/${ID}#$title~1`,
                    type: 'page',
                    entry: ID,
                    field: '$title',
                    path: [],
                    index: null,
                    widget: 'text',
                    rev: REV,
                    locale: 'de',
                },
                {
                    id: `page/${ID}#body~1`,
                    type: 'page',
                    entry: ID,
                    field: 'body',
                    path: [],
                    index: null,
                    widget: 'richtext',
                    rev: REV,
                    locale: 'de',
                },
                {
                    id: `page/${ID}#image~1`,
                    type: 'page',
                    entry: ID,
                    field: 'image',
                    path: [],
                    index: null,
                    widget: 'asset',
                    rev: REV,
                    locale: 'de',
                },
            ],
        });
    });

    it('counts a field that appears twice on the page, in document order', () => {
        const result = processPage(page(`<p ${marker('headline')}>a</p><p ${marker('headline')}>b</p>`), { ...options, draft: true });

        assert.deepEqual(
            result.manifest?.fields.map((f) => f.id),
            [`page/${ID}#headline~1`, `page/${ID}#headline~2`],
        );
    });

    it('gives a field the schema does not know no widget, so the extension links to the CMS', () => {
        const result = processPage(page(`<p ${marker('missing')}>a</p>`), { ...options, draft: true });

        assert.equal(result.manifest?.fields[0].widget, null);
    });

    it('drops an unreadable marker and says so', () => {
        const result = processPage(page('<p data-cms="broken">a</p>'), { ...options, draft: true });

        assert.equal(result.manifest, null, 'nothing readable left on the page');
        assert.equal(result.html, page('<p>a</p>'));
        assert.deepEqual(result.invalid, ['broken']);
    });

    it('reads a marker whose value Astro escaped', () => {
        const result = processPage(page(`<p data-cms="page/${ID}#headline@2026-12-02T10:14:03&#43;00:00~de">a</p>`), {
            ...options,
            draft: true,
        });

        assert.equal(result.manifest?.fields[0].rev, REV);
    });

    it('gives a list item its position and the widget of the items', () => {
        const html = page(`<ul ${marker('gallery')}><li ${marker('gallery/0')}>a</li><li ${marker('gallery/1')}>b</li></ul>`);
        const fields = processPage(html, { ...options, draft: true }).manifest?.fields;

        assert.deepEqual(
            fields?.map((f) => [f.id, f.field, f.index, f.widget]),
            [
                [`page/${ID}#gallery~1`, 'gallery', null, 'list'],
                [`page/${ID}#gallery/0~1`, 'gallery', 0, 'asset'],
                [`page/${ID}#gallery/1~1`, 'gallery', 1, 'asset'],
            ],
        );
    });

    it('gives a position on a field that is no list no widget', () => {
        const fields = processPage(page(`<p ${marker('headline/0')}>a</p><p ${marker('$title/0')}>b</p>`), { ...options, draft: true })
            .manifest?.fields;

        assert.deepEqual(
            fields?.map((f) => f.widget),
            [null, null],
        );
    });

    describe('inside blocks and object lists', () => {
        const blockTypes = {
            hero: { type: 'object', properties: { heading: { type: 'string' }, image: { type: 'string', 'x-asset': {} } } },
            text: { type: 'object', properties: { heading: { type: 'string' }, image: { type: 'string', contentMediaType: 'text/html' } } },
        };
        const types: DeliveryContentType[] = [
            {
                ...TYPES[0]!,
                schema: {
                    type: 'object',
                    properties: {
                        sections: { type: 'array', 'x-blocks': { types: ['hero', 'text'] } },
                        figures: { type: 'array', items: { type: 'object', properties: { value: { type: 'integer' } } } },
                    },
                },
            },
        ];

        it('writes the path with keys', () => {
            assert.deepEqual(cmsAttrs(CMS, ['sections', 'k3f9a2c1', 'heading']), {
                'data-cms': `page/${ID}#sections/k3f9a2c1/heading@${REV}~de`,
            });
            assert.deepEqual(cmsAttrs(CMS, ['sections', 'k3f9a2c1', 'gallery'], 2), {
                'data-cms': `page/${ID}#sections/k3f9a2c1/gallery/2@${REV}~de`,
            });
        });

        it('reads the path back and finds the widget the block types agree on', () => {
            const html = page(
                `<h2 ${marker('sections/k3f9a2c1/heading')}>a</h2><img ${marker('sections/k3f9a2c1/image')}><b ${marker('figures/a1b2c3d4/value')}>3</b><section ${marker('sections/1')}></section>`,
            );
            const fields = processPage(html, { ...options, types, blockTypes, draft: true }).manifest?.fields;

            assert.deepEqual(
                fields?.map((f) => [f.id, f.field, f.path, f.index, f.widget]),
                [
                    [`page/${ID}#sections/k3f9a2c1/heading~1`, 'sections', ['k3f9a2c1', 'heading'], null, 'text'],
                    [`page/${ID}#sections/k3f9a2c1/image~1`, 'sections', ['k3f9a2c1', 'image'], null, null],
                    [`page/${ID}#figures/a1b2c3d4/value~1`, 'figures', ['a1b2c3d4', 'value'], null, 'integer'],
                    [`page/${ID}#sections/1~1`, 'sections', [], 1, null],
                ],
            );
        });

        it('takes a key of digits in the middle for a key', () => {
            const fields = processPage(page(`<h2 ${marker('sections/12345678/heading')}>a</h2>`), {
                ...options,
                types,
                blockTypes,
                draft: true,
            }).manifest?.fields;

            assert.deepEqual([fields?.[0]?.path, fields?.[0]?.index], [['12345678', 'heading'], null]);
        });

        it('refuses a path that does not start at a field', () => {
            assert.deepEqual(processPage(page(`<p ${marker('sections//heading')}>a</p>`), { ...options, draft: true }).invalid, [
                `page/${ID}#sections//heading@${REV}~de`,
            ]);
        });
    });

    it('leaves a page without markers alone', () => {
        const html = page('<p data-cms-id="already-there">a</p>');

        assert.deepEqual(processPage(html, { ...options, draft: true }), { html, manifest: null, invalid: [] });
    });
});

describe('manifestPathFor', () => {
    it('covers the start page, both build formats and a base', () => {
        assert.equal(manifestPathFor(''), '/__cms/index.json');
        assert.equal(manifestPathFor('home/'), '/__cms/home/index.json');
        assert.equal(manifestPathFor('home'), '/__cms/home/index.json');
        assert.equal(manifestPathFor('blog/one/', '/docs'), '/docs/__cms/blog/one/index.json');
    });
});

/**
 * The same cases as widgetFor() of the CMS editor (cmsSchema.js). If one of these changes there, it
 * has to change here.
 */
describe('widgetFor', () => {
    const cases: [unknown, string | null][] = [
        [{ type: 'string' }, 'text'],
        [{ type: 'string', contentMediaType: 'text/plain' }, 'textarea'],
        [{ type: 'string', contentMediaType: 'text/html' }, 'richtext'],
        [{ type: 'string', enum: ['a'] }, 'select'],
        [{ type: 'string', format: 'date' }, 'date'],
        [{ type: 'string', format: 'date-time' }, 'datetime'],
        [{ type: 'string', format: 'email' }, 'email'],
        [{ type: 'string', format: 'uri' }, 'url'],
        [{ type: 'string', format: 'unknown' }, null],
        [{ type: 'string', 'x-reference': { contentType: 'page' }, enum: ['a'] }, 'reference'],
        [{ type: 'string', 'x-asset': {} }, 'asset'],
        [{ type: 'integer' }, 'integer'],
        [{ type: 'number' }, 'number'],
        [{ type: 'boolean' }, 'boolean'],
        [{ type: 'array', items: { type: 'string' } }, 'list'],
        [{ type: 'array', items: { type: 'array' } }, null],
        [{ type: 'object' }, null],
        [undefined, null],
    ];

    for (const [field, widget] of cases) {
        it(`${JSON.stringify(field)} → ${widget}`, () => {
            assert.equal(widgetFor(field as never), widget);
        });
    }
});

describe('cmsManifest()', () => {
    async function build(draft: boolean) {
        const root = await mkdtemp(join(tmpdir(), 'cms-manifest-'));
        await mkdir(join(root, 'home'));
        await writeFile(join(root, 'index.html'), page('<p>Overview</p>'));
        await writeFile(join(root, 'home', 'index.html'), page(`<h1 ${marker('$title')}>Home</h1>`));

        const fetch = async () => new Response(JSON.stringify({ release: null, draft, data: TYPES }), { status: 200 });
        const integration = cmsManifest({ baseUrl: 'http://cms/api/delivery', token: 't', fetch: fetch as never });
        const logger = { info: () => {}, warn: () => {} };
        const hooks = integration.hooks as Record<string, (arg: unknown) => unknown>;

        await hooks['astro:config:done']({ config: { base: '/' } });
        await hooks['astro:build:done']({
            dir: pathToFileURL(`${root}/`),
            pages: [{ pathname: '' }, { pathname: 'home/' }, { pathname: 'feed.xml' }],
            logger,
        });

        return root;
    }

    it('writes the manifest on a draft build, asking the delivery API whether it is one', async () => {
        const root = await build(true);

        const manifest = JSON.parse(await readFile(join(root, '__cms', 'home', 'index.json'), 'utf8'));
        assert.equal(manifest.fields[0].field, '$title');
        assert.match(await readFile(join(root, 'home', 'index.html'), 'utf8'), /cms-manifest/);
        await assert.rejects(readFile(join(root, '__cms', 'index.json')), 'no manifest for a page without markers');
    });

    it('strips the page on any other build and writes nothing next to it', async () => {
        const root = await build(false);

        assert.doesNotMatch(await readFile(join(root, 'home', 'index.html'), 'utf8'), /data-cms|cms-manifest/);
        await assert.rejects(readFile(join(root, '__cms', 'home', 'index.json')));
    });
});
