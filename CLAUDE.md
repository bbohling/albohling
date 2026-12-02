# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Custom Node.js static site generator for **albohling.com**, a portfolio site for Al Bohling (landscape architect/artist). It processes JPG images with EXIF/IPTC metadata, converts them to WebP/AVIF, and generates HTML pages using Handlebars templates.

## Commands

```bash
npm run build    # runs node ./index.js — processes images and generates /dist/
npm run dev      # build, then serve dist/ on http://localhost:4000 (next free port if busy; PORT pins one) and rebuild on change
```

There are no lint or test commands. `npm run dev` is `node --watch-path=... index.js --serve`: Node restarts the
script (incremental build, then the built-in `http` server) whenever `templates/`, `assets/` or `content/` change
(not `index.js`: a file-level watch fires spuriously on macOS, so restart `npm run dev` by hand after editing it). The server mimics Cloudflare Pages: `/foo.html` -> 308 `/foo`, `/cat` -> 308 `/cat/`, `/cat/foo` serves
`cat/foo.html`, otherwise 404. `PORT` overrides the port. `CONTENT_DIR`, `BUILD_DIR` and `CACHE_FILE` env vars
redirect the build to scratch locations (handy for trying odd content without touching `content/`). `index.js` exports
a few pure helpers (`assignSlugs`, `toW3CDate`, `xmlEscape`, `safeJson`, `summarize`) and only runs when executed directly.

## Architecture

**Single-file build script** (`index.js`) that:
1. Scans `/content/` for subdirectories (each is a content category: `sketches`, `assignment`, `wisdom`)
2. Per JPG, `processImage` reads IPTC/XMP metadata (`Date Created`, `Object Name`, `Caption/Abstract`) and generates
   every entry of `VARIANTS`: main 2000px, thumbs 800px, thumbs-400 400px (WebP + AVIF each) and og 1200px (JPEG),
   auto-rotated, never upscaled. A variant is skipped when its output is newer than the source.
3. `.cache/build.json` (gitignored; keyed by path, validated by mtime+size; the key also encodes the encode settings)
   stores metadata, the actual output dimensions per variant and a dominant-colour placeholder (from `sharp.stats()` on
   the 400px thumb). On a warm build no source JPG is opened. Missing/corrupt cache => recompute (dimensions are read
   from the output headers); a changed source => its variants are re-encoded. Outputs are written to `*.tmp` and renamed.
4. Slugs come from `assignSlugs` (filename order, so stable): duplicates get `-2`, `-3` and a warning; `index`,
   `images` and `feed` are reserved. Untitled images are titled `Untitled (<basename>)`.
5. Renders HTML from Handlebars templates with prev/next navigation, then writes `sitemap.xml` and RSS feeds
   (`feed: true` categories) and prunes stale output per category (pages, every file in every variant dir, and variant
   dirs that no longer exist in `VARIANTS`)
6. Copies `/assets/` to `/dist/` and generates the homepage
7. Uses a small in-file `pMap` for concurrency (3 categories, 4 images at a time, 10 pages)

**Content pipeline:** Each content category needs a matching `/templates/<category>/` directory with `index.html` (gallery) and optional `page.html` (detail) templates; categories without an `index.html` template are left out of the nav. Shared layout lives in `templates/start.html` and `templates/end.html`, registered as Handlebars partials (`{{> header}}` / `{{> footer}}`), plus `gallery.html` (`{{> gallery}}`, the `<picture>`/srcset thumb grid) and `viewer.html` (`{{> viewer}}`, prev/next + detail image + `/viewer.js`). Pages pass `title`, `description`, `path` (drives canonical/og:url) and `nav` into the header, plus optional `ogImage`, `ogType`, `jsonLd`, `prefetch`; prev/next/image URLs are precomputed by `decorate()` from the category, so a template copied to a new category just works.

**URL form:** matches Cloudflare Pages: categories `/<category>/`, pages `/<category>/<slug>` (no `.html`), used for canonical, og:url, sitemap, feed and internal links. All asset/page links are root-relative.

**Nav & SEO:** The nav menu is generated from the discovered categories via `buildNav`. `CATEGORY_META` in `index.js` overrides per-category label/order/description, can `hidden: true` a category (e.g. `wisdom`; also kept out of the sitemap and feeds, and its pages get `noindex`) until it's ready, and `feed: true` publishes `/<category>/feed.xml` (RSS 2.0, advertised in every page head). New category folders appear automatically with a Title-cased label. Every page has OG/Twitter tags and a canonical link; detail pages add JSON-LD `VisualArtwork` (via `safeJson`). `GALLERY_SIZES` must be kept in sync with the `.image-gallery` layout in style.css (4 columns).

**Client JS:** only `assets/viewer.js` (arrow keys + swipe on detail pages). Cross-document view transitions are CSS only (`@view-transition` in style.css, gated on `prefers-reduced-motion`; each image gets `view-transition-name: vt-<slug>`).

**Key directories:**
- `/content/<category>/` — Source JPG images (metadata embedded in EXIF/IPTC)
- `/templates/` — Handlebars templates (shared `start.html`/`end.html`/`gallery.html`/`viewer.html` + per-category `index.html`/`page.html`)
- `/assets/` — Static files (CSS, `viewer.js`, fonts, images) copied verbatim to dist
- `/dist/` — Build output (gitignored)
- `/.cache/` — Build cache (gitignored)

## Code Style

Prettier config: single quotes, trailing commas (es5), 120 char line width.
