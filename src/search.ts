/**
 * The site search in the browser.
 *
 * Its own module, free of node:* and of Astro, so a page script imports it as it is. It talks to
 * the platform's public search service: no key, one environment, one language per query. What
 * the build needs to know — whether there is a search and where — comes from getSearchConfig()
 * in the main entry; this module only uses it.
 *
 * ```ts
 * import { createSearch, renderSegments } from '@sitepool/cms-loader/search';
 * const search = createSearch(config);              // config from getSearchConfig()
 * const answer = await search.query('anna', { locale: 'de' });
 * if (answer === null) { ...no search for this site... }
 * ```
 */

/** Whether and where a site searches — `GET /api/delivery/search`. */
export interface CmsSearchConfig {
    enabled: boolean;
    endpoint: string | null;
    environment: string | null;
    locales: string[];
}

/** A piece of a title or snippet; `match` marks what the query found. */
export interface CmsSearchSegment {
    text: string;
    match: boolean;
}

export interface CmsSearchHit {
    /** A path on this site (`/team/`, `/en/team/`), never with a host: it holds on every alias. */
    url: string;
    title: CmsSearchSegment[];
    snippet: CmsSearchSegment[];
    description: string | null;
    /** The content type, from `<meta name="sitepool:type">`, or null for an overview page. */
    type: string | null;
    image: string | null;
}

export interface CmsSearchAnswer {
    query: string;
    locale: string;
    total: number;
    hits: CmsSearchHit[];
}

export interface CmsSearchQuery {
    locale: string;
    /** Only pages of this content type. */
    type?: string;
    /** 1–20, 10 when left out. */
    limit?: number;
    /** 0–200. */
    offset?: number;
    signal?: AbortSignal;
}

export interface CmsSearch {
    /**
     * The hits for a query, or null when this site has no search (any more): switched off,
     * never indexed, or the language has no index. Throws when the service cannot be reached or
     * refuses the query.
     */
    query(q: string, options: CmsSearchQuery): Promise<CmsSearchAnswer | null>;
}

/** The longest query the service takes. */
export const MAX_QUERY_LENGTH = 200;

export function createSearch(
    config: Pick<CmsSearchConfig, 'endpoint' | 'environment'>,
    doFetch: typeof globalThis.fetch = (...args) => globalThis.fetch(...args),
): CmsSearch {
    const { endpoint, environment } = config;

    if (!endpoint || !environment) {
        throw new Error('This site has no search: the configuration names no endpoint or environment.');
    }

    const base = `${endpoint.replace(/\/+$/, '')}/v1/environments/${encodeURIComponent(environment)}/search`;

    return {
        async query(q, options) {
            const params = new URLSearchParams({ q: q.trim().slice(0, MAX_QUERY_LENGTH), locale: options.locale });
            if (options.type) params.set('type', options.type);
            if (options.limit !== undefined) params.set('limit', String(options.limit));
            if (options.offset !== undefined) params.set('offset', String(options.offset));

            const response = await doFetch(`${base}?${params}`, {
                headers: { Accept: 'application/json' },
                signal: options.signal,
            });

            if (response.status === 404) {
                return null;
            }

            if (!response.ok) {
                let message = '';
                try {
                    message = ((await response.json()) as { error?: string }).error ?? '';
                } catch {
                    // The status carries the message.
                }

                throw new Error(`The search answered ${response.status}${message ? `: ${message}` : '.'}`);
            }

            return (await response.json()) as CmsSearchAnswer;
        },
    };
}

/** What renderSegments() writes, as data — for tests and for markup other than the DOM. */
export type CmsSegmentNode = { mark: false; text: string } | { mark: true; text: string };

export function segmentNodes(segments: CmsSearchSegment[]): CmsSegmentNode[] {
    return segments.map((segment) => ({ mark: segment.match, text: segment.text }));
}

/**
 * Puts segments into an element: text nodes, a `<mark>` around each match. Never HTML — a page
 * title holding `<script>` stays text.
 */
export function renderSegments(element: Element, segments: CmsSearchSegment[]): void {
    const document = element.ownerDocument;
    element.replaceChildren(
        ...segmentNodes(segments).map((node) => {
            if (!node.mark) {
                return document.createTextNode(node.text);
            }

            const mark = document.createElement('mark');
            mark.textContent = node.text;

            return mark;
        }),
    );
}
