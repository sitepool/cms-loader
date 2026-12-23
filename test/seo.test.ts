import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
    AI_TRAINING_CRAWLERS,
    cmsRobots,
    cmsSitemap,
    disallows,
    readHead,
    robotsTxt,
    sitemapFiles,
    sitemapPages,
    type CmsRobotsOptions,
    type CmsSitemapOptions,
} from '../src/seo.ts';

const SITE = 'https://example.com';
const page = (head = '', body = '') => `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${body}</body></html>`;
const canonical = (href: string) => `<link rel="canonical" href="${href}">`;
const locs = (pages: Record<string, string>) =>
    sitemapPages(Object.entries(pages).map(([url, html]) => ({ url: SITE + url, html }))).pages.map(({ loc }) => loc.replace(SITE, ''));

describe('readHead()', () => {
    it('reads the attributes in any order, quoting and case', () => {
        assert.deepEqual(
            readHead(
                page(`
            <META content='INDEX, NoIndex' NAME=robots>
            <link href='/a/?x=1&amp;y=2' rel=canonical />
            <link hreflang="de" href="/a/" rel="alternate">
            <link rel="alternate" type="application/rss+xml" href="/rss.xml">
            <meta content="2026-12-01T10:00:00+01:00" name="sitepool:modified"/>
        `),
            ),
            {
                noindex: true,
                canonical: '/a/?x=1&y=2',
                alternates: [{ hreflang: 'de', href: '/a/' }],
                modified: '2026-12-01T10:00:00+01:00',
            },
        );
    });

    it('reads the head only, and neither comments nor scripts', () => {
        const noindex = '<meta name="robots" content="noindex">';
        const head = readHead(
            page(`<!-- ${noindex} </head> --><script>const x = '</head>${noindex}';</script>${canonical('/a/')}`, noindex),
        );

        assert.equal(head.noindex, false);
        assert.equal(head.canonical, '/a/');
    });

    for (const [content, expected] of Object.entries({
        none: true,
        'noindex,follow': true,
        'noarchive, noindex': true,
        'index, follow': false,
        nofollow: false,
        'max-image-preview:none': false,
        '': false,
    })) {
        it(`robots "${content}" ${expected ? 'leaves the page out' : 'keeps it'}`, () => {
            assert.equal(readHead(page(`<meta name="robots" content="${content}">`)).noindex, expected);
        });
    }
});

describe('sitemapPages()', () => {
    it('keeps what search engines may have, by address', () => {
        const result = sitemapPages([
            { url: `${SITE}/b/`, html: page(canonical(`${SITE}/b/`)) },
            { url: `${SITE}/without/`, html: page() },
            { url: `${SITE}/a/`, html: page(canonical('/a')) },
            { url: `${SITE}/secret/`, html: page('<meta name="robots" content="noindex">') },
            { url: `${SITE}/copy/`, html: page(canonical('/b/')) },
            { url: `${SITE}/foreign/`, html: page(canonical('https://other.example/foreign/')) },
        ]);

        assert.deepEqual(result, {
            pages: [`${SITE}/a`, `${SITE}/b/`, `${SITE}/without/`].map((loc) => ({ loc, lastmod: null, alternates: [] })),
            noindex: 1,
            elsewhere: 2,
        });
    });

    it('takes the spellings of one address for the same page', () => {
        assert.deepEqual(
            locs({
                '/about.html': page(canonical('/about')),
                '/': page(canonical('/index.html')),
                '/caf%C3%A9/': page(canonical('/café/')),
            }),
            ['/about', '/caf%C3%A9/', '/index.html'],
        );
    });

    it('has the date the page names, and none rather than a wrong one', () => {
        const dated = (value: string) =>
            sitemapPages([{ url: `${SITE}/`, html: page(`<meta name="sitepool:modified" content="${value}">`) }]).pages[0]?.lastmod;

        assert.equal(dated('2026-12-01T10:00:00+01:00'), '2026-12-01T09:00:00Z');
        assert.equal(dated('yesterday'), null);
        assert.equal(dated(''), null);
    });

    it('offers the language versions that are in the sitemap themselves', () => {
        const versions = (...codes: string[]) =>
            page(
                codes
                    .map(
                        (code) =>
                            `<link rel="alternate" hreflang="${code}" href="${code === 'en' ? '/en/about/' : code === 'fr' ? '/fr/about/' : '/about-us/'}">`,
                    )
                    .join(''),
            );
        const pages = {
            '/about-us/': versions('de', 'en', 'fr', 'x-default'),
            '/en/about/': versions('de', 'en', 'fr', 'x-default'),
            '/fr/about/': page('<meta name="robots" content="noindex">'),
        };
        const {
            pages: [english, german],
        } = sitemapPages(Object.entries(pages).map(([url, html]) => ({ url: SITE + url, html })));

        const expected = [
            { hreflang: 'de', href: `${SITE}/about-us/` },
            { hreflang: 'en', href: `${SITE}/en/about/` },
            { hreflang: 'x-default', href: `${SITE}/about-us/` },
        ];
        assert.deepEqual(german?.alternates, expected);
        assert.deepEqual(english?.alternates, expected);
        assert.deepEqual(
            sitemapPages([{ url: `${SITE}/about-us/`, html: pages['/about-us/'] }]).pages[0]?.alternates,
            [],
            'a page alone with itself has no versions',
        );
    });
});

describe('sitemapFiles()', () => {
    const pages = (count: number) => Array.from({ length: count }, (_, i) => ({ loc: `${SITE}/${i}/`, lastmod: null, alternates: [] }));

    it('writes valid XML', () => {
        const files = sitemapFiles(
            [{ loc: `${SITE}/a/?x=1&y='2'`, lastmod: '2026-12-01T09:00:00Z', alternates: [{ hreflang: 'en', href: `${SITE}/en/?a&b` }] }],
            `${SITE}/`,
        );

        assert.deepEqual(files, {
            'sitemap.xml':
                '<?xml version="1.0" encoding="UTF-8"?>\n' +
                '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n' +
                '<url><loc>https://example.com/a/?x=1&amp;y=&apos;2&apos;</loc><lastmod>2026-12-01T09:00:00Z</lastmod>' +
                '<xhtml:link rel="alternate" hreflang="en" href="https://example.com/en/?a&amp;b"/></url>\n</urlset>\n',
        });
    });

    it('becomes an index beyond 10,000 pages', () => {
        assert.deepEqual(Object.keys(sitemapFiles(pages(10_000), `${SITE}/`)), ['sitemap.xml']);

        const files = sitemapFiles(pages(10_001), `${SITE}/base/`);
        assert.deepEqual(Object.keys(files), ['sitemap.xml', 'sitemap-1.xml', 'sitemap-2.xml']);
        assert.deepEqual(
            [...(files['sitemap.xml'] as string).matchAll(/<sitemap><loc>([^<]+)/g)].map(([, loc]) => loc),
            [`${SITE}/base/sitemap-1.xml`, `${SITE}/base/sitemap-2.xml`],
        );
        assert.equal((files['sitemap-1.xml'] as string).match(/<url>/g)?.length, 10_000);
        assert.equal((files['sitemap-2.xml'] as string).match(/<url>/g)?.length, 1);
    });

    it('writes nothing without a page', () => {
        assert.deepEqual(sitemapFiles([], `${SITE}/`), {});
    });
});

describe('cmsSitemap()', () => {
    /** Runs the hooks the way Astro does, over a directory of built files. */
    async function build(
        files: Record<string, string>,
        { options = { draft: false } as CmsSitemapOptions, site = SITE as string | null, base = '/' } = {},
    ) {
        const root = await mkdtemp(path.join(tmpdir(), 'sitemap-'));
        for (const [name, content] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(root, name)), { recursive: true });
            await writeFile(path.join(root, name), content);
        }
        const log: string[] = [];
        const logger = { info: (line: string) => log.push(line), warn: (line: string) => log.push(line) };
        const pages = Object.keys(files)
            .filter((name) => !name.startsWith('sitemap'))
            .map((name) => ({ pathname: name.replace(/(?:^|\/)index\.html$/, '/').replace(/^\/$|\.html$/, '') }));
        const { hooks } = cmsSitemap(options) as never as { hooks: Record<string, (context: unknown) => Promise<void>> };
        await hooks['astro:config:done']?.({ config: { site: site ?? undefined, base } });
        await hooks['astro:build:done']?.({ dir: pathToFileURL(`${root}/`), pages, logger });
        const written = (await readdir(root)).filter((name) => name.startsWith('sitemap'));

        return {
            log: log.join('\n'),
            written,
            sitemap: written.includes('sitemap.xml') ? await readFile(path.join(root, 'sitemap.xml'), 'utf8') : '',
        };
    }
    const paths = (sitemap: string) => [...sitemap.matchAll(/<loc>([^<]+)/g)].map(([, loc]) => loc);

    it('lists the pages in either build format, without error pages and feeds', async () => {
        const { sitemap, log } = await build(
            {
                'index.html': page(),
                'café menu/index.html': page(),
                'contact.html': page(),
                '404.html': page(),
                '500.html': page(),
                'rss.xml': '<rss/>',
                'internal/index.html': page('<meta name="robots" content="noindex">'),
            },
            { base: '/base' },
        );

        assert.deepEqual(paths(sitemap), [`${SITE}/base/`, `${SITE}/base/caf%C3%A9%20menu/`, `${SITE}/base/contact.html`]);
        assert.equal(log, 'sitemap.xml: 3 pages (left out: 1 with noindex)');
    });

    it('leaves a sitemap of the project alone', async () => {
        const { sitemap, log } = await build({ 'index.html': page(), 'sitemap.xml': '<own/>' });

        assert.equal(sitemap, '<own/>');
        assert.match(log, /stays as it is/);
    });

    it('writes none for a draft, as the delivery API says it', async () => {
        const fetch = async () => Response.json({ activeRelease: true, draft: true, data: [] });
        const { written, log } = await build(
            { 'index.html': page() },
            { options: { baseUrl: 'http://cms-draft/api/delivery', token: 't', fetch: fetch as never } },
        );

        assert.deepEqual(written, []);
        assert.match(log, /draft/);
    });

    it('writes none without a page or without an address', async () => {
        assert.deepEqual((await build({ '404.html': page() })).written, []);

        const { written, log } = await build({ 'index.html': page() }, { site: null });
        assert.deepEqual(written, []);
        assert.match(log, /set "site"/);
    });
});

describe('robotsTxt()', () => {
    it('allows everything and names the sitemap', () => {
        assert.equal(
            robotsTxt({ sitemap: `${SITE}/sitemap.xml` }),
            'User-agent: *\nDisallow:\n\nSitemap: https://example.com/sitemap.xml\n',
        );
        assert.equal(robotsTxt(), 'User-agent: *\nDisallow:\n');
    });

    it('blocks paths and the crawlers that collect training data, each in its own group', () => {
        assert.equal(
            robotsTxt({ disallow: ['/internal/', '/*?sort='], aiTraining: false, sitemap: `${SITE}/sitemap.xml` }),
            [
                'User-agent: *',
                'Disallow: /internal/',
                'Disallow: /*?sort=',
                '',
                ...AI_TRAINING_CRAWLERS.map((name) => `User-agent: ${name}`),
                'Disallow: /',
                '',
                'Sitemap: https://example.com/sitemap.xml',
                '',
            ].join('\n'),
        );
    });

    it('leaves the crawlers alone that link to the website', () => {
        for (const name of [
            'OAI-SearchBot',
            'ChatGPT-User',
            'Claude-SearchBot',
            'Claude-User',
            'meta-webindexer',
            'Googlebot',
            'Applebot',
            'bingbot',
        ]) {
            assert.ok(!(AI_TRAINING_CRAWLERS as readonly string[]).includes(name), name);
        }
    });
});

describe('disallows()', () => {
    for (const [rule, address, expected] of [
        ['/internal/', '/internal/prices/', true],
        ['/internal/', '/internal', false],
        ['/internal', '/internals/', true],
        ['/a/', '/b/a/', false],
        ['/*/print/', '/blog/print/', true],
        ['/*.pdf$', '/a/b.pdf', true],
        ['/*.pdf$', '/a/b.pdf?x', false],
        ['/*?sort=', '/list/?sort=a', true],
        ['/a.b/', '/aXb/', false],
        ['/café/', '/caf%c3%a9/menu/', true],
        ['/caf%C3%A9/', '/café/', true],
        ['/', '/', true],
    ] as const) {
        it(`${rule} ${expected ? 'covers' : 'does not cover'} ${address}`, () => assert.equal(disallows(rule, address), expected));
    }
});

describe('cmsRobots()', () => {
    /** Both integrations in the order of the starters, over a directory of built files. */
    async function build(
        files: Record<string, string>,
        { options = {} as CmsRobotsOptions, site = SITE as string | null, base = '/', withSitemap = true } = {},
    ) {
        const root = await mkdtemp(path.join(tmpdir(), 'robots-'));
        for (const [name, content] of Object.entries(files)) {
            await mkdir(path.dirname(path.join(root, name)), { recursive: true });
            await writeFile(path.join(root, name), content);
        }
        const info: string[] = [];
        const warnings: string[] = [];
        const logger = { info: (line: string) => info.push(line), warn: (line: string) => warnings.push(line) };
        const pages = Object.keys(files)
            .filter((name) => name.endsWith('.html'))
            .map((name) => ({ pathname: name.replace(/(?:^|\/)index\.html$/, '/').replace(/^\/$|\.html$/, '') }));
        for (const integration of [
            ...(withSitemap ? [cmsSitemap({ draft: false, ...options })] : []),
            cmsRobots({ draft: false, ...options }),
        ]) {
            const { hooks } = integration as never as { hooks: Record<string, (context: unknown) => Promise<void>> };
            await hooks['astro:config:done']?.({ config: { site: site ?? undefined, base } });
            await hooks['astro:build:done']?.({ dir: pathToFileURL(`${root}/`), pages, logger });
        }
        const robots = (await readdir(root)).includes('robots.txt') ? await readFile(path.join(root, 'robots.txt'), 'utf8') : null;

        return { info: info.join('\n'), warnings: warnings.join('\n'), robots };
    }
    const noindex = page('<meta name="robots" content="noindex">');

    it('names the sitemap the build has, and none it does not have', async () => {
        assert.equal((await build({ 'index.html': page() })).robots, `User-agent: *\nDisallow:\n\nSitemap: ${SITE}/sitemap.xml\n`);
        assert.equal(
            (await build({ 'index.html': page() }, { base: '/base' })).robots?.split('\n').at(-2),
            `Sitemap: ${SITE}/base/sitemap.xml`,
        );

        for (const { robots, info } of [
            await build({ 'index.html': noindex }),
            await build({ 'index.html': page() }, { withSitemap: false }),
            await build({ 'index.html': page() }, { site: null }),
        ]) {
            assert.equal(robots, 'User-agent: *\nDisallow:\n');
            assert.match(info, /no sitemap to name/);
        }
    });

    it('leaves a robots.txt of the project alone and says when it does not name the sitemap', async () => {
        const bare = await build(
            { 'index.html': page(), 'robots.txt': 'User-agent: *\nDisallow: /alt/\n' },
            { options: { aiTraining: false } },
        );
        assert.equal(bare.robots, 'User-agent: *\nDisallow: /alt/\n');
        assert.match(bare.warnings, /add the line "Sitemap: https:\/\/example\.com\/sitemap\.xml"/);

        assert.equal((await build({ 'index.html': page(), 'robots.txt': 'sitemap: https://example.com/own.xml' })).warnings, '');
        assert.equal((await build({ 'index.html': page(), 'robots.txt': '' }, { withSitemap: false })).warnings, '', 'nothing to name');
    });

    it('warns where a blocked path cancels a noindex', async () => {
        const files = {
            'index.html': page(),
            'internal/index.html': page(),
            'internal/café/index.html': noindex,
            'external/index.html': noindex,
        };
        const { robots, warnings } = await build(files, { options: { disallow: ['/internal/'] } });
        assert.match(robots ?? '', /^User-agent: \*\nDisallow: \/internal\/\n/);
        assert.match(warnings, /noindex has no effect on \/internal\/café\/:/);

        assert.equal((await build(files, { options: { disallow: ['/other/'] } })).warnings, '');
        assert.equal((await build(files)).warnings, '');
        assert.match((await build(files, { site: null, options: { disallow: ['/internal/'] } })).warnings, /noindex has no effect/);
    });

    it('refuses a rule that would not be one', () => {
        for (const rule of ['internal/', '', '/a b/', '/a\nAllow: /', '/a#b']) {
            assert.throws(() => cmsRobots({ disallow: [rule] }), /no path to block/, JSON.stringify(rule));
        }
    });

    it('writes none for a draft, as the delivery API says it', async () => {
        const fetch = async () => Response.json({ activeRelease: true, draft: true, data: [] });
        const { robots, info } = await build(
            { 'index.html': page() },
            { options: { draft: undefined, baseUrl: 'http://cms-draft/api/delivery', token: 't', fetch: fetch as never } },
        );

        assert.equal(robots, null);
        assert.match(info, /draft build: no robots\.txt/);
    });
});
