# albohling.com

Portfolio site for Al Bohling, landscape architect and artist. Built with a custom Node.js static site generator that processes JPG images with embedded EXIF/IPTC metadata, converts them to WebP, and renders HTML pages from Handlebars templates.

## Quick Start

```bash
npm install
npm run build
```

Output is written to `/dist/`.

### Dev loop

```bash
npm run dev      # http://localhost:4000, or the next free port  (PORT=1234 npm run dev to pin one)
```

Builds, then serves `dist/` locally. `node --watch` re-runs the whole thing when `templates/`, `assets/` or
`content/` change (after editing `index.js` itself, restart `npm run dev` by hand; the server restarts, so refresh the browser; builds are incremental, so it's quick).
URLs behave like Cloudflare Pages: `/sketches` redirects to `/sketches/`, `/sketches/foo.html` redirects to
`/sketches/foo`, and `/sketches/foo` serves `foo.html`. Unknown URLs return 404 (production has no `404.html`).

## How It Works

1. Scans `/content/` for subdirectory categories (`sketches`, `assignment`, `wisdom`)
2. Reads each `.jpg` file and extracts IPTC/XMP metadata — title, caption, date created
3. Generates, via [Sharp](https://sharp.pixelplumbing.com/), WebP + AVIF at 2000px (main), 800px and 400px (thumbs),
   plus a 1200px JPEG for social cards. EXIF orientation is applied and nothing is upscaled. Unchanged images are
   skipped using `.cache/build.json` (safe to delete; see below)
4. Renders HTML pages from Handlebars templates (gallery index + per-image detail with prev/next nav, arrow keys and
   swipe via `assets/viewer.js`), with Open Graph/Twitter tags, canonical links and JSON-LD
5. Writes `sitemap.xml` and an RSS feed for categories with `feed: true` (currently `assignment`)
6. Copies `/assets/` (CSS, fonts, images) to `/dist/` and generates the homepage

URLs match what Cloudflare Pages serves: categories at `/<category>/` (trailing slash), pages at
`/<category>/<slug>` (no `.html`). Two images with the same title get `-2`, `-3` suffixes (with a warning);
untitled images use their filename for the slug and show as "Untitled (<filename>)".

`.cache/build.json` (gitignored) remembers each source's metadata, output dimensions and placeholder colour, keyed by
mtime and size, so a warm build never reopens the big JPGs. A missing or corrupt cache only costs a rescan of the
outputs. Delete `dist/` as well to force a full re-encode.

## Project Structure

```
content/
  <category>/       # Source JPG images with IPTC/XMP metadata embedded
templates/
  start.html        # Shared page header partial
  end.html          # Shared page footer partial
  index.html        # Homepage template
  gallery.html      # Thumbnail grid partial ({{> gallery}})
  viewer.html       # Detail image + prev/next partial ({{> viewer}})
  <category>/
    index.html      # Gallery index template
    page.html       # Detail page template (optional — skips detail pages if absent)
assets/
  style.css
  viewer.js         # arrow-key / swipe navigation on detail pages
  fonts/
  images/
dist/               # Build output (gitignored)
index.js            # Build script
```

## Adding Content

1. Embed metadata in your JPG files using any IPTC/XMP editor (e.g. Lightroom, ExifTool):
   - **Object Name** → page title / slug source
   - **Caption/Abstract** → image caption
   - **Date Created** → sort order (newest first)
2. Drop the JPG into `/content/<category>/`
3. Run `npm run build`

### Add a new category

1. Create `/content/<category>/` and add images
2. Create `/templates/<category>/index.html` (gallery template)
3. Optionally create `/templates/<category>/page.html` (detail page template)
4. Optionally add the category to `CATEGORY_META` in `index.js` (`label`, `order`, `description`, `hidden: true` to keep
   it out of the nav/sitemap/feeds, `feed: true` for an RSS feed at `/<category>/feed.xml`)
5. Run `npm run build`

## Deployment

The site is hosted on **Cloudflare Pages** (free tier). GitHub Actions builds it and uploads
the output — Cloudflare only stores the assets, it does not build.

```
git push main
   └─ GitHub Actions: npm ci → npm run build (dist/)
        └─ wrangler pages deploy dist  ──►  Cloudflare Pages  ──►  albohling.com
```

On every push to `main` (or a manual "Run workflow"), `.github/workflows/deploy.yml` builds
`/dist/` and deploys it with Wrangler. The build also emits `sitemap.xml`, and `assets/`
supplies `robots.txt` and `_headers` (cache/security headers).

### One-time setup

Provisioning is owned by the **cf-infra** repo (`~/code/cf-infra`): its Terraform creates the
`albohling` Pages project, custom domain, and DNS; its `scripts/provision-site.mjs` mints a
narrowly-scoped CI API token and pushes both repo secrets (`CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ACCOUNT_ID`). Nothing to set up by hand in this repo — see cf-infra's README
and `docs/runbooks.md` ("Add a static site").

### Manual deploy (fallback)

```bash
npx wrangler login
npm run build:deploy   # builds, then wrangler pages deploy dist
```

## Dependencies

| Package | Purpose |
|---|---|
| `sharp` | Image resizing, WebP/AVIF/JPEG encoding |
| `exifreader` | EXIF/IPTC/XMP metadata extraction |
| `handlebars` | HTML templating |
| `slugify` | Generate URL slugs from titles |
