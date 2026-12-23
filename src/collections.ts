import { defineCollection } from 'astro/content/config';
import type { Loader } from 'astro/loaders';
import { baseUrl, describeFailure, token } from './connection.ts';
import { cmsLoader, forgetLocales } from './loader.ts';
import type {
    BlockTypeSchemas,
    CmsCollectionsOptions,
    CmsConnectionOptions,
    CmsContentTypes,
    DeliveryBlockType,
    DeliveryBlockTypeList,
    DeliveryContentTypeList,
} from './types.ts';

const PREFIX = '[@sitepool/cms-loader]';

let cached: Promise<CmsContentTypes> | null = null;

/**
 * The project's content types, read once per process.
 *
 * content.config.ts and the pages both need the list — the first to define one collection per
 * type, the second to know which fields hold HTML, references or files — and a build is one
 * process, so they share one request. Under `astro dev` the process outlives a schema change;
 * restarting the dev server picks it up, as it does for content.config.ts itself.
 *
 * Three states, and only one of them is an error:
 *
 * - **Nothing configured** (neither URL nor token): a freshly cloned project. `configured: false`
 *   and no types, so the site builds empty.
 * - **Half configured**: an error. A build container missing one of the two must never quietly
 *   produce an empty site.
 * - **No active release**: the types are there, the entries are not. `activeRelease: false`.
 */
export function getContentTypes(options: CmsConnectionOptions = {}): Promise<CmsContentTypes> {
    const injected = options.baseUrl !== undefined || options.token !== undefined || options.fetch !== undefined;

    // Options other than the environment are a test or an unusual setup; neither should share
    // the process-wide answer.
    if (injected) {
        return fetchContentTypes(options);
    }

    cached ??= fetchContentTypes(options);

    return cached;
}

/** Drops the process-wide answer. For tests. */
export function resetContentTypeCache(): void {
    cached = null;
    cachedBlockTypes = null;
}

let cachedBlockTypes: Promise<DeliveryBlockType[]> | null = null;

/**
 * The project's block types, read once per process — for a page that draws a block list
 * without a component of its own for each type, as the starter's CmsBlocks does.
 *
 * Asks only when a content type has a block list: an empty answer without a request otherwise.
 * Without a CMS connection the answer is empty too, as for the content types.
 */
export function getBlockTypes(options: CmsConnectionOptions = {}): Promise<DeliveryBlockType[]> {
    const injected = options.baseUrl !== undefined || options.token !== undefined || options.fetch !== undefined;

    if (injected) {
        return fetchBlockTypes(options);
    }

    cachedBlockTypes ??= fetchBlockTypes(options);

    return cachedBlockTypes;
}

/** The same, by slug — the shape zodForContentType() and typesForContentType() take. */
export async function getBlockTypeSchemas(options: CmsConnectionOptions = {}): Promise<BlockTypeSchemas> {
    return Object.fromEntries((await getBlockTypes(options)).map((blockType) => [blockType.slug, blockType.schema]));
}

async function fetchBlockTypes(options: CmsConnectionOptions): Promise<DeliveryBlockType[]> {
    const { configured, types } = await getContentTypes(options);
    const needed = types.some((type) => Object.values(type.schema.properties ?? {}).some((field) => field['x-blocks'] !== undefined));

    if (!configured || !needed) {
        return [];
    }

    const doFetch = options.fetch ?? globalThis.fetch;
    const response = await doFetch(`${baseUrl(options)}/block-types`, {
        headers: { Authorization: `Bearer ${token(options)}`, Accept: 'application/json' },
    });

    if (!response.ok) {
        throw new Error(await describeFailure(response, {}));
    }

    return ((await response.json()) as DeliveryBlockTypeList).data;
}

async function fetchContentTypes(options: CmsConnectionOptions): Promise<CmsContentTypes> {
    const hasUrl = Boolean(options.baseUrl ?? process.env.CMS_DELIVERY_URL);
    const hasToken = Boolean(options.token ?? process.env.CMS_DELIVERY_TOKEN);

    if (!hasUrl && !hasToken) {
        return { configured: false, activeRelease: false, draft: false, types: [] };
    }

    // One of the two is missing: baseUrl()/token() throw with the message that says which.
    const url = `${baseUrl(options)}/content-types`;
    const bearer = token(options);
    const doFetch = options.fetch ?? globalThis.fetch;

    const response = await doFetch(url, {
        headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' },
    });

    if (!response.ok) {
        throw new Error(await describeFailure(response, {}));
    }

    const payload = (await response.json()) as DeliveryContentTypeList;

    return {
        configured: true,
        activeRelease: payload.activeRelease,
        draft: payload.draft,
        types: payload.data,
    };
}

/**
 * One collection per content type of the project, named after its slug.
 *
 * The name is not a matter of taste: a reference field arrives as { collection, id }, and the
 * collection named there is the slug of the target type. A collection named otherwise could not
 * be the target of a reference.
 *
 * ```ts
 * // src/content.config.ts
 * import { cmsCollections } from '@sitepool/cms-loader';
 * export const collections = await cmsCollections();
 * ```
 *
 * Builds without a CMS connection and without an active release, with one warning each — so a
 * freshly cloned project builds before anyone has set it up or published anything. The schemas
 * still type the collections in the second case; only the entries are missing.
 *
 * Every content locale of the project goes into the same collections, an English entry
 * under `en/<slug>`. `locales` narrows that down — `cmsCollections({ locales: ['de'] })` — and is
 * handed to every loader.
 */
export async function cmsCollections(options: CmsCollectionsOptions = {}): Promise<Record<string, ReturnType<typeof defineCollection>>> {
    const contentTypes = await getContentTypes(options);

    if (!contentTypes.configured) {
        console.warn(
            `${PREFIX} No CMS connection (CMS_DELIVERY_URL and CMS_DELIVERY_TOKEN are not set) — building without content. Set it up with the prompt under "Git access" in the CMS.`,
        );

        return {};
    }

    if (!contentTypes.activeRelease) {
        console.warn(`${PREFIX} The environment has no active release yet — building without entries. Activate a release in the CMS.`);
    }

    const collections: Record<string, ReturnType<typeof defineCollection>> = {};

    for (const contentType of contentTypes.types) {
        const loader = cmsLoader({ ...options, type: contentType.slug });

        collections[contentType.slug] = defineCollection({
            loader: contentTypes.activeRelease ? loader : withoutEntries(loader),
        });
    }

    return collections;
}

/**
 * The schema half of a loader without the entry half: the entry routes answer 404 until a
 * release is activated, and asking them would fail the build that this state is meant to allow.
 */
function withoutEntries(loader: Loader): Loader {
    return {
        ...loader,
        async load({ store, meta }) {
            store.clear();
            forgetLocales(meta);
        },
    };
}
