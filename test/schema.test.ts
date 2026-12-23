import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { blockTypeName, typesForContentType, zodForContentType } from '../src/schema.ts';
import type { BlockTypeSchemas, ContentTypeSchema, FieldSchema } from '../src/types.ts';

/**
 * The mapping from the supported JSON Schema subset to Zod and to TypeScript.
 *
 * What is asserted here is agreement with the *server*: the schema a build validates against has
 * to accept exactly what the CMS would have accepted on write, and the type has to describe what
 * the delivery API actually sends. Where the two could drift, the test says which side wins.
 */

const CMS = {
    id: '0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    slug: 'a-page',
    title: 'A page',
    type: 'page',
    publishedAt: null,
    updatedAt: null,
    locale: 'de',
    locales: { de: 'a-page' },
    defaultLocale: 'de',
    path: 'a-page',
    paths: { de: 'a-page' },
    parent: null,
};

/** A schema with one field, the shortest way to ask "what does this definition become?". */
function oneField(field: FieldSchema, required = true): ContentTypeSchema {
    return {
        type: 'object',
        additionalProperties: false,
        required: required ? ['sample'] : [],
        properties: { sample: field },
    };
}

function accepts(field: FieldSchema, value: unknown): boolean {
    return zodForContentType(oneField(field)).safeParse({ sample: value, cms: CMS }).success;
}

/** What the schema makes of an entry; zodForContentType() promises no particular shape. */
function parseEntry(schema: ContentTypeSchema, data: Record<string, unknown>): Record<string, unknown> {
    return zodForContentType(schema).parse(data) as Record<string, unknown>;
}

function typeOfField(field: FieldSchema, required = true): string {
    const line = typesForContentType(oneField(field, required), {
        type: 'page',
        schemaVersion: 1,
        from: 'release 1',
    })
        .split('\n')
        .find((candidate) => candidate.trimStart().startsWith('sample'));

    assert.ok(line, 'the generated type has a line for the field');

    return line.trim();
}

describe('scalars', () => {
    it('maps string', () => {
        assert.equal(typeOfField({ type: 'string' }), 'sample: string;');
        assert.ok(accepts({ type: 'string' }, 'text'));
        assert.ok(!accepts({ type: 'string' }, 7));
    });

    it('maps integer apart from number', () => {
        assert.equal(typeOfField({ type: 'integer' }), 'sample: number;');
        assert.equal(typeOfField({ type: 'number' }), 'sample: number;');
        assert.ok(accepts({ type: 'integer' }, 7));
        assert.ok(!accepts({ type: 'integer' }, 7.5), 'the server distinguishes the two as well');
        assert.ok(accepts({ type: 'number' }, 7.5));
    });

    it('maps boolean', () => {
        assert.equal(typeOfField({ type: 'boolean' }), 'sample: boolean;');
        assert.ok(accepts({ type: 'boolean' }, false));
        assert.ok(!accepts({ type: 'boolean' }, 'false'));
    });

    it('leaves a type it does not know as unknown rather than guessing', () => {
        assert.equal(typeOfField({ type: 'anything' }), 'sample: unknown;');
        assert.ok(accepts({ type: 'anything' }, { whatever: true }));
    });
});

describe('string constraints', () => {
    it('enforces minLength, maxLength and pattern', () => {
        assert.ok(!accepts({ type: 'string', minLength: 2 }, 'a'));
        assert.ok(accepts({ type: 'string', minLength: 2 }, 'ab'));
        assert.ok(!accepts({ type: 'string', maxLength: 2 }, 'abc'));
        assert.ok(!accepts({ type: 'string', pattern: '^[a-z]+$' }, 'Abc'));
        assert.ok(accepts({ type: 'string', pattern: '^[a-z]+$' }, 'abc'));
    });

    it('enforces the four formats, and keeps them strings', () => {
        assert.equal(typeOfField({ type: 'string', format: 'date' }), 'sample: string;');

        assert.ok(accepts({ type: 'string', format: 'date' }, '2026-01-02'));
        assert.ok(!accepts({ type: 'string', format: 'date' }, '2026-13-02'));
        assert.ok(accepts({ type: 'string', format: 'date-time' }, '2026-01-02T10:00:00Z'));
        assert.ok(!accepts({ type: 'string', format: 'date-time' }, '2026-01-02'));
        assert.ok(accepts({ type: 'string', format: 'email' }, 'a@example.com'));
        assert.ok(!accepts({ type: 'string', format: 'email' }, 'a@'));
        assert.ok(accepts({ type: 'string', format: 'uri' }, 'https://example.com'));
        assert.ok(!accepts({ type: 'string', format: 'uri' }, 'not-absolute'));
    });

    it('applies a length constraint on top of a format', () => {
        assert.ok(!accepts({ type: 'string', format: 'email', maxLength: 5 }, 'a@example.com'));
    });

    it('does not enforce contentMediaType, because the server does not either', () => {
        const richtext = { type: 'string', contentMediaType: 'text/html' };

        assert.equal(typeOfField(richtext), 'sample: string;');
        assert.ok(accepts(richtext, 'no HTML'), 'ContentConstraint only runs in strict mode');
    });

    it('turns enum into a literal union', () => {
        const field = { type: 'string', enum: ['left', 'right'] };

        assert.equal(typeOfField(field), 'sample: "left" | "right";');
        assert.ok(accepts(field, 'left'));
        assert.ok(!accepts(field, 'top'));
    });

    it('falls back to a plain string when enum holds no strings', () => {
        assert.equal(typeOfField({ type: 'string', enum: [] }), 'sample: string;');
        assert.ok(accepts({ type: 'string', enum: [] }, 'anything'));
    });
});

describe('numeric constraints', () => {
    it('enforces minimum and maximum', () => {
        assert.ok(!accepts({ type: 'integer', minimum: 1 }, 0));
        assert.ok(accepts({ type: 'integer', minimum: 1 }, 1));
        assert.ok(!accepts({ type: 'integer', maximum: 1 }, 2));
        assert.ok(accepts({ type: 'number', minimum: -1.5 }, -1.5));
    });
});

describe('arrays', () => {
    it('maps an array of scalars', () => {
        const field = { type: 'array', items: { type: 'string' } };

        assert.equal(typeOfField(field), 'sample: string[];');
        assert.ok(accepts(field, ['a', 'b']));
        assert.ok(!accepts(field, ['a', 7]));
    });

    it('parenthesises a union inside an array', () => {
        const field = { type: 'array', items: { type: 'string', enum: ['a', 'b'] } };

        assert.equal(typeOfField(field), 'sample: ("a" | "b")[];');
    });

    it('enforces minItems, maxItems and uniqueItems', () => {
        assert.ok(!accepts({ type: 'array', items: { type: 'string' }, minItems: 1 }, []));
        assert.ok(!accepts({ type: 'array', items: { type: 'string' }, maxItems: 1 }, ['a', 'b']));

        const unique = { type: 'array', items: { type: 'string' }, uniqueItems: true };
        assert.ok(accepts(unique, ['a', 'b']));
        assert.ok(!accepts(unique, ['a', 'a']));
    });

    it('does not enforce uniqueness when uniqueItems is false', () => {
        const field = { type: 'array', items: { type: 'string' }, uniqueItems: false };

        assert.ok(accepts(field, ['a', 'a']));
    });

    it('leaves an array without items open', () => {
        assert.equal(typeOfField({ type: 'array' }), 'sample: unknown[];');
        assert.ok(accepts({ type: 'array' }, ['a', 7]));
    });
});

describe('references to other entries', () => {
    const author: FieldSchema = { type: 'string', 'x-reference': { contentType: 'author' } };

    it('becomes an Astro collection reference in both outputs', () => {
        assert.equal(typeOfField(author), 'sample: { collection: "author"; id: string };');

        const parsed = parseEntry(oneField(author), { sample: 'anna-berg', cms: CMS });

        assert.deepEqual(parsed.sample, { collection: 'author', id: 'anna-berg' });
    });

    it('takes the slug the delivery API sends, not an id', () => {
        assert.ok(accepts(author, 'anna-berg'));
        assert.ok(!accepts(author, 7));
    });

    it('wins over the ordinary string mapping', () => {
        // Nothing the editor can produce, but a schema written by hand might: the reference is
        // what the field *is*, so neither the format nor the enum gets a say.
        const withFormat: FieldSchema = { ...author, format: 'uri' };

        assert.equal(typeOfField(withFormat), 'sample: { collection: "author"; id: string };');
        assert.ok(accepts(withFormat, 'anna-berg'), 'not measured as a uri');
    });

    it('maps a list of references', () => {
        const field: FieldSchema = { type: 'array', items: author };

        assert.equal(typeOfField(field), 'sample: { collection: "author"; id: string }[];');
        assert.deepEqual(parseEntry(oneField(field), { sample: ['a', 'b'], cms: CMS }).sample, [
            { collection: 'author', id: 'a' },
            { collection: 'author', id: 'b' },
        ]);
    });

    it('falls back to a plain string when the target is missing', () => {
        // The server rejects such a schema; the generator still has to produce *something*
        // rather than a reference into a collection that has no name.
        assert.equal(typeOfField({ type: 'string', 'x-reference': {} }), 'sample: string;');
    });
});

describe('assets from the media library', () => {
    const image: FieldSchema = { type: 'string', 'x-asset': { kind: 'image' } };

    /** What the delivery API substitutes for the stored id. */
    const asset = {
        url: 'http://img.localhost:8084/sig/rs:fit:0:0/aGVyby5qcGc',
        filename: 'hero.jpg',
        mimeType: 'image/jpeg',
        width: 1600,
        height: 900,
        alt: 'The team',
        title: null,
        variants: [
            { width: 320, url: 'http://img.localhost:8084/sig/rs:fit:320:0/aGVyby5qcGc' },
            { width: 1600, url: 'http://img.localhost:8084/sig/rs:fit:0:0/aGVyby5qcGc' },
        ],
    };

    it('becomes the object the server sends, not the string the schema declares', () => {
        assert.equal(
            typeOfField(image),
            'sample: { url: string; filename: string; mimeType: string; width: number | null; height: number | null; alt: string | null; title: string | null; variants: { width: number; url: string }[]; focalPoint?: { x: number; y: number } | null };',
        );

        assert.deepEqual(parseEntry(oneField(image), { sample: asset, cms: CMS }).sample, asset);
    });

    it('refuses the bare id, which is what the CMS stores and the API resolves', () => {
        assert.ok(!accepts(image, '01a1b5e0-3b74-b544-419d-566ca90717e0'));
    });

    it('allows no dimensions, because a PDF has no one size', () => {
        assert.ok(accepts(image, { ...asset, width: null, height: null }));
        assert.ok(accepts(image, { ...asset, alt: null }));
        assert.ok(!accepts(image, { ...asset, url: null }), 'a url it cannot show is not an asset');
    });

    it('needs the variants, which a document sends as an empty list', () => {
        const { variants: _, ...without } = asset;

        assert.ok(!accepts(image, without));
        assert.ok(accepts(image, { ...asset, variants: [] }));
    });

    it('refuses a variant without a width, which a srcset could not use', () => {
        assert.ok(!accepts(image, { ...asset, variants: [{ url: 'x' }] }));
    });

    it('takes a focal point, null, or none at all', () => {
        // Optional: an older CMS sends no key, a current one sends null for a picture
        // nobody gave a point.
        assert.ok(accepts(image, { ...asset, focalPoint: { x: 0.25, y: 0.7 } }));
        assert.ok(accepts(image, { ...asset, focalPoint: null }));
        assert.ok(accepts(image, asset));
        assert.ok(!accepts(image, { ...asset, focalPoint: { x: 0.25 } }), 'a point needs both');
        assert.ok(!accepts(image, { ...asset, focalPoint: 'center' }));
    });

    it('keeps keys it does not know', () => {
        // A later CMS may add keys here. A build against an older loader has to carry them
        // through rather than strip them — the same rule as for unknown entry fields.
        const parsed = parseEntry(oneField(image), { sample: { ...asset, srcset: 'x' }, cms: CMS });

        assert.equal((parsed.sample as Record<string, unknown>).srcset, 'x');
    });

    it('takes an empty annotation as "any file"', () => {
        assert.ok(typeOfField({ type: 'string', 'x-asset': {} }).includes('url: string'));
        assert.ok(accepts({ type: 'string', 'x-asset': {} }, { ...asset, mimeType: 'application/pdf' }));
    });

    it('wins over the ordinary string mapping', () => {
        const withFormat: FieldSchema = { ...image, format: 'uri' };

        assert.ok(typeOfField(withFormat).includes('url: string'), 'not measured as a uri');
    });

    it('maps a gallery', () => {
        const field: FieldSchema = { type: 'array', items: image };

        // Parenthesised, because arrayType() wraps anything containing "|" — here the nullable
        // members inside the object. Redundant around an object literal and harmless; the rule
        // exists for a real union, where "a" | "b"[] would read as "a" | ("b"[]).
        assert.ok(typeOfField(field).startsWith('sample: ({ url: string;'));
        assert.ok(typeOfField(field).endsWith('focalPoint?: { x: number; y: number } | null })[];'));
        assert.deepEqual(parseEntry(oneField(field), { sample: [asset], cms: CMS }).sample, [asset]);
    });
});

describe('required, and what is not', () => {
    it('marks a field outside required as optional in both outputs', () => {
        assert.equal(typeOfField({ type: 'string' }, false), 'sample?: string;');
        assert.ok(zodForContentType(oneField({ type: 'string' }, false)).safeParse({ cms: CMS }).success);
    });

    it('refuses a missing required field', () => {
        assert.ok(!zodForContentType(oneField({ type: 'string' })).safeParse({ cms: CMS }).success);
    });

    it('treats a schema without required as all-optional', () => {
        const schema: ContentTypeSchema = { type: 'object', properties: { a: { type: 'string' } } };

        assert.ok(zodForContentType(schema).safeParse({ cms: CMS }).success);
        assert.match(typesForContentType(schema, { type: 'page', schemaVersion: 1, from: 'release 1' }), /a\?: string;/);
    });
});

describe('the shape around the fields', () => {
    it('keeps a field the schema does not know', () => {
        const parsed = parseEntry(oneField({ type: 'string' }), {
            sample: 'text',
            fromTheRelease: 'still here',
            cms: CMS,
        });

        assert.deepEqual(parsed, { sample: 'text', fromTheRelease: 'still here', cms: CMS });
    });

    it('carries the cms object in both outputs', () => {
        const schema = oneField({ type: 'string' });

        assert.match(
            typesForContentType(schema, { type: 'page', schemaVersion: 1, from: 'release 1' }),
            /cms: \{ id: string; slug: string; title: string; type: string \| null; publishedAt: string \| null; updatedAt: string \| null; locale: string; locales: Record<string, string>; defaultLocale: string; path: string; paths: Record<string, string>; parent: \{ collection: string; id: string \} \| null \};/,
        );
        assert.ok(!zodForContentType(schema).safeParse({ sample: 'text' }).success, 'cms is not optional');
        assert.ok(zodForContentType(schema).safeParse({ sample: 'text', cms: { ...CMS, type: null } }).success);
        const { locale: _, ...withoutLocale } = CMS;
        assert.ok(!zodForContentType(schema).safeParse({ sample: 'text', cms: withoutLocale }).success, 'every entry has a locale');
    });

    it('lets the content type win over cms, the way the loader flattens', () => {
        const schema: ContentTypeSchema = {
            type: 'object',
            required: ['cms'],
            properties: { cms: { type: 'string' } },
        };

        // flatten() in loader.ts sets cms last, so the loader's own value is what arrives here.
        assert.ok(zodForContentType(schema).safeParse({ cms: CMS }).success);
    });

    it('exports a type named Entry, which is what Astro imports', () => {
        const types = typesForContentType(oneField({ type: 'string' }), {
            type: 'page',
            schemaVersion: 3,
            from: 'release 7',
        });

        assert.match(types, /^export type Entry = \{$/m);
        assert.match(types, /schema version 3, release 7/);
        assert.match(types, /Do not edit/);
    });

    it('writes title or description as a doc comment', () => {
        const types = typesForContentType(oneField({ type: 'string', description: 'Shown above the text.' }), {
            type: 'page',
            schemaVersion: 1,
            from: 'release 1',
        });

        assert.match(types, /\/\*\* Shown above the text\. \*\//);
    });

    it('quotes a field name that is not an identifier', () => {
        const schema: ContentTypeSchema = {
            type: 'object',
            required: ['with-dash'],
            properties: { 'with-dash': { type: 'string' } },
        };

        assert.match(typesForContentType(schema, { type: 'page', schemaVersion: 1, from: 'release 1' }), /"with-dash": string;/);
    });
});

describe('defaults stay out of it', () => {
    /**
     * EntryDataValidator runs justinrainbow/json-schema without CHECK_MODE_APPLY_DEFAULTS, so the
     * server never fills a default in. A Zod .default() would invent data the API did not send.
     */
    it('does not fill a default in', () => {
        const field = { type: 'boolean', default: false };
        const parsed = parseEntry(oneField(field, false), { cms: CMS });

        assert.ok(!('sample' in parsed), 'the field is absent, not false');
    });
});

describe('a translatable field', () => {
    it('is typed flat, as the delivery API resolves it to one locale', () => {
        const localized = { type: 'string', maxLength: 10, 'x-localized': true };
        const plain = { type: 'string', maxLength: 10 };
        const meta = { type: 'page', schemaVersion: 1, from: 'release 1' };

        assert.equal(typesForContentType(oneField(localized), meta), typesForContentType(oneField(plain), meta));
        assert.ok(zodForContentType(oneField(localized)).safeParse({ cms: CMS, sample: 'Hello' }).success);
    });
});

describe('blocks and object lists', () => {
    const META = { type: 'landing', schemaVersion: 1, from: 'release 1' };
    const landing: ContentTypeSchema = {
        type: 'object',
        required: ['sections'],
        properties: {
            sections: { type: 'array', 'x-blocks': { types: ['hero', 'faq', 'carousel'] } },
            figures: {
                type: 'array',
                items: { type: 'object', required: ['value'], properties: { value: { type: 'integer' }, unit: { type: 'string' } } },
            },
        },
    };
    const blocks: BlockTypeSchemas = {
        hero: { type: 'object', required: ['heading'], properties: { heading: { type: 'string', maxLength: 10 } } },
        faq: {
            type: 'object',
            properties: {
                questions: {
                    type: 'array',
                    items: { type: 'object', required: ['question'], properties: { question: { type: 'string' } } },
                },
            },
        },
    };

    it('names a type per block type and unions them in the list', () => {
        const types = typesForContentType(landing, META, blocks);

        assert.match(types, /export type HeroBlock = \{\n    _type: "hero";\n    _key: string;\n    heading: string;\n\};/);
        assert.match(types, /questions\?: \{ _key: string; question: string \}\[\];/);
        assert.match(types, /sections: \(HeroBlock \| FaqBlock\)\[\];/, 'a type without a schema is left out');
        assert.match(types, /figures\?: \{ _key: string; value: number; unit\?: string \}\[\];/);
    });

    it('validates each block against its own type', () => {
        const schema = zodForContentType(landing, blocks);
        const entry = (sections: unknown[]) => ({ cms: CMS, sections });

        assert.ok(
            schema.safeParse(
                entry([
                    { _type: 'hero', _key: 'a', heading: 'Hello' },
                    { _type: 'faq', _key: 'b', questions: [{ _key: 'c', question: 'What?' }] },
                ]),
            ).success,
        );
        assert.ok(
            !schema.safeParse(entry([{ _type: 'hero', _key: 'a', heading: 'far too long here' }])).success,
            'the maxLength of the hero',
        );
        assert.ok(
            !schema.safeParse(entry([{ _type: 'faq', _key: 'b', questions: [{ _key: 'c' }] }])).success,
            'a required field of an object list item',
        );
        assert.ok(!schema.safeParse(entry([{ _type: 'quote', _key: 'a' }])).success, 'an unknown type');
        assert.ok(!schema.safeParse(entry([{ _type: 'hero', heading: 'Hello' }])).success, 'a block without key');
    });

    it('keeps fields a block carries beyond its schema', () => {
        const result = zodForContentType(landing, blocks).safeParse({
            cms: CMS,
            sections: [{ _type: 'hero', _key: 'a', heading: 'Hello', alt: 'stays' }],
        });

        assert.ok(result.success);
        assert.equal((result.data as { sections: { alt: string }[] }).sections[0]?.alt, 'stays');
    });

    it('names block types in PascalCase', () => {
        assert.equal(blockTypeName('faq'), 'FaqBlock');
        assert.equal(blockTypeName('image-text'), 'ImageTextBlock');
        assert.equal(blockTypeName('2columns'), 'Type2columnsBlock');
    });

    it('names no block type for a schema without lists', () => {
        const plain = oneField({ type: 'array', items: { type: 'string' } });

        assert.equal(typesForContentType(plain, META, blocks), typesForContentType(plain, META));
        assert.ok(!typesForContentType(plain, META, blocks).includes('Block'));
    });
});
