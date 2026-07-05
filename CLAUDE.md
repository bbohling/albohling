# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Custom Node.js static site generator for **albohling.com**, a portfolio site for Al Bohling (landscape architect/artist). It processes JPG images with EXIF/IPTC metadata, converts them to WebP, and generates HTML pages using Handlebars templates.

## Build Command

```bash
npm run build    # runs node ./index.js — processes images and generates /dist/
```

There are no dev server, lint, or test commands.

## Architecture

**Single-file build script** (`index.js`) that:
1. Scans `/content/` for subdirectories (each is a content category: `sketches`, `assignment`, `wisdom`)
2. Reads JPG files and extracts IPTC metadata (`Date Created`, `Object Name`, `Caption/Abstract`)
3. Generates WebP images (2000px main, 800px thumbnails) via Sharp, skipping any whose source JPG is unchanged (mtime-based incremental build)
4. Renders HTML from Handlebars templates with prev/next navigation
5. Prunes stale output (HTML/images for renamed or deleted content) per category
6. Copies `/assets/` to `/dist/` and generates the homepage
7. Uses a small in-file `pMap` for concurrency (5 folders, 10 images concurrently)

**Content pipeline:** Each content category needs a matching `/templates/<category>/` directory with `index.html` (gallery) and optional `page.html` (detail) templates. Shared layout lives in `templates/start.html` and `templates/end.html`, registered as Handlebars partials (`{{> header}}` / `{{> footer}}`); pages pass `title`, `description`, and `nav` into the header.

**Nav & SEO:** The nav menu is generated from the discovered categories via `buildNav`. `CATEGORY_META` in `index.js` overrides per-category label/order and can `hidden: true` a category (e.g. `wisdom`) until it's ready. New category folders appear automatically with a Title-cased label.

**Key directories:**
- `/content/<category>/` — Source JPG images (metadata embedded in EXIF/IPTC)
- `/templates/` — Handlebars templates (shared `start.html`/`end.html` + per-category `index.html`/`page.html`)
- `/assets/` — Static files (CSS, fonts, images) copied verbatim to dist
- `/dist/` — Build output (gitignored)

## Code Style

Prettier config: single quotes, trailing commas (es5), 120 char line width.
