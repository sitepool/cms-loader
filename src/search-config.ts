import { baseUrl, describeFailure, token } from './connection.ts';
import type { CmsSearchConfig } from './search.ts';
import type { CmsConnectionOptions } from './types.ts';

/**
 * Whether this build's environment has a site search, and where it is asked — read once
 * per process from GET /api/delivery/search, like getContentLocales().
 *
 * Null without a CMS connection, and null against an older CMS (404), with a warning:
 * a site then simply has no search box.
 */

let cached: Promise<CmsSearchConfig | null> | null = null;

export function getSearchConfig(options: CmsConnectionOptions = {}): Promise<CmsSearchConfig | null> {
    const injected = options.baseUrl !== undefined || options.token !== undefined || options.fetch !== undefined;

    if (injected) {
        return fetchSearchConfig(options);
    }

    cached ??= fetchSearchConfig(options);

    return cached;
}

/** Drops the process-wide answer. For tests. */
export function resetSearchConfigCache(): void {
    cached = null;
}

async function fetchSearchConfig(options: CmsConnectionOptions): Promise<CmsSearchConfig | null> {
    const hasUrl = Boolean(options.baseUrl ?? process.env.CMS_DELIVERY_URL);
    const hasToken = Boolean(options.token ?? process.env.CMS_DELIVERY_TOKEN);

    if (!hasUrl && !hasToken) {
        return null;
    }

    const doFetch = options.fetch ?? globalThis.fetch;
    const response = await doFetch(`${baseUrl(options)}/search`, {
        headers: { Authorization: `Bearer ${token(options)}`, Accept: 'application/json' },
    });

    if (response.status === 404) {
        console.warn('[cms-loader] The delivery API has no /search route (an older CMS): the site is built without a search.');

        return null;
    }

    if (!response.ok) {
        throw new Error(await describeFailure(response, {}));
    }

    const { data } = (await response.json()) as { data: CmsSearchConfig };

    return data.enabled && data.endpoint && data.environment
        ? data
        : { enabled: false, endpoint: null, environment: null, locales: data.locales ?? [] };
}
