import type { FieldSchema } from './types.ts';

/**
 * Which widget a field of a content type is edited with. Its own module, free of
 * node:*, because the browser extension bundles it as well as the build integration.
 */

/** Everything a field can be drawn as. The same values as WIDGET in the CMS (assets/vue/utils/cmsSchema.js). */
export type Widget =
    | 'text'
    | 'textarea'
    | 'richtext'
    | 'select'
    | 'date'
    | 'datetime'
    | 'email'
    | 'url'
    | 'integer'
    | 'number'
    | 'boolean'
    | 'reference'
    | 'asset'
    | 'list';

const SCALAR_FORMATS: Record<string, Widget> = {
    date: 'date',
    'date-time': 'datetime',
    email: 'email',
    uri: 'url',
};

/**
 * Which widget a field asks for, or null when it cannot be drawn.
 *
 * A port of the CMS editor's own mapping, in the same order of precedence. test/editable.test.ts
 * pins the cases so the two cannot drift silently.
 */
export function widgetFor(field: FieldSchema | undefined): Widget | null {
    if (!field || typeof field !== 'object') {
        return null;
    }

    switch (field.type) {
        case 'string':
            if (field['x-reference']) {
                return 'reference';
            }
            if (field['x-asset']) {
                return 'asset';
            }
            if (Array.isArray(field.enum)) {
                return 'select';
            }
            if (field.format) {
                return SCALAR_FORMATS[field.format] ?? null;
            }
            if (field.contentMediaType === 'text/html') {
                return 'richtext';
            }
            if (field.contentMediaType === 'text/plain') {
                return 'textarea';
            }

            return 'text';
        case 'integer':
            return 'integer';
        case 'number':
            return 'number';
        case 'boolean':
            return 'boolean';
        case 'array':
            return widgetFor(field.items) === null ? null : 'list';
        default:
            return null;
    }
}
