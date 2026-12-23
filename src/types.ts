/**
 * What GET /api/delivery/entries returns.
 *
 * The shape is fixed by the CMS's delivery API.
 */
export interface DeliveryEntry {
    /** The entry's id. */
    id: string;

    slug: string;
    title: string;
    type: string | null;
    publishedAt: string | null;

    /**
     * The working copy's revision on a draft target, null on a release. It is what the
     * browser extension compares with the CMS and sends back as expectedUpdatedAt.
     */
    updatedAt: string | null;

    /** The locale this entry was delivered in. */
    locale: string;

    /** Locale → slug for every locale this entry exists in, this one included. */
    locales: Record<string, string>;

    /**
     * The URL path below the locale prefix: the slug, or in a hierarchical content type the
     * chain of slugs from the root, `offers/websites`. Missing from an older CMS.
     */
    path?: string;

    /** Locale → path, for the same locales as `locales`. */
    paths?: Record<string, string>;

    /** The parent's slug in this locale; null for a root or a flat content type. */
    parent?: string | null;

    data: Record<string, unknown>;
}

/**
 * The envelope every delivery answer carries, whatever it was read from.
 *
 * `release` is null on a draft target — an environment that serves the editorial working copy
 * instead of a release, so there is no number to name. `draft` says so outright rather than
 * leaving it to be inferred from `release === null`, and `version` is the cache version as a
 * string either way: "r7" from a release, "d-<fingerprint>" from drafts.
 */
export interface DeliveryEnvelope {
    /** Number of the release this answer was built from, or null on a draft target. */
    release: number | null;

    /** True when this answer comes from Entry::$data rather than from a release. */
    draft: boolean;

    /** The cache version as a string — "r7", or "d-<fingerprint>" on a draft target. */
    version: string;

    /** Slug of the environment the token belongs to. */
    environment?: string;
}

export interface DeliveryEntryList extends DeliveryEnvelope {
    data: DeliveryEntry[];
}

export interface CmsLoaderOptions {
    /** Slug of the content type to load into this collection. */
    type: string;

    /** Defaults to the CMS_DELIVERY_URL environment variable. */
    baseUrl?: string;

    /** Defaults to the CMS_DELIVERY_TOKEN environment variable. */
    token?: string;

    /** Replaceable for tests. */
    fetch?: typeof globalThis.fetch;

    /**
     * Which content locales to load: `'all'` for every locale of the project — the
     * default — or a list.
     *
     * An entry of the default locale keeps its slug as id and every other gets
     * `<locale>/<slug>` — its path — and a reference points at the entry in the same locale.
     */
    locales?: CmsLocaleSelection;
}

/** `'all'`, or the codes of the locales to load. */
export type CmsLocaleSelection = 'all' | readonly string[];

/** What GET /api/delivery/locales returns. */
export interface DeliveryLocaleList extends DeliveryEnvelope {
    activeRelease?: boolean;
    data: {
        default: string;
        locales: string[];
        /** Every translation with its chain after itself. An empty map may arrive as `[]`. */
        fallbacks: Record<string, string[]> | [];
    };
}

/** A project's content locales as the loader reads them, the default first. */
export interface CmsContentLocales {
    defaultLocale: string;
    locales: string[];
    fallbacks: Record<string, string[]>;
}

/**
 * The structural fields of an entry, kept under their own key so they cannot collide with a
 * field of the content type — a schema may well define "title" or "type" itself.
 */
export interface CmsEntryMeta {
    id: string;
    slug: string;
    title: string;
    type: string | null;
    publishedAt: string | null;
    /** Null on a release. */
    updatedAt: string | null;
    /** The locale of this entry. */
    locale: string;
    /** Locale → slug for every locale the entry exists in. */
    locales: Record<string, string>;
    /** The project's default locale, which decides whose path has no prefix. */
    defaultLocale: string;
    /** The URL path below the locale prefix: `offers/websites`, or just the slug. */
    path: string;
    /** Locale → path for every locale the entry exists in. */
    paths: Record<string, string>;
    /** The entry above this one in a hierarchical content type, as getEntry() takes it. */
    parent: { collection: string; id: string } | null;
}

/**
 * One field of a content type, as far as the supported subset of JSON Schema goes: scalars,
 * arrays of scalars, object lists and block lists. The
 * authority is the CMS, which refuses a content type outside this subset.
 */
export interface FieldSchema {
    type?: string;
    title?: string;
    description?: string;
    default?: unknown;

    /** string */
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    enum?: unknown[];
    format?: string;
    contentMediaType?: string;

    /**
     * A string field holding a reference to an entry of another content type. The delivery API
     * sends the target's slug, not its id — that is the key the loader stores entries under.
     *
     * `contentType` may list several types; the delivery then sends
     * `{ type, slug }`, because a slug alone does not say which collection it is in.
     */
    'x-reference'?: { contentType?: string | string[] };

    /**
     * A string field holding a reference to a file in the project's media library. The delivery
     * API substitutes an object for the id — url, dimensions and alternative text — so a
     * template has everything an <img> needs without a second request.
     *
     * `kind` narrows the picker in the CMS ("image" or "document") and says nothing about the
     * shape of the delivered value, so it does not reach the generated type.
     */
    'x-asset'?: { kind?: string };

    /**
     * Translatable: the CMS keeps one value per content locale. The delivery API resolves it
     * to one **flat** value — the default locale's, or the requested locale's through
     * the project's fallback chain — so the generated type ignores this marker on purpose: the
     * type is the same in every locale, and a site keeps building when a field becomes
     * translatable.
     */
    'x-localized'?: boolean;

    /** integer, number */
    minimum?: number;
    maximum?: number;

    /** array */
    items?: FieldSchema;
    minItems?: number;
    maxItems?: number;
    uniqueItems?: boolean;

    /**
     * A block list: an array whose items are blocks of the block types named here, each
     * carrying `_type` and `_key`. The schemas of the types come from GET /block-types.
     */
    'x-blocks'?: { types?: string[] };

    /**
     * A tree list: an object list whose items carry the items below them under
     * `_children`, at any depth — a menu.
     */
    'x-tree'?: Record<string, never>;

    /** object — only as the items of an object list */
    properties?: Record<string, FieldSchema>;
    required?: string[];
    additionalProperties?: boolean;
}

/**
 * The schema of one content type: always an object, always flat. A field is optional unless it is
 * named in `required` — there is no per-field flag.
 */
export interface ContentTypeSchema {
    type?: string;
    title?: string;
    description?: string;
    properties?: Record<string, FieldSchema>;
    required?: string[];
    additionalProperties?: boolean;
}

/**
 * What GET /api/delivery/content-types returns, the source the types are generated from.
 */
export interface DeliveryContentType {
    slug: string;
    name: string;
    schemaVersion: number;
    schema: ContentTypeSchema;
}

/**
 * One block type, from GET /api/delivery/block-types: a schema of fields like a content
 * type's, without entries of its own. Blocks of it live in the block lists of entries.
 */
export interface DeliveryBlockType {
    slug: string;
    name: string;
    schemaVersion: number;
    schema: ContentTypeSchema;
}

export interface DeliveryBlockTypeList extends DeliveryEnvelope {
    data: DeliveryBlockType[];
}

/** The schemas of a project's block types, by slug — what the generator reads a block list against. */
export type BlockTypeSchemas = Record<string, ContentTypeSchema>;

export interface DeliveryContentTypeList extends DeliveryEnvelope {
    data: DeliveryContentType[];

    /**
     * False on a release target with nothing activated yet: the schemas are there, the entries
     * are not (their routes answer 404).
     */
    activeRelease: boolean;
}

export interface CmsConnectionOptions {
    /** Defaults to the CMS_DELIVERY_URL environment variable. */
    baseUrl?: string;

    /** Defaults to the CMS_DELIVERY_TOKEN environment variable. */
    token?: string;

    /** Replaceable for tests. */
    fetch?: typeof globalThis.fetch;
}

export interface CmsCollectionsOptions extends CmsConnectionOptions {
    /** Passed to every collection's loader — see CmsLoaderOptions.locales. */
    locales?: CmsLocaleSelection;
}

/**
 * What a project's content types look like from the build's point of view.
 *
 * `configured: false` is the freshly cloned project without a .env — a legitimate state that
 * builds an empty site, not an error.
 */
export interface CmsContentTypes {
    configured: boolean;
    activeRelease: boolean;
    /** True when the token belongs to a draft target — the one build that gets edit markers. */
    draft: boolean;
    types: DeliveryContentType[];
}
