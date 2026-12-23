import type { CmsLoaderOptions } from './types.ts';

/**
 * Where the delivery API is and how to talk to it — shared by the loader, the collections, the
 * locales and the manifest, so none of them imports another for it.
 */

export function baseUrl(options: Pick<CmsLoaderOptions, 'baseUrl'>): string {
    const value = options.baseUrl ?? process.env.CMS_DELIVERY_URL;

    if (!value) {
        throw new Error('No delivery URL. Pass baseUrl to cmsLoader() or set CMS_DELIVERY_URL, e.g. https://cms.example.com/api/delivery');
    }

    return value.replace(/\/+$/, '');
}

export function token(options: Pick<CmsLoaderOptions, 'token'>): string {
    const value = options.token ?? process.env.CMS_DELIVERY_TOKEN;

    if (!value) {
        throw new Error(
            'No delivery token. Pass token to cmsLoader() or set CMS_DELIVERY_TOKEN. Create one in the CMS, in the project under "API & tokens".',
        );
    }

    return value;
}

/**
 * The two failures that actually happen deserve to say what to do about them, rather than
 * surfacing as a bare status code in the middle of a build.
 */
export async function describeFailure(response: Response, options: Partial<Pick<CmsLoaderOptions, 'type'>>): Promise<string> {
    if (response.status === 401) {
        return 'The delivery API rejected the token (401). Check CMS_DELIVERY_TOKEN, and that it belongs to this project.';
    }

    if (response.status === 404 && options.type !== undefined) {
        return `No published content for "${options.type}" (404). Either the environment has no active release yet — activate one in the CMS — or no content type has this slug.`;
    }

    let excerpt = '';
    try {
        excerpt = (await response.text()).slice(0, 200).trim();
    } catch {
        // The body is a courtesy; the status carries the message.
    }

    return `The delivery API answered ${response.status}.${excerpt ? ` ${excerpt}` : ''}`;
}
