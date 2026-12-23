import { cmsPath } from './locales.ts';
import type { CmsEntryMeta } from './types.ts';

/**
 * Page trees and menus.
 *
 * Both helpers work on entries a template already has — the loader keeps no index of its own —
 * so they take a lookup instead of reaching for astro:content themselves: a library cannot
 * import that module, and a site may well want to hand in entries it filtered.
 */

/** Anything with the entry's `cms` — a collection entry, as getCollection() returns it. */
export interface CmsNavigationEntry {
    id: string;
    collection?: string;
    data: { cms: CmsEntryMeta } & Record<string, unknown>;
}

/** A reference as the loader delivers it, and as getEntry() takes it. */
export interface CmsReference {
    collection: string;
    id: string;
}

/** Finds an entry by reference — `(ref) => getEntry(ref)` does not work here, it is async. */
export type CmsEntryLookup = (reference: CmsReference) => CmsNavigationEntry | undefined;

/**
 * A lookup over entries a template has loaded, e.g. `cmsLookup(await getCollection('page'))`.
 * The collection of an entry is its `collection`, else its content type.
 */
export function cmsLookup(...lists: CmsNavigationEntry[][]): CmsEntryLookup {
    const byKey = new Map<string, CmsNavigationEntry>();

    for (const entry of lists.flat()) {
        const collection = entry.collection ?? entry.data.cms.type ?? '';
        byKey.set(`${collection}\u0000${entry.id}`, entry);
    }

    return (reference) => byKey.get(`${reference.collection}\u0000${reference.id}`);
}

export interface CmsBreadcrumb {
    title: string;
    path: string;
}

/**
 * The trail from the root down to the entry, the entry itself last: `Offers › Websites`.
 * An ancestor the lookup does not know ends the trail there. A flat content type gives the entry
 * alone.
 */
export function cmsBreadcrumbs(entry: CmsNavigationEntry, lookup: CmsEntryLookup): CmsBreadcrumb[] {
    const trail: CmsBreadcrumb[] = [];
    const seen = new Set<string>();
    let current: CmsNavigationEntry | undefined = entry;

    while (current !== undefined && !seen.has(current.data.cms.id)) {
        seen.add(current.data.cms.id);
        trail.unshift({ title: current.data.cms.title, path: cmsPath(current) ?? '/' });

        const parent: CmsReference | null = current.data.cms.parent;
        current = parent === null ? undefined : lookup(parent);
    }

    return trail;
}

/** One element of a tree list as the loader delivers it (`x-tree`): the fields, a key, children. */
export interface CmsTreeItem {
    _key: string;
    _children?: CmsTreeItem[];
    [field: string]: unknown;
}

/** A menu item ready to draw. */
export interface CmsMenuItem {
    key: string;
    label: string;
    /** Null for an item that is only a heading. */
    href: string | null;
    /** True for a link to another site — `url` rather than a reference. */
    external: boolean;
    /** True when `href` is the page being drawn, or `current` lies below it. */
    active: boolean;
    children: CmsMenuItem[];
    /** The item's own fields, for a site that has more than label and target. */
    item: CmsTreeItem;
}

export interface ResolveTreeOptions {
    /** Finds the entry a reference names; a reference it cannot resolve drops the item. */
    lookup?: CmsEntryLookup;
    /** The field holding the label. Default `label`; falls back to the target's title. */
    labelField?: string;
    /** The field holding the reference. Default `target`. */
    targetField?: string;
    /** The field holding an external URL. Default `url`. */
    urlField?: string;
    /** The path of the page being drawn, `Astro.url.pathname`, for `active`. */
    current?: string;
}

/**
 * Turns a tree list into menu items: a reference becomes its target's path, a URL stays a URL,
 * an item with neither is a heading. The CMS has already left out any item whose target is not on
 * the site, with everything below it; an item the lookup cannot find is left out the same way.
 */
export function resolveTree(items: CmsTreeItem[] | undefined, options: ResolveTreeOptions = {}): CmsMenuItem[] {
    const labelField = options.labelField ?? 'label';
    const targetField = options.targetField ?? 'target';
    const urlField = options.urlField ?? 'url';
    const current = options.current === undefined ? undefined : withSlash(options.current);

    const walk = (list: CmsTreeItem[] | undefined): CmsMenuItem[] => {
        const out: CmsMenuItem[] = [];

        for (const item of list ?? []) {
            const reference = item[targetField];
            let href: string | null = null;
            let external = false;
            let title: string | undefined;

            if (isReference(reference)) {
                const target = options.lookup?.(reference);
                if (options.lookup !== undefined && target === undefined) {
                    continue;
                }
                href = target === undefined ? null : cmsPath(target);
                title = target?.data.cms.title;
            } else if (typeof item[urlField] === 'string' && item[urlField] !== '') {
                href = item[urlField] as string;
                external = true;
            }

            const children = walk(item._children);
            const label = typeof item[labelField] === 'string' && item[labelField] !== '' ? (item[labelField] as string) : (title ?? '');
            const active =
                current !== undefined &&
                ((href !== null && !external && (current === href || (href !== '/' && current.startsWith(href)))) ||
                    children.some((child) => child.active));

            out.push({ key: item._key, label, href, external, active, children, item });
        }

        return out;
    };

    return walk(items);
}

function isReference(value: unknown): value is CmsReference {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as CmsReference).collection === 'string' &&
        typeof (value as CmsReference).id === 'string'
    );
}

function withSlash(path: string): string {
    return path.endsWith('/') ? path : `${path}/`;
}
