# Changelog

## 0.17.1

The same code as 0.17.0, which was published by hand. From this version on every release is built by GitHub Actions from
the tag in this repository, and npm shows its provenance.

## 0.17.0

First public version, as `@sitepool/cms-loader` under the MIT license.

- Needs Node 24 or newer.
- The meta names are `sitepool:modified` (becomes `<lastmod>` in the sitemap) and `sitepool:type` (the content type
  in the site search). Templates that wrote the names of an earlier internal version have to be changed.
- `resolveTree()` looks for a menu item's reference in the field `target` unless `targetField` names another.
