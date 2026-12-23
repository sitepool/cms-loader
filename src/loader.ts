import type { Loader, LoaderContext } from 'astro/loaders';
import { baseUrl, describeFailure, token } from './connection.ts';
import { getContentLocales, localizedId } from './locales.ts';
import { localizeReferences, typesForContentType, zodForContentType } from './schema.ts';

export { baseUrl, describeFailure, token } from './connection.ts';
import type {
    BlockTypeSchemas,
    CmsContentLocales,
    CmsEntryMeta,
    CmsLoaderOptions,
    ContentTypeSchema,
    DeliveryBlockTypeList,
    DeliveryContentTypeList,
    DeliveryEntry,
    DeliveryEntryList,
    DeliveryEnvelope,
} from './types.ts';

const META_ETAG = 'etag';
const META_VERSION = 'version';

/** The locales loaded last, as JSON, and one ETag and version per locale. */
const META_LOCALES = 'locales';
const etagKey = (locale: string) => `${META_ETAG}:${locale}`;
const versionKey = (locale: string) => `${META_VERSION}:${locale}`;

/** A content type's schema with the block type schemas it needs — what a reference walk reads. */
interface KnownSchema {
    schema: ContentTypeSchema;
    blockTypes: BlockTypeSchemas;
}

/**
 * What the log line and the generated type header call this answer's source.
 */
function describeSource(payload: DeliveryEnvelope & { activeRelease?: boolean }): string {
    if (payload.activeRelease === false) {
        return 'no release';
    }

    return payload.draft || payload.release === null ? `draft ${payload.version}` : `release ${payload.release}`;
}

/**
 * Loads the published entries of one content type from the sitepool CMS.
 *
 * Reads the delivery API, which serves the environment's active release. A rollback in the CMS
 * therefore shows up here as ordinary changed content.
 *
 * One environment answers differently: a *draft* target serves the editorial working copy, so
 * the entries arrive unapproved, `release` is null and `publishedAt` is usually null too. That
 * is a property of the environment the token belongs to, so nothing here has to be configured
 * for it — the same loader reads both.
 *
 * Between builds the loader keeps the ETag of its last answer. The CMS derives that ETag from
 * the release number, or on a draft target from a fingerprint over the working copy, so an
 * unchanged site answers 304 and the stored entries are left alone.
 *
 * The content type's schema comes along for the ride: createSchema() reads it and hands Astro
 * both a Zod schema and the TypeScript for it, so `entry.data` is typed and a build fails on
 * content that no longer fits its type.
 */
export function cmsLoader(options: CmsLoaderOptions): Loader {
    // What createSchema() read, for load() to walk references with. Astro calls the two in
    // one sync, so this saves load() the request; on its own load() asks for itself.
    let known: KnownSchema | null = null;

    return {
        name: '@sitepool/cms-loader',

        /**
         * Astro calls this during sync, writes the returned TypeScript to
         * .astro/loaders/<collection>.ts and types the collection from it. It also passes the Zod
         * schema to parseData() below, which is where a mismatch surfaces.
         *
         * There is no LoaderContext here, so no meta and no ETag: this costs one request per
         * collection and build, and conditional caching is not available to it.
         */
        async createSchema() {
            const doFetch = options.fetch ?? globalThis.fetch;
            const url = `${baseUrl(options)}/content-types`;

            const response = await doFetch(url, {
                headers: {
                    Authorization: `Bearer ${token(options)}`,
                    Accept: 'application/json',
                },
            });

            if (!response.ok) {
                throw new Error(await describeFailure(response, options));
            }

            const payload = (await response.json()) as DeliveryContentTypeList;
            const contentType = payload.data.find((candidate) => candidate.slug === options.type);

            if (!contentType) {
                throw new Error(describeMissingType(options.type, payload));
            }

            const blockTypes = await fetchBlockTypes(contentType.schema, options);
            known = { schema: contentType.schema, blockTypes };

            return {
                schema: zodForContentType(contentType.schema, blockTypes),
                types: typesForContentType(
                    contentType.schema,
                    {
                        type: contentType.slug,
                        schemaVersion: contentType.schemaVersion,
                        from: describeSource(payload),
                    },
                    blockTypes,
                ),
            };
        },

        async load(context: LoaderContext): Promise<void> {
            // Both throw with the message that says which one is missing.
            baseUrl(options);
            token(options);

            const locales = await getContentLocales(connectionOf(options));
            if (locales === null) {
                throw new Error('No CMS connection.');
            }

            await loadLocales(context, options, locales, async () => (known ??= await fetchSchema(options)));
        },
    };
}

/**
 * One request per content locale, each with its own ETag, so a change to the English
 * texts reloads English alone. A locale that answers 304 keeps its entries; one that answers 200
 * replaces its own and nobody else's — which is why the store is not simply cleared.
 *
 * The default locale's entries keep their slug as id, every other's is `<locale>/<slug>`, and a
 * reference in a translation is rewritten the same way before parseData(), so getEntry() lands
 * on the target in the same locale. The server has already dropped a reference whose target
 * does not exist there.
 */
async function loadLocales(
    context: LoaderContext,
    options: CmsLoaderOptions,
    project: CmsContentLocales,
    schemaOf: () => Promise<KnownSchema>,
): Promise<void> {
    // Astro declares both as methods but hands over arrow functions, and its docs destructure them.
    // oxlint-disable-next-line typescript/unbound-method
    const { store, meta, logger, generateDigest, parseData } = context;
    const selected = options.locales === 'all' || options.locales === undefined ? project.locales : [...options.locales];
    const unknown = selected.filter((locale) => !project.locales.includes(locale));

    if (unknown.length > 0) {
        throw new Error(
            `The project has no content locale ${unknown.map((l) => `"${l}"`).join(', ')}. It has ${project.locales.map((l) => `"${l}"`).join(', ')}.`,
        );
    }

    // A locale that is no longer loaded — dropped from the option, or from the project.
    const previous = parseLocales(meta.get(META_LOCALES));
    for (const locale of previous.filter((l) => !selected.includes(l))) {
        dropLocale(store, locale);
        meta.delete(etagKey(locale));
        meta.delete(versionKey(locale));
    }

    const report: string[] = [];

    for (const locale of selected) {
        const url = `${baseUrl(options)}/entries?type=${encodeURIComponent(options.type)}&locale=${encodeURIComponent(locale)}`;
        const headers: Record<string, string> = { Authorization: `Bearer ${token(options)}`, Accept: 'application/json' };
        const lastEtag = meta.get(etagKey(locale));
        if (lastEtag) {
            headers['If-None-Match'] = lastEtag;
        }

        const doFetch = options.fetch ?? globalThis.fetch;
        const response = await doFetch(url, { headers });

        if (response.status === 304) {
            report.push(`${locale} unchanged (${meta.get(versionKey(locale)) ?? '?'})`);
            continue;
        }

        if (!response.ok) {
            throw new Error(await describeFailure(response, options));
        }

        const payload = (await response.json()) as DeliveryEntryList;
        const translation = locale !== project.defaultLocale;
        const known = translation && payload.data.length > 0 ? await schemaOf() : null;

        dropLocale(store, locale);

        for (const entry of payload.data) {
            const id = localizedId(entry.slug, locale, project.defaultLocale);
            const fields =
                known === null
                    ? entry.data
                    : localizeReferences(
                          known.schema,
                          entry.data,
                          (slug) => localizedId(slug, locale, project.defaultLocale),
                          known.blockTypes,
                      );
            const data = await parseData({ id, data: flatten({ ...entry, data: fields }, project.defaultLocale) });
            store.set({ id, data, digest: generateDigest(data) });
        }

        const etag = response.headers.get('ETag');
        if (etag) {
            meta.set(etagKey(locale), etag);
        } else {
            meta.delete(etagKey(locale));
        }
        meta.set(versionKey(locale), describeSource(payload));

        report.push(`${locale} ${payload.data.length} entr${payload.data.length === 1 ? 'y' : 'ies'} (${describeSource(payload)})`);
    }

    meta.set(META_LOCALES, JSON.stringify(selected));
    logger.info(`"${options.type}": ${report.join(', ')}`);
}

/**
 * Drops the per-locale ETags and versions kept in meta — for a store that is being
 * emptied, whose ETags would otherwise answer for entries it lost.
 */
export function forgetLocales(meta: LoaderContext['meta']): void {
    const stored = meta.get(META_LOCALES);
    if (stored === undefined) {
        return;
    }

    for (const locale of parseLocales(stored)) {
        meta.delete(etagKey(locale));
        meta.delete(versionKey(locale));
    }
    meta.delete(META_LOCALES);
}

/** Removes the entries of one locale from the store — by what they say, not by their id. */
function dropLocale(store: LoaderContext['store'], locale: string): void {
    for (const [id, entry] of store.entries()) {
        const cms = (entry.data as { cms?: { locale?: unknown } }).cms;
        if (cms?.locale === locale) {
            store.delete(id);
        }
    }
}

function parseLocales(value: string | undefined): string[] {
    try {
        const parsed: unknown = value === undefined ? [] : JSON.parse(value);

        return Array.isArray(parsed) ? parsed.filter((l): l is string => typeof l === 'string') : [];
    } catch {
        return [];
    }
}

function connectionOf(options: CmsLoaderOptions) {
    return { baseUrl: options.baseUrl, token: options.token, fetch: options.fetch };
}

/** The content type's schema and its block types, when createSchema() has not run in this process. */
async function fetchSchema(options: CmsLoaderOptions): Promise<KnownSchema> {
    const doFetch = options.fetch ?? globalThis.fetch;
    const response = await doFetch(`${baseUrl(options)}/content-types`, {
        headers: { Authorization: `Bearer ${token(options)}`, Accept: 'application/json' },
    });

    if (!response.ok) {
        throw new Error(await describeFailure(response, {}));
    }

    const payload = (await response.json()) as DeliveryContentTypeList;
    const contentType = payload.data.find((candidate) => candidate.slug === options.type);

    if (!contentType) {
        throw new Error(describeMissingType(options.type, payload));
    }

    return { schema: contentType.schema, blockTypes: await fetchBlockTypes(contentType.schema, options) };
}

/**
 * The block type schemas a content type needs — asked only when it has a block list, so a
 * project without blocks saves the request.
 */
async function fetchBlockTypes(schema: ContentTypeSchema, options: CmsLoaderOptions): Promise<BlockTypeSchemas> {
    const hasBlockList = Object.values(schema.properties ?? {}).some((field) => field['x-blocks'] !== undefined);
    if (!hasBlockList) {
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

/**
 * The fields of the content type stay at the top level, where a template expects them. The
 * structural fields go under "cms" so a content type may define "title" or "type" itself.
 */
function flatten(entry: DeliveryEntry, defaultLocale: string): Record<string, unknown> {
    const cms: CmsEntryMeta = {
        id: entry.id,
        slug: entry.slug,
        title: entry.title,
        type: entry.type,
        publishedAt: entry.publishedAt,
        updatedAt: entry.updatedAt,
        locale: entry.locale,
        locales: { ...entry.locales },
        defaultLocale,
        // An older CMS sends neither: the path is then the slug.
        path: entry.path ?? entry.slug,
        paths: { ...(entry.paths ?? entry.locales) },
        parent:
            typeof entry.parent === 'string' && entry.type !== null
                ? { collection: entry.type, id: localizedId(entry.parent, entry.locale, defaultLocale) }
                : null,
    };

    return { ...entry.data, cms };
}

/**
 * A typo in the slug is the likeliest reason to land here, so the message lists what the project
 * actually has rather than only saying what it does not.
 */
function describeMissingType(type: string, payload: DeliveryContentTypeList): string {
    const known = payload.data.map((contentType) => `"${contentType.slug}"`).join(', ');

    return `The project has no content type "${type}". ` + (known ? `It has ${known}.` : 'It has no content types at all.');
}
