# albohling.com

Portfolio site for Al Bohling, landscape architect and artist. Built with a custom Node.js static site generator that processes JPG images with embedded EXIF/IPTC metadata, converts them to WebP, and renders HTML pages from Handlebars templates.

## Quick Start

```bash
npm install
npm run build
```

Output is written to `/dist/`.

## How It Works

1. Scans `/content/` for subdirectory categories (`sketches`, `assignment`, `wisdom`)
2. Reads each `.jpg` file and extracts IPTC/XMP metadata — title, caption, date created
3. Converts images to WebP: 2000px main + 800px thumbnails via [Sharp](https://sharp.pixelplumbing.com/)
4. Renders HTML pages from Handlebars templates (gallery index + per-image detail with prev/next nav)
5. Copies `/assets/` (CSS, fonts, images) to `/dist/`
6. Generates the homepage

## Project Structure

```
content/
  <category>/       # Source JPG images with IPTC/XMP metadata embedded
templates/
  start.html        # Shared page header partial
  end.html          # Shared page footer partial
  index.html        # Homepage template
  <category>/
    index.html      # Gallery index template
    page.html       # Detail page template (optional — skips detail pages if absent)
assets/
  style.css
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
4. Run `npm run build`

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
| `sharp` | Image resizing and WebP conversion |
| `exifreader` | EXIF/IPTC/XMP metadata extraction |
| `handlebars` | HTML templating |
| `slugify` | Generate URL slugs from titles |
