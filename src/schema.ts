import { z } from 'astro/zod';
import type { BlockTypeSchemas, ContentTypeSchema, FieldSchema } from './types.ts';

/**
 * Turns a content type's JSON Schema into a Zod schema and into the TypeScript Astro writes
 * next to the collection.
 *
 * Both come out of FIELD_TYPES below, which is the point: the schema that validates a build and
 * the type a template is written against cannot drift apart if one table produces both.
 *
 * Two field types are not JSON Schema types at all. A string carrying `x-reference` is a pointer
 * to an entry of another content type and becomes an Astro collection reference; one carrying
 * `x-asset` is a pointer to a file, and the delivery API has already replaced the id with the
 * object a template needs. See referenceTargets() and ASSET_SCHEMA below.
 *
 * `x-localized` is read and deliberately changes nothing: the delivery API resolves a
 * translatable field to one flat value in the locale asked for, so the type is the flat
 * one in every locale. Which locale an entry is in says `cms.locale`.
 *
 * A field can hold a list of objects: an **object list** (`items` an object)
 * becomes `z.array(z.looseObject({ _key, … }))`, a **block list** (`x-blocks`) a
 * `z.discriminatedUnion('_type', …)` over the block types it allows, read from the block type
 * schemas passed in. Each of those gets a named type in the generated module (`HeroBlock`), so
 * a template can narrow on `block._type` and import nothing.
 *
 * An object list can be a **tree list** (`x-tree`): its items carry the items
 * below them under `_children`, which the Zod schema reads recursively (`z.lazy`) and the
 * generated module names (`MenuItem`). A reference may name several target types; it then
 * arrives as `{ type, slug }` and leaves as `{ collection, id }` like any other.
 *
 * The subset this understands is the one the CMS accepts for a content type. What it mirrors, though,
 * is the CMS's *runtime* check of an entry — `format` is enforced there, `contentMediaType` is not,
 * and `default` is never applied. A generator that followed the documentation instead would end
 * up stricter or more permissive than the API it reads, and a type that disagrees with the server
 * is worse than no type at all.
 */

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The structural fields the loader puts under "cms". Declared here as well as in types.ts because
 * the generated type has to carry them: they are part of what a template reads.
 */
const CMS_META_SCHEMA = z.object({
    id: z.string(),
    slug: z.string(),
    title: z.string(),
    type: z.string().nullable(),
    publishedAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
    locale: z.string(),
    locales: z.record(z.string(), z.string()),
    defaultLocale: z.string(),
    path: z.string(),
    paths: z.record(z.string(), z.string()),
    parent: z.object({ collection: z.string(), id: z.string() }).nullable(),
});

const CMS_META_TYPE =
    '{ id: string; slug: string; title: string; type: string | null; publishedAt: string | null; updatedAt: string | null; locale: string; locales: Record<string, string>; defaultLocale: string; path: string; paths: Record<string, string>; parent: { collection: string; id: string } | null }';

/**
 * What an asset field arrives as: the delivery API resolves the id it stores into the object
 * below, so a template writes `<img src={page.data.image.url} width={…}>` and needs no second
 * request.
 *
 * Loose rather than strict, for the same reason zodForContentType() is: the CMS may add keys
 * here, and a build must keep the ones the loader does not know rather than strip them. `width`
 * and `height` are nullable because a PDF has no one size, and `alt`/`title` because nobody has
 * to have written them yet.
 *
 * `variants` are the widths imgproxy renders, ascending, with the full size last at
 * its own width — so `variants.map(v => `${v.url} ${v.width}w`)` is a complete srcset. A document
 * has none: an empty list.
 *
 * `focalPoint` is where the picture may be cut least, `{x, y}` from 0 to 1 from the
 * top left, or null — for `object-position`. Optional, so the loader also reads an older CMS that
 * does not send it.
 *
 * A field whose asset cannot be resolved does not arrive as null — the server drops the key
 * entirely, so the field reads as absent. That is why nothing here is nullable at the top.
 */
const ASSET_SCHEMA = z.looseObject({
    url: z.string(),
    filename: z.string(),
    mimeType: z.string(),
    width: z.number().nullable(),
    height: z.number().nullable(),
    alt: z.string().nullable(),
    title: z.string().nullable(),
    variants: z.array(z.object({ width: z.number(), url: z.string() })),
    focalPoint: z.object({ x: z.number(), y: z.number() }).nullable().optional(),
});

const ASSET_TYPE =
    '{ url: string; filename: string; mimeType: string; width: number | null; height: number | null; alt: string | null; title: string | null; variants: { width: number; url: string }[]; focalPoint?: { x: number; y: number } | null }';

/**
 * The four formats the CMS allows, each with the Zod schema that checks the same thing the
 * server's FormatConstraint does. The TypeScript side stays `string` throughout — the API sends
 * strings and templates expect strings, so turning a date into a Date here would only invent a
 * conversion nobody asked for.
 */
const STRING_FORMATS: Record<string, () => z.ZodType> = {
    date: () => z.iso.date(),
    'date-time': () => z.iso.datetime({ offset: true }),
    email: () => z.email(),
    uri: () => z.url(),
};

/**
 * What a field is read against beyond itself: the schemas of the project's block types, and the
 * names the generated module gives the items of its tree lists, which are recursive and
 * therefore need a name to refer to themselves by.
 */
interface Context {
    blockTypes: BlockTypeSchemas;
    treeNames?: Map<FieldSchema, string>;
}

interface FieldType {
    zod: (field: FieldSchema, context: Context) => z.ZodType;
    ts: (field: FieldSchema, context: Context) => string;
}

const FIELD_TYPES: Record<string, FieldType> = {
    string: { zod: stringSchema, ts: stringType },
    integer: { zod: (field) => withNumberChecks(z.int(), field), ts: () => 'number' },
    number: { zod: (field) => withNumberChecks(z.number(), field), ts: () => 'number' },
    boolean: { zod: () => z.boolean(), ts: () => 'boolean' },
    array: { zod: arraySchema, ts: arrayType },
};

/** "faq" → "FaqBlock", the name the generated module gives a block type. */
export function blockTypeName(slug: string): string {
    return `${pascal(slug)}Block`;
}

/** "menu" → "MenuItem", the name the generated module gives the items of a tree list. */
export function treeItemName(field: string): string {
    return `${pascal(field)}Item`;
}

function pascal(name: string): string {
    const words = name.split(/[^A-Za-z0-9]+/).filter((word) => word !== '');
    const joined = words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');

    return /^[0-9]/.test(joined) || joined === '' ? 'Type' + joined : joined;
}

/**
 * The Zod schema for one entry as the loader hands it to Astro — the content type's fields at the
 * top level, the structural ones under "cms".
 *
 * Deliberately loose, not strict. The schemas come from the editorial working copy and the entries
 * from the active release, so the two are allowed to disagree; `z.object` would silently *strip* a
 * field the release still carries and the schema no longer declares, and `z.strictObject` would
 * turn that disagreement into a failed build. Keep what the API sent, type what the schema knows.
 */
export function zodForContentType(schema: ContentTypeSchema, blockTypes: BlockTypeSchemas = {}): z.ZodType {
    const shape = fieldsShape(schema, { blockTypes });

    // Set last, exactly like flatten() in loader.ts: a content type may define "cms" itself, and
    // the loader's own value is the one that survives.
    shape.cms = CMS_META_SCHEMA;

    return z.looseObject(shape);
}

/**
 * The module body Astro writes to .astro/loaders/<collection>.ts. The exported name has to be
 * `Entry` — that is what Astro's type generator imports.
 */
export function typesForContentType(
    schema: ContentTypeSchema,
    source: { type: string; schemaVersion: number; from: string },
    blockTypes: BlockTypeSchemas = {},
): string {
    const context: Context = { blockTypes, treeNames: new Map() };
    const lines: string[] = [
        '// Generated by @sitepool/cms-loader. Do not edit.',
        `// Content type "${source.type}", schema version ${source.schemaVersion}, ${source.from}.`,
        '',
    ];

    // The items of every tree list get a name first: their `_children` are a list of them.
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
        if (isTreeList(field)) {
            context.treeNames?.set(field, treeItemName(name));
        }
    }

    // One named type per block type this content type can hold, ahead of Entry.
    for (const slug of usedBlockTypes(schema, blockTypes)) {
        lines.push(`export type ${blockTypeName(slug)} = {`, `    _type: ${JSON.stringify(slug)};`, '    _key: string;');
        lines.push(...fieldLines(blockTypes[slug] as ContentTypeSchema, context), '};', '');
    }

    for (const [field, name] of context.treeNames ?? []) {
        lines.push(`export type ${name} = ${objectItemType(field, context, `    _children?: ${name}[];`)};`, '');
    }

    lines.push('export type Entry = {', ...fieldLines(schema, context), `    cms: ${CMS_META_TYPE};`, '};', '');

    return lines.join('\n');
}

/**
 * Every reference in an entry's data, rewritten by `rewrite`: in a translation the
 * delivery sends the slug the target carries there, and the loader stores that target under
 * `<locale>/<slug>` — so the value has to say the same before parseData() turns it into
 * `{ collection, id }`, or getEntry() would miss.
 *
 * Walks the shape the schema describes, the way the generator reads it: top-level fields, lists
 * of references, object lists and block lists (a block by its `_type`). A value
 * of an unexpected shape is left alone — parseData() is where that surfaces, as it does without
 * locales. Pure; the input is not changed.
 */
export function localizeReferences(
    schema: ContentTypeSchema,
    data: Record<string, unknown>,
    rewrite: (slug: string) => string,
    blockTypes: BlockTypeSchemas = {},
): Record<string, unknown> {
    const out: Record<string, unknown> = { ...data };

    for (const [name, field] of Object.entries(schema.properties ?? {})) {
        if (name in out) {
            out[name] = referencesIn(field, out[name], rewrite, blockTypes);
        }
    }

    return out;
}

function referencesIn(field: FieldSchema, value: unknown, rewrite: (slug: string) => string, blockTypes: BlockTypeSchemas): unknown {
    if (field.type === 'string') {
        const targets = referenceTargets(field);

        if (targets.length === 1 && typeof value === 'string') {
            return rewrite(value);
        }

        // Several target types: `{ type, slug }`, the slug is what moves.
        if (targets.length > 1 && isRecord(value) && typeof value.slug === 'string') {
            return { ...value, slug: rewrite(value.slug) };
        }

        return value;
    }

    if (field.type !== 'array' || !Array.isArray(value)) {
        return value;
    }

    if (isBlockList(field)) {
        return value.map((block: unknown) => {
            const schema = isRecord(block) && typeof block._type === 'string' ? blockTypes[block._type] : undefined;

            return schema && isRecord(block) ? localizeReferences(schema, block, rewrite, blockTypes) : block;
        });
    }

    if (isObjectList(field) && field.items) {
        const items = field.items as ContentTypeSchema;
        const tree = isTreeList(field);

        return value.map((item: unknown) => {
            if (!isRecord(item)) {
                return item;
            }

            const out = localizeReferences(items, item, rewrite, blockTypes);

            // A tree's children are items of the same list.
            if (tree && Array.isArray(item._children)) {
                out._children = referencesIn(field, item._children, rewrite, blockTypes);
            }

            return out;
        });
    }

    return field.items ? value.map((item: unknown) => referencesIn(field.items as FieldSchema, item, rewrite, blockTypes)) : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The lines of an object type's fields, one per property, with its comment. */
function fieldLines(schema: ContentTypeSchema, context: Context): string[] {
    const required = new Set(schema.required ?? []);
    const lines: string[] = [];

    for (const [name, field] of Object.entries(schema.properties ?? {})) {
        const comment = field.description ?? field.title;
        if (comment) {
            lines.push(`    /** ${comment.replace(/\*\//g, '*\\/')} */`);
        }

        lines.push(`    ${propertyKey(name)}${required.has(name) ? '' : '?'}: ${tsForField(field, context)};`);
    }

    return lines;
}

function propertyKey(name: string): string {
    return FIELD_NAME_PATTERN.test(name) ? name : JSON.stringify(name);
}

/** The Zod shape of an object's fields, optional unless required. */
function fieldsShape(schema: ContentTypeSchema, context: Context): Record<string, z.ZodType> {
    const required = new Set(schema.required ?? []);
    const shape: Record<string, z.ZodType> = {};

    for (const [name, field] of Object.entries(schema.properties ?? {})) {
        const value = zodForField(field, context);
        shape[name] = required.has(name) ? value : value.optional();
    }

    return shape;
}

/** The block types a schema's block lists allow and the project has, in order of appearance. */
function usedBlockTypes(schema: ContentTypeSchema, blockTypes: BlockTypeSchemas): string[] {
    const used = new Set<string>();

    for (const field of Object.values(schema.properties ?? {})) {
        for (const slug of allowedBlockTypes(field, blockTypes)) {
            used.add(slug);
        }
    }

    return [...used];
}

/**
 * The types a block list allows *and* has a schema for. The delivery drops a block of any other
 * type (DataWalker::withoutForeignBlocks()), so a type without a schema can never arrive.
 */
function allowedBlockTypes(field: FieldSchema, blockTypes: BlockTypeSchemas): string[] {
    const types = field['x-blocks']?.types;

    return Array.isArray(types) ? types.filter((slug) => typeof slug === 'string' && blockTypes[slug] !== undefined) : [];
}

function isBlockList(field: FieldSchema): boolean {
    return field.type === 'array' && field['x-blocks'] !== undefined;
}

function isObjectList(field: FieldSchema): boolean {
    return field.type === 'array' && field.items?.type === 'object';
}

/** A tree list: an object list with `x-tree`, its items carrying `_children`. */
export function isTreeList(field: FieldSchema): boolean {
    return isObjectList(field) && typeof field['x-tree'] === 'object' && field['x-tree'] !== null;
}

function zodForField(field: FieldSchema, context: Context): z.ZodType {
    return FIELD_TYPES[field.type ?? '']?.zod(field, context) ?? z.unknown();
}

function tsForField(field: FieldSchema, context: Context): string {
    return FIELD_TYPES[field.type ?? '']?.ts(field, context) ?? 'unknown';
}

/**
 * `enum` replaces the base schema rather than adding to it, which also drops any length or pattern
 * constraint sitting beside it. The server would check those too, but a fixed list of values that
 * also needs a minimum length is not a thing the editor can produce — and the narrower check wins
 * either way.
 */
function stringSchema(field: FieldSchema): z.ZodType {
    const targets = referenceTargets(field);
    if (targets.length === 1) {
        const target = targets[0] as string;

        return z.string().transform((id) => ({ collection: target, id }));
    }

    // Several target types: the delivery says which one.
    if (targets.length > 1) {
        return z
            .object({ type: z.enum(targets as [string, ...string[]]), slug: z.string() })
            .transform(({ type, slug }) => ({ collection: type, id: slug }));
    }

    // Before enum and format, exactly like the reference above: the annotation says what the
    // value *is*, and the declared "string" describes what the CMS stores, not what is sent.
    if (field['x-asset'] !== undefined) {
        return ASSET_SCHEMA;
    }

    const values = enumValues(field);
    if (values) {
        return z.enum(values);
    }

    const base = STRING_FORMATS[field.format ?? '']?.() ?? z.string();

    return withStringChecks(base, field);
}

function stringType(field: FieldSchema): string {
    const targets = referenceTargets(field);
    if (targets.length > 0) {
        return `{ collection: ${targets.map((target) => JSON.stringify(target)).join(' | ')}; id: string }`;
    }

    if (field['x-asset'] !== undefined) {
        return ASSET_TYPE;
    }

    const values = enumValues(field);

    return values ? values.map((value) => JSON.stringify(value)).join(' | ') : 'string';
}

/**
 * A reference arrives as the slug of the target entry and leaves as `{ collection, id }` — the
 * shape Astro's own `reference()` produces and `getEntry()` / `getEntries()` take, so a template
 * writes `await getEntry(page.data.author)` and nothing else.
 *
 * Built here instead of imported from `astro:content`: that module is virtual and only exists
 * inside an Astro project, so importing it would cost this package its own test run. The
 * existence of the target is not checked — the server refuses to cut a release whose entries
 * point outside it, which is a better place to find out than a failed build.
 */
export function referenceTargets(field: FieldSchema): string[] {
    const target = field['x-reference']?.contentType;

    if (typeof target === 'string') {
        return target === '' ? [] : [target];
    }

    return Array.isArray(target) ? [...new Set(target.filter((slug) => typeof slug === 'string' && slug !== ''))] : [];
}

/**
 * Loose objects for blocks and list items, for the reason zodForContentType() gives: a field the
 * release still carries and today's schema dropped must survive, not fail the build.
 */
function itemSchema(field: FieldSchema, context: Context): z.ZodType {
    if (isBlockList(field)) {
        const blocks = allowedBlockTypes(field, context.blockTypes).map((slug) =>
            z.looseObject({
                _type: z.literal(slug),
                _key: z.string(),
                ...fieldsShape(context.blockTypes[slug] as ContentTypeSchema, context),
            }),
        );

        // No known type: the delivery has dropped every block, so the list arrives empty.
        if (blocks.length === 0) {
            return z.never();
        }

        return blocks.length === 1
            ? (blocks[0] as z.ZodType)
            : z.discriminatedUnion('_type', blocks as unknown as [z.ZodObject, z.ZodObject, ...z.ZodObject[]]);
    }

    if (isObjectList(field) && field.items) {
        const shape = { _key: z.string(), ...fieldsShape(field.items as ContentTypeSchema, context) };

        // A tree: the children are items of the same kind, at any depth.
        if (isTreeList(field)) {
            const item: z.ZodType = z.lazy(() => z.looseObject({ ...shape, _children: z.array(item).optional() }));

            return item;
        }

        return z.looseObject(shape);
    }

    return field.items ? zodForField(field.items, context) : z.unknown();
}

function itemType(field: FieldSchema, context: Context): string {
    if (isBlockList(field)) {
        const names = allowedBlockTypes(field, context.blockTypes).map(blockTypeName);

        return names.length === 0 ? 'never' : names.join(' | ');
    }

    if (isObjectList(field) && field.items) {
        const named = context.treeNames?.get(field);

        return named ?? objectItemType(field, context);
    }

    return field.items ? tsForField(field.items, context) : 'unknown';
}

/** `{ _key: string; …fields }` for the items of an object list, `extra` appended. */
function objectItemType(field: FieldSchema, context: Context, extra?: string): string {
    const items = field.items as ContentTypeSchema;
    const required = new Set(items.required ?? []);
    const members = [
        '_key: string',
        ...Object.entries(items.properties ?? {}).map(
            ([name, inner]) => `${propertyKey(name)}${required.has(name) ? '' : '?'}: ${tsForField(inner, context)}`,
        ),
    ];

    if (extra !== undefined) {
        members.push(extra.trim().replace(/;$/, ''));
    }

    return `{ ${members.join('; ')} }`;
}

function arraySchema(field: FieldSchema, context: Context): z.ZodType {
    let schema = z.array(itemSchema(field, context));

    if (typeof field.minItems === 'number') {
        schema = schema.min(field.minItems);
    }

    if (typeof field.maxItems === 'number') {
        schema = schema.max(field.maxItems);
    }

    if (field.uniqueItems) {
        // Compared the way the server's CollectionConstraint does it: by value, not by identity.
        return schema.refine((items) => new Set(items.map((item) => JSON.stringify(item))).size === items.length, {
            error: 'Items have to be unique.',
        });
    }

    return schema;
}

function arrayType(field: FieldSchema, context: Context): string {
    const inner = itemType(field, context);

    // A union needs the parentheses, or "a" | "b"[] would read as "a" | ("b"[]).
    return inner.includes('|') ? `(${inner})[]` : `${inner}[]`;
}

function withStringChecks(base: z.ZodType, field: FieldSchema): z.ZodType {
    // Every string format in zod extends ZodString, so the three checks apply to all of them.
    let schema = base as z.ZodString;

    if (typeof field.minLength === 'number') {
        schema = schema.min(field.minLength);
    }

    if (typeof field.maxLength === 'number') {
        schema = schema.max(field.maxLength);
    }

    if (typeof field.pattern === 'string') {
        schema = schema.regex(new RegExp(field.pattern));
    }

    return schema;
}

function withNumberChecks(base: z.ZodNumber, field: FieldSchema): z.ZodType {
    let schema = base;

    if (typeof field.minimum === 'number') {
        schema = schema.min(field.minimum);
    }

    if (typeof field.maximum === 'number') {
        schema = schema.max(field.maximum);
    }

    return schema;
}

/**
 * `enum` is only an allow-list for strings in this subset, and the server does not check that its
 * members are strings. Anything else falls back to a plain string rather than producing a Zod
 * schema nothing can satisfy.
 */
function enumValues(field: FieldSchema): [string, ...string[]] | null {
    if (!Array.isArray(field.enum)) {
        return null;
    }

    const values = field.enum.filter((value): value is string => typeof value === 'string');

    return values.length > 0 ? (values as [string, ...string[]]) : null;
}
