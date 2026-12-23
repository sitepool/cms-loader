import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AstroIntegration } from 'astro';
import { getContentTypes } from './collections.ts';
import { decodeAttribute, escapeAttribute, findHtml } from './html.ts';
import type { CmsConnectionOptions } from './types.ts';

/**
 * The sitemap, read from the finished HTML rather than from the
 * entries in the CMS: so it has the pages a developer built by hand, and `noindex` counts
 * whoever set it. And the `robots.txt` that names it.
 */

/** The meta tag a template writes with the entry's `cms.publishedAt`; it becomes `<lastmod>`. */
export const MODIFIED_META = 'sitepool:modified';

/** Pages per file. The protocol allows 50,000 and 50 MB, and with many languages the weight comes first. */
export const PAGES_PER_SITEMAP = 10_000;

export interface PageHead {
    /** `<meta name="robots">` says `noindex` or `none`. */
    noindex: boolean;
    canonical: string | null;
    alternates: { hreflang: string; href: string }[];
    modified: string | null;
}

export interface SitemapPage {
    loc: string;
    /** ISO 8601, or null: no date is better than a wrong one. */
    lastmod: string | null;
    alternates: { hreflang: string; href: string }[];
}

export interface SitemapPages {
    pages: SitemapPage[];
    /** Left out because of `noindex`. */
    noindex: number;
    /** Left out because their canonical names another address. */
    elsewhere: number;
}

/** Reads what the sitemap needs from the `<head>` of a page, in any order and quoting of the attributes. */
export function readHead(html: string): PageHead {
    const result: PageHead = { noindex: false, canonical: null, alternates: [], modified: null };
    // Comments and scripts first: either may hold text that looks like a tag, `</head>` included.
    const head = html
        .replace(/<!--[\s\S]*?-->|<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '')
        .split(/<\/head\s*>|<body\b/i, 1)[0] as string;

    for (const [, name, rest] of head.matchAll(/<(meta|link)\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi)) {
        const attributes = readAttributes(rest as string);

        if ((name as string).toLowerCase() === 'link') {
            const rel = (attributes.rel ?? '').toLowerCase().split(/\s+/);
            if (rel.includes('canonical') && attributes.href) {
                result.canonical ??= attributes.href;
            }
            if (rel.includes('alternate') && attributes.hreflang && attributes.href) {
                result.alternates.push({ hreflang: attributes.hreflang, href: attributes.href });
            }
        } else if (attributes.name?.toLowerCase() === 'robots') {
            result.noindex ||= /(?:^|[\s,])(?:noindex|none)(?:$|[\s,])/i.test(attributes.content ?? '');
        } else if (attributes.name === MODIFIED_META) {
            result.modified = attributes.content || null;
        }
    }

    return result;
}

function readAttributes(source: string): Record<string, string | undefined> {
    const attributes: Record<string, string | undefined> = {};
    for (const [, name, double, single, bare] of source.matchAll(/([^\s"'=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
        attributes[(name as string).toLowerCase()] ??= decodeAttribute(double ?? single ?? bare ?? '').trim();
    }

    return attributes;
}

/**
 * Which pages go into the sitemap, sorted by address so that the same site gives the same file.
 *
 * @param pages the address each page is served at, and its HTML
 */
export function sitemapPages(pages: Iterable<{ url: string; html: string }>): SitemapPages {
    const found = new Map<string, SitemapPage>();
    let noindex = 0;
    let elsewhere = 0;

    for (const { url, html } of pages) {
        const head = readHead(html);
        if (head.noindex) {
            noindex++;
            continue;
        }

        const loc = resolve(head.canonical ?? url, url);
        if (loc === null || identity(loc) !== identity(url)) {
            elsewhere++;
            continue;
        }

        found.set(identity(loc), {
            loc,
            lastmod: timestamp(head.modified),
            alternates: head.alternates.flatMap(({ hreflang, href }) => {
                const target = resolve(href, url);

                return target === null ? [] : [{ hreflang, href: target }];
            }),
        });
    }

    for (const page of found.values()) {
        // A language version that is not in the sitemap itself is none to offer. A page left
        // alone with itself has no versions at all.
        const present = page.alternates.flatMap(({ hreflang, href }) => {
            const target = found.get(identity(href));

            return target === undefined ? [] : [{ hreflang, href: target.loc }];
        });
        page.alternates = present.some(({ href }) => href !== page.loc) ? present : [];
    }

    return {
        pages: [...found.values()].sort((a, b) => (a.loc < b.loc ? -1 : 1)),
        noindex,
        elsewhere,
    };
}

function resolve(href: string, base: string): string | null {
    const url = URL.parse(href, base);
    if (url === null || !/^https?:$/.test(url.protocol)) {
        return null;
    }
    url.hash = '';

    return url.href;
}

/** The same page under any of its spellings: with or without the last slash, `index.html`, `.html`. */
function identity(href: string): string {
    const { host, pathname, search } = new URL(href);

    return host + pathname.replace(/(?:\/index)?\.html$/i, '').replace(/\/+$/, '') + search;
}

function timestamp(value: string | null): string | null {
    const date = new Date(value ?? NaN);

    return Number.isNaN(date.getTime()) ? null : date.toISOString().replace('.000Z', 'Z');
}

/**
 * The files by name. Up to `perFile` pages `sitemap.xml` is the list itself, beyond that an index
 * of `sitemap-1.xml` and so on. None without a page: an empty list is invalid.
 *
 * @param root the address the files are served below, e.g. `https://example.com/`
 */
export function sitemapFiles(pages: SitemapPage[], root: string, perFile = PAGES_PER_SITEMAP): Record<string, string> {
    if (pages.length === 0) {
        return {};
    }
    if (pages.length <= perFile) {
        return { 'sitemap.xml': urlset(pages) };
    }

    const files: Record<string, string> = {};
    for (let i = 0; i * perFile < pages.length; i++) {
        files[`sitemap-${i + 1}.xml`] = urlset(pages.slice(i * perFile, (i + 1) * perFile));
    }
    const entries = Object.keys(files).map((name) => `<sitemap><loc>${escapeXml(new URL(name, root).href)}</loc></sitemap>\n`);

    return {
        'sitemap.xml': document('sitemapindex', '', entries),
        ...files,
    };
}

function urlset(pages: SitemapPage[]): string {
    return document(
        'urlset',
        ' xmlns:xhtml="http://www.w3.org/1999/xhtml"',
        pages.map(({ loc, lastmod, alternates }) =>
            [
                `<url><loc>${escapeXml(loc)}</loc>`,
                lastmod === null ? '' : `<lastmod>${lastmod}</lastmod>`,
                ...alternates.map(
                    ({ hreflang, href }) => `<xhtml:link rel="alternate" hreflang="${escapeXml(hreflang)}" href="${escapeXml(href)}"/>`,
                ),
                '</url>\n',
            ].join(''),
        ),
    );
}

function document(root: string, namespaces: string, entries: string[]): string {
    return `<?xml version="1.0" encoding="UTF-8"?>\n<${root} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"${namespaces}>\n${entries.join('')}</${root}>\n`;
}

const escapeXml = (value: string): string => escapeAttribute(value).replace(/>/g, '&gt;').replace(/'/g, '&apos;');

export interface CmsSitemapOptions extends CmsConnectionOptions {
    /** Overrides what the delivery API says, as in cmsManifest(). A draft build gets no sitemap. */
    draft?: boolean;
}

/**
 * The Astro integration: `/sitemap.xml` after every build that is not a draft build.
 *
 * ```js
 * // astro.config.mjs
 * import { cmsSitemap } from '@sitepool/cms-loader/seo';
 * export default defineConfig({ site: 'https://example.com', integrations: [cmsSitemap()] });
 * ```
 *
 * A `sitemap.xml` the project brings itself — in `public/` or as a route — stays as it is.
 */
export function cmsSitemap(options: CmsSitemapOptions = {}): AstroIntegration {
    let site: string | undefined;
    let base = '/';

    return {
        name: '@sitepool/cms-loader/seo',
        hooks: {
            'astro:config:done': ({ config }) => {
                site = config.site;
                base = config.base.endsWith('/') ? config.base : `${config.base}/`;
            },
            'astro:build:done': async ({ dir, pages, logger }) => {
                if (options.draft ?? (await getContentTypes(options)).draft) {
                    logger.info('draft build: no sitemap.xml');

                    return;
                }

                const root = fileURLToPath(dir);
                if (await exists(path.join(root, 'sitemap.xml'))) {
                    logger.info("sitemap.xml is the project's own and stays as it is");

                    return;
                }
                if (site === undefined) {
                    logger.warn('no sitemap.xml: it needs absolute addresses, set "site" in astro.config.mjs');

                    return;
                }

                const address = new URL(base, site).href;
                const built = await builtPages(root, pages, address);

                const { pages: listed, noindex, elsewhere } = sitemapPages(built);
                const files = sitemapFiles(listed, address);
                await Promise.all(Object.entries(files).map(([name, content]) => writeFile(path.join(root, name), content)));

                const left = [noindex > 0 ? `${noindex} with noindex` : '', elsewhere > 0 ? `${elsewhere} with a canonical elsewhere` : '']
                    .filter(Boolean)
                    .join(', ');
                logger.info(
                    `${listed.length === 0 ? 'no sitemap.xml: no page for it' : `sitemap.xml: ${listed.length} page${listed.length === 1 ? '' : 's'}`}${left === '' ? '' : ` (left out: ${left})`}`,
                );
            },
        },
    };
}

/**
 * Crawlers that collect content to train AI models, by the name their `robots.txt` group has. Only
 * names their vendor documents, each read there on 2026-12-19; check again before adding one.
 *
 * Not in the list: the same vendors' crawlers that answer a question and link to the page
 * (OAI-SearchBot, ChatGPT-User, Claude-SearchBot, Claude-User, meta-webindexer). Nor Bytespider,
 * whose vendor has no readable page that says what it is for.
 */
export const AI_TRAINING_CRAWLERS = [
    // "Disallowing GPTBot indicates a site's content should not be used in training" — https://developers.openai.com/api/docs/bots
    'GPTBot',
    // Anthropic's training crawler — https://support.claude.com/en/articles/8896518
    'ClaudeBot',
    // No crawler of its own, a mark on what Googlebot reads; without effect on Google Search. It also
    // covers grounding in Gemini — https://developers.google.com/crawling/docs/google-extended
    'Google-Extended',
    // The same for Applebot; the page stays in Apple's search results — https://support.apple.com/en-us/119829
    'Applebot-Extended',
    // Common Crawl, the open corpus many models are trained on — https://commoncrawl.org/ccbot
    'CCBot',
    // "training foundation AI models or improving products by indexing content directly" — https://developers.facebook.com/documentation/sharing/webmasters/web-crawlers
    'meta-externalagent',
] as const;

export interface CmsRobotsOptions extends CmsConnectionOptions {
    /**
     * Paths crawlers shall not read, such as endless filter pages: `['/search/', '/*?sort=']`. Not a
     * way to keep a page out of search results — that is `noindex`, and it needs the page readable.
     */
    disallow?: string[];
    /** `false` asks the crawlers in AI_TRAINING_CRAWLERS to stay away. Allowed when left out. */
    aiTraining?: boolean;
    /** Overrides what the delivery API says, as in cmsManifest(). A draft build gets no robots.txt. */
    draft?: boolean;
}

/** The content of a `robots.txt`; `sitemap` is the absolute address of the sitemap, or null. */
export function robotsTxt({
    disallow = [],
    aiTraining = true,
    sitemap = null,
}: { disallow?: string[]; aiTraining?: boolean; sitemap?: string | null } = {}): string {
    const groups = [['User-agent: *', ...(disallow.length === 0 ? ['Disallow:'] : disallow.map((rule) => `Disallow: ${rule}`))]];
    if (!aiTraining) {
        groups.push([...AI_TRAINING_CRAWLERS.map((name) => `User-agent: ${name}`), 'Disallow: /']);
    }
    if (sitemap !== null) {
        groups.push([`Sitemap: ${sitemap}`]);
    }

    return `${groups.map((lines) => lines.join('\n')).join('\n\n')}\n`;
}

/** Whether a `Disallow` rule covers an address (path and query): a prefix, with `*` and a closing `$`. */
export function disallows(rule: string, address: string): boolean {
    const anchored = rule.endsWith('$');
    const pattern = (anchored ? rule.slice(0, -1) : rule)
        .split('*')
        .map((part) => encodePath(part).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');

    return new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(encodePath(address));
}

/** One spelling for `/café/` and `/caf%c3%a9/`. */
function encodePath(value: string): string {
    return encodeURI(value.replace(/%[0-9a-f]{2}/gi, (code) => code.toUpperCase())).replace(/%25([0-9A-F]{2})/g, '%$1');
}

/**
 * The Astro integration: `/robots.txt` after every build that is not a draft build, after
 * cmsSitemap() so it can name the sitemap.
 *
 * ```js
 * integrations: [cmsSitemap(), cmsRobots()],
 * ```
 *
 * Everything may be read unless the options say otherwise. A `robots.txt` the project brings itself
 * stays as it is.
 */
export function cmsRobots(options: CmsRobotsOptions = {}): AstroIntegration {
    const { disallow = [], aiTraining = true } = options;
    for (const rule of disallow) {
        // A line break would start a rule of its own, and `#` a comment.
        if (!/^\/[^\s#]*$/.test(rule)) {
            throw new Error(`cmsRobots(): "${rule}" is no path to block, it has to start with "/" and contain neither spaces nor "#".`);
        }
    }

    let site: string | undefined;
    let base = '/';

    return {
        name: '@sitepool/cms-loader/robots',
        hooks: {
            'astro:config:done': ({ config }) => {
                site = config.site;
                base = config.base.endsWith('/') ? config.base : `${config.base}/`;
            },
            'astro:build:done': async ({ dir, pages, logger }) => {
                if (options.draft ?? (await getContentTypes(options)).draft) {
                    logger.info('draft build: no robots.txt');

                    return;
                }

                const root = fileURLToPath(dir);
                const target = path.join(root, 'robots.txt');
                const address = site === undefined ? null : new URL(base, site).href;
                const sitemap = address !== null && (await exists(path.join(root, 'sitemap.xml'))) ? `${address}sitemap.xml` : null;

                if (await exists(target)) {
                    logger.info("robots.txt is the project's own and stays as it is");
                    if (sitemap !== null && !/^\s*sitemap\s*:/im.test(await readFile(target, 'utf8'))) {
                        logger.warn(`robots.txt does not name the sitemap, add the line "Sitemap: ${sitemap}"`);
                    }

                    return;
                }

                if (disallow.length > 0) {
                    const origin = new URL(address ?? 'http://localhost').origin;
                    const hidden = (await builtPages(root, pages, address ?? new URL(base, origin).href))
                        .filter(
                            ({ url, html }) => disallow.some((rule) => disallows(rule, url.slice(origin.length))) && readHead(html).noindex,
                        )
                        .map(({ url }) => decodeURI(url.slice(origin.length)));
                    if (hidden.length > 0) {
                        logger.warn(
                            `noindex has no effect on ${hidden.slice(0, 5).join(', ')}${hidden.length > 5 ? ` and ${hidden.length - 5} more` : ''}: robots.txt blocks the page, so no crawler reads it. Remove it from "disallow" to keep it out of search results`,
                        );
                    }
                }

                await writeFile(target, robotsTxt({ disallow, aiTraining, sitemap }));
                logger.info(
                    `robots.txt: ${[
                        disallow.length === 0
                            ? 'everything may be read'
                            : `${disallow.length} path${disallow.length === 1 ? '' : 's'} blocked`,
                        aiTraining ? '' : 'no AI training',
                        sitemap === null ? 'no sitemap to name' : '',
                    ]
                        .filter(Boolean)
                        .join(', ')}`,
                );
            },
        },
    };
}

/** The HTML pages of a finished build with their addresses, without error pages and endpoints. */
async function builtPages(root: string, pages: { pathname: string }[], address: string): Promise<{ url: string; html: string }[]> {
    const built: { url: string; html: string }[] = [];
    for (const { pathname } of pages) {
        const file = await findHtml(root, pathname);
        const served = file === null ? null : path.relative(root, file).split(path.sep).join('/');
        // Null is an endpoint, such as a feed.
        if (file === null || served === null || /^(?:404|500)(?:\/index)?\.html$/.test(served)) {
            continue;
        }
        const url = new URL(
            served
                .replace(/(^|\/)index\.html$/, '$1')
                .split('/')
                .map(encodeURIComponent)
                .join('/'),
            address,
        ).href;
        built.push({ url, html: await readFile(file, 'utf8') });
    }

    return built;
}

const exists = (file: string): Promise<boolean> =>
    access(file).then(
        () => true,
        () => false,
    );
