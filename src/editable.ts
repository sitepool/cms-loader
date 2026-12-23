import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AstroIntegration } from 'astro';
import { getContentTypes } from './collections.ts';
import { baseUrl, describeFailure, token } from './connection.ts';
import { decodeAttribute, escapeAttribute, findHtml } from './html.ts';
import type {
    BlockTypeSchemas,
    CmsConnectionOptions,
    CmsEntryMeta,
    DeliveryBlockTypeList,
    DeliveryContentType,
    FieldSchema,
} from './types.ts';
import { widgetFor, type Widget } from './widget.ts';

export { widgetFor, type Widget } from './widget.ts';

/**
 * Editing on the page.
 *
 * A template marks an element with cmsAttrs(); after the build, cmsManifest() turns the marks
 * into a manifest per page — on a draft target — or removes every one of them anywhere else. A
 * live page therefore carries nothing of this, and the browser extension finds on a draft page
 * exactly what it needs: which entry, which field, which revision.
 */

/** The attribute a template writes. One attribute, so that what belongs together stays together. */
export const MARKER_ATTRIBUTE = 'data-cms';

/** The attribute a draft page keeps, pointing into its manifest. */
export const ID_ATTRIBUTE = 'data-cms-id';

/** The meta tag that names the manifest. */
export const MANIFEST_META = 'cms-manifest';

/**
 * The field name that stands for the entry's title, a column rather than a field of `data`. No
 * schema field can be called this: field names match ^[A-Za-z_][A-Za-z0-9_]*$.
 */
export const TITLE_FIELD = '$title';

type MetaSource = Partial<CmsEntryMeta> | { cms?: Partial<CmsEntryMeta> } | { data?: { cms?: Partial<CmsEntryMeta> } };

function metaOf(source: MetaSource | null | undefined): Partial<CmsEntryMeta> | undefined {
    if (!source || typeof source !== 'object') {
        return undefined;
    }
    if ('data' in source && source.data && typeof source.data === 'object' && 'cms' in source.data) {
        return source.data.cms;
    }
    if ('cms' in source && source.cms && typeof source.cms === 'object') {
        return source.cms;
    }

    return source as Partial<CmsEntryMeta>;
}

/**
 * The attribute that marks an element as showing one field of one entry.
 *
 * ```astro
 * <h1 {...cmsAttrs(page, '$title')}>{page.data.cms.title}</h1>
 * <div {...cmsAttrs(page, 'body')} set:html={page.data.body} />
 * ```
 *
 * Takes a collection entry, its `data`, or its `cms` object. Without an entry — a bare build —
 * it returns nothing, and the element renders without a marker.
 *
 * `index` marks one item of a list field, zero-based, written as `#field/2`. A field name
 * never contains a slash (^[A-Za-z_][A-Za-z0-9_]*$), so the two cannot be confused.
 *
 * ```astro
 * {page.data.gallery.map((image, i) => <li {...cmsAttrs(page, 'gallery', i)}>…</li>)}
 * ```
 *
 * A field inside a block or an object list item is named by its path, with the
 * block's `_key` where its position would be — `#sections/k3f9a2c1/heading` — so the marker stays
 * right when an editor reorders the list. Pass the segments as an array:
 *
 * ```astro
 * {page.data.sections.map((block, i) => (
 *     <section {...cmsAttrs(page, 'sections', i)}>
 *         <h2 {...cmsAttrs(page, ['sections', block._key, 'heading'])}>{block.heading}</h2>
 *     </section>
 * ))}
 * ```
 *
 * The block itself is marked by position, like any list item: a click on it opens the list there.
 *
 * The entry's locale comes last — `…@<rev>~en` — so the extension writes the value of the
 * page's own locale.
 */
export function cmsAttrs(source: MetaSource | null | undefined, field: string | readonly string[], index?: number): Record<string, string> {
    const meta = metaOf(source);
    const path = typeof field === 'string' ? field : field.join('/');

    if (!meta?.id || !meta.type || !meta.locale || path === '') {
        return {};
    }

    const target = index === undefined || !Number.isInteger(index) || index < 0 ? path : `${path}/${index}`;

    return { [MARKER_ATTRIBUTE]: `${meta.type}/${meta.id}#${target}@${meta.updatedAt ?? ''}~${meta.locale}` };
}

export interface ManifestField {
    /** What the element carries as data-cms-id: the field reference plus a counter per page. */
    id: string;
    /** Slug of the content type. */
    type: string;
    /** Id of the entry. */
    entry: string;
    /** Name of the field on the top level of the entry, or $title. */
    field: string;
    /**
     * Below the field: the `_key` of a block or object and the names inside it, e.g.
     * ["k3f9a2c1", "heading"] for `#sections/k3f9a2c1/heading`. Empty for a top-level field.
     */
    path: string[];
    /** For one item of a list field: its zero-based position. Null for the field as a whole. */
    index: number | null;
    /**
     * How the extension edits it; null when the schema does not say (the extension links to the
     * CMS). For a list item, the widget of the list's `items`.
     */
    widget: Widget | null;
    /** Entry::$updatedAt the page was built from, or null. */
    rev: string | null;
    /** The content locale the page shows this field in. */
    locale: string;
}

export interface Manifest {
    page: string;
    builtAt: string;
    fields: ManifestField[];
}

export interface ProcessOptions {
    /** Whether this build is a draft build. Anything else gets every marker removed. */
    draft: boolean;
    /** The project's content types, for the widget of each field. */
    types: DeliveryContentType[];
    /** The project's block types by slug, for the widget of a field inside a block. */
    blockTypes?: BlockTypeSchemas;
    /** The URL path of the page, e.g. "/home/". */
    page: string;
    /** Where the manifest will be served from, e.g. "/__cms/home/index.json". */
    manifestUrl: string;
    builtAt: string;
}

export interface ProcessResult {
    html: string;
    /** Null when the page is to carry no manifest: not a draft, or nothing marked. */
    manifest: Manifest | null;
    /** Markers that could not be read. Removed from the page either way. */
    invalid: string[];
}

// The marker as Astro serialises it: an attribute in a tag, double-quoted, its value escaped.
// `data-cms-id="` does not match: the name has to end right before the `=`. Text content
// cannot produce a match either — a `"` there is escaped as &quot;.
const MARKER = new RegExp(`\\s${MARKER_ATTRIBUTE}="([^"]*)"`, 'g');

// The revision is an ISO timestamp or empty and never holds a "~"; what follows one is the
// locale.
const REFERENCE = /^([^/#@]+)\/([^/#@]+)#([^#@]+)@([^~]*)~([a-z]{2,3}(?:-[a-z0-9]{2,8})*)$/;

const FIELD = /^(?:\$title|[A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * "sections/k3f9a2c1/heading/2" → field, path below it, and the item position at the end. A number
 * is a position only in the last place: a key in the middle may well consist of digits.
 */
function parseTarget(target: string): { field: string; path: string[]; index: number | null } | null {
    const segments = target.split('/');

    if (segments.some((segment) => segment === '') || !FIELD.test(segments[0] as string)) {
        return null;
    }

    const last = segments[segments.length - 1] as string;
    const index = segments.length > 1 && /^\d+$/.test(last) ? Number(last) : null;
    const below = segments.slice(1, index === null ? undefined : -1);

    return { field: segments[0] as string, path: below, index };
}

/**
 * Rewrites one built page: markers become data-cms-ids plus a manifest on a draft build, and
 * disappear without a trace anywhere else. Pure, so it is tested without a build.
 *
 * Works on the string rather than a parsed document so that everything apart from the markers
 * stays exactly the bytes Astro wrote.
 */
export function processPage(html: string, options: ProcessOptions): ProcessResult {
    const invalid: string[] = [];

    if (!options.draft) {
        return { html: html.replace(MARKER, ''), manifest: null, invalid };
    }

    const schemas = new Map(options.types.map((type) => [type.slug, type.schema.properties ?? {}]));
    const counter = new Map<string, number>();
    const fields: ManifestField[] = [];

    const rewritten = html.replace(MARKER, (_match, value: string) => {
        const parsed = REFERENCE.exec(decodeAttribute(value));

        if (!parsed) {
            invalid.push(value);

            return '';
        }

        const [, type, entry, target, rev, locale] = parsed;
        const read = parseTarget(target as string);

        if (!read) {
            invalid.push(value);

            return '';
        }

        const { field, path, index } = read;
        const reference = `${type}/${entry}#${[field, ...path].join('/')}${index === null ? '' : `/${index}`}`;
        const n = (counter.get(reference) ?? 0) + 1;
        counter.set(reference, n);
        const id = `${reference}~${n}`;

        fields.push({
            id,
            type,
            entry,
            field,
            path,
            index,
            widget: widgetOf(definitionAt(schemas.get(type)?.[field], path, options.blockTypes ?? {}), field, index),
            rev: rev === '' ? null : rev,
            locale: locale as string,
        });

        return ` ${ID_ATTRIBUTE}="${escapeAttribute(id)}"`;
    });

    if (fields.length === 0) {
        return { html: rewritten, manifest: null, invalid };
    }

    const meta = `<meta name="${MANIFEST_META}" content="${escapeAttribute(options.manifestUrl)}">`;
    const withMeta = /<\/head>/i.test(rewritten) ? rewritten.replace(/<\/head>/i, `${meta}</head>`) : rewritten;

    return {
        html: withMeta,
        manifest: { page: options.page, builtAt: options.builtAt, fields },
        invalid,
    };
}

/**
 * The definition a path below a field leads to. The path names a block by its key, which
 * does not say its type, so inside a block list the definition is the one every allowed type
 * agrees on — the same name with the same widget. Where they disagree, the answer is undefined
 * and the extension sends the editor to the CMS.
 */
function definitionAt(schema: FieldSchema | undefined, path: string[], blockTypes: BlockTypeSchemas): FieldSchema | undefined {
    if (path.length === 0 || schema === undefined) {
        return path.length === 0 ? schema : undefined;
    }

    const [, name, ...rest] = path;
    if (name === undefined) {
        // The key alone: the block or object itself, which no widget edits.
        return undefined;
    }

    if (schema['x-blocks'] !== undefined) {
        const candidates = (schema['x-blocks'].types ?? [])
            .map((slug) => definitionAt(blockTypes[slug]?.properties?.[name], rest, blockTypes))
            .filter((candidate): candidate is FieldSchema => candidate !== undefined);
        const widgets = new Set(candidates.map((candidate) => widgetFor(candidate)));

        return candidates.length > 0 && widgets.size === 1 ? candidates[0] : undefined;
    }

    if (schema.type === 'array' && schema.items?.type === 'object') {
        return definitionAt(schema.items.properties?.[name], rest, blockTypes);
    }

    return undefined;
}

function widgetOf(schema: FieldSchema | undefined, field: string, index: number | null): Widget | null {
    if (field === TITLE_FIELD) {
        return index === null ? 'text' : null;
    }
    if (index === null) {
        return widgetFor(schema);
    }

    // An index on a field that is no list says nothing the extension could act on.
    return schema?.type === 'array' ? widgetFor(schema.items) : null;
}

/**
 * The manifest's URL path for a page. "" is the start page, "home/" or "home" a page
 * in either build.format.
 */
export function manifestPathFor(pathname: string, base = '/'): string {
    const trimmed = pathname.replace(/^\/+|\/+$/g, '');
    const prefix = base.endsWith('/') ? base : `${base}/`;

    return `${prefix}__cms/${trimmed === '' ? '' : `${trimmed}/`}index.json`;
}

export interface CmsManifestOptions extends CmsConnectionOptions {
    /**
     * Overrides what the delivery API says. For tests and for trying the extension against a
     * local build; a platform build leaves it alone.
     */
    draft?: boolean;
}

/**
 * The Astro integration. On a draft build it writes /__cms/<page>/index.json for every page with
 * marked elements; on any other build it removes the markers, and nothing else changes.
 *
 * ```js
 * // astro.config.mjs
 * import { cmsManifest } from '@sitepool/cms-loader/editable';
 * export default defineConfig({ integrations: [cmsManifest()] });
 * ```
 *
 * Under `astro dev` this hook does not run, so the raw markers stay in the page; the extension
 * reads them there as well.
 */
export function cmsManifest(options: CmsManifestOptions = {}): AstroIntegration {
    let base = '/';

    return {
        name: '@sitepool/cms-loader/editable',
        hooks: {
            'astro:config:done': ({ config }) => {
                base = config.base;
            },
            'astro:build:done': async ({ dir, pages, logger }) => {
                const { draft: delivered, types } = await getContentTypes(options);
                const draft = options.draft ?? delivered;
                const blockTypes = draft ? await blockTypesFor(types, options) : {};
                const root = fileURLToPath(dir);
                const builtAt = new Date().toISOString();
                let marked = 0;

                for (const { pathname } of pages) {
                    const file = await findHtml(root, pathname);

                    if (file === null) {
                        continue;
                    }

                    const html = await readFile(file, 'utf8');

                    if (!html.includes(`${MARKER_ATTRIBUTE}="`)) {
                        continue;
                    }

                    const manifestUrl = manifestPathFor(pathname, base);
                    const result = processPage(html, {
                        draft,
                        types,
                        blockTypes,
                        page: `/${pathname.replace(/^\/+/, '')}`,
                        manifestUrl,
                        builtAt,
                    });

                    for (const value of result.invalid) {
                        logger.warn(`${pathname || '/'}: unreadable ${MARKER_ATTRIBUTE}="${value}" removed`);
                    }

                    await writeFile(file, result.html);

                    if (result.manifest) {
                        const target = path.join(root, manifestPathFor(pathname));
                        await mkdir(path.dirname(target), { recursive: true });
                        await writeFile(target, JSON.stringify(result.manifest, null, 2));
                        marked++;
                    }
                }

                logger.info(
                    draft
                        ? `draft build: ${marked} page manifest${marked === 1 ? '' : 's'} written`
                        : 'not a draft build: edit markers removed',
                );
            },
        },
    };
}

/**
 * The block type schemas, asked only when a content type has a block list — the same rule as
 * the loader's, so a project without blocks saves the request.
 */
async function blockTypesFor(types: DeliveryContentType[], options: CmsConnectionOptions): Promise<BlockTypeSchemas> {
    const needed = types.some((type) => Object.values(type.schema.properties ?? {}).some((field) => field['x-blocks'] !== undefined));
    if (!needed) {
        return {};
    }

    const doFetch = options.fetch ?? globalThis.fetch;
    const response = await doFetch(`${baseUrl(options)}/block-types`, {
        headers: { Authorization: `Bearer ${token(options)}`, Accept: 'application/json' },
    });

    if (!response.ok) {
        throw new Error(await describeFailure(response, {}));
    }

    const payload = (await response.json()) as DeliveryBlockTypeList;

    return Object.fromEntries(payload.data.map((blockType) => [blockType.slug, blockType.schema]));
}
