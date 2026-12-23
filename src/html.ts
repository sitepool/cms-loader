import { access } from 'node:fs/promises';
import path from 'node:path';

/** What the integrations need to read and write built pages. Not part of the public interface. */

export function decodeAttribute(value: string): string {
    return value
        .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

export function escapeAttribute(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** The HTML file of a page in either build.format, or null for a page without one (an endpoint). */
export async function findHtml(root: string, pathname: string): Promise<string | null> {
    const trimmed = pathname.replace(/^\/+|\/+$/g, '');
    const candidates =
        trimmed === '' ? [path.join(root, 'index.html')] : [path.join(root, trimmed, 'index.html'), path.join(root, `${trimmed}.html`)];

    for (const candidate of candidates) {
        try {
            await access(candidate);

            return candidate;
        } catch {
            // the other format, or no HTML at all
        }
    }

    return null;
}
