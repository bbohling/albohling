const ExifReader = require('exifreader');
const sharp = require('sharp');
const fsp = require('fs').promises;
const path = require('path');
const slugify = require('slugify');
const handlebars = require('handlebars');

// Paths can be overridden from the environment (used for testing against a scratch content dir).
const CONTENT_DIR = process.env.CONTENT_DIR || './content';
const BUILD_DIR = process.env.BUILD_DIR || './dist';
const CACHE_FILE = process.env.CACHE_FILE || './.cache/build.json';
const TEMPLATE_DIR = './templates';
const SOURCE_EXT = '.jpg';

const QUALITY = { webp: 70, avif: 50, jpg: 82 };
// Every generated image variant. `dir` is relative to <category>/images/. Anything not listed here is pruned.
const VARIANTS = [
  { key: 'main', dir: '', size: 2000, formats: ['webp', 'avif'] },
  { key: 'thumb', dir: 'thumbs', size: 800, formats: ['webp', 'avif'] },
  { key: 'thumbSmall', dir: 'thumbs-400', size: 400, formats: ['webp', 'avif'] },
  { key: 'og', dir: 'og', size: 1200, formats: ['jpg'] }, // social cards want JPEG
];
const ENCODERS = {
  webp: (p) => p.webp({ quality: QUALITY.webp }),
  // sharp 0.35 defaults to `iq` tuning, which smooths fine pencil and ink lines; `ssim` keeps them.
  avif: (p) => p.avif({ quality: QUALITY.avif, effort: 4, tune: 'ssim' }),
  jpg: (p) => p.jpeg({ quality: QUALITY.jpg, mozjpeg: true }),
};
// Bump when the build logic or encoder options change in a way that invalidates cached data. Settings changes and
// a different sharp version (new encoders produce different files) invalidate it too.
const CACHE_KEY = JSON.stringify(['v2', sharp.versions.sharp, QUALITY, VARIANTS]);

// Feed images are one per screen (see .slide in style.css): full width less the 16px gutters on phones, and at most
// 1000px wide elsewhere (they are also height-capped, so this is an upper bound).
const GALLERY_SIZES = '(max-width: 1032px) calc(100vw - 32px), 1000px';

const slugifyOptions = { lower: true, strict: true };
// Slugs that would collide with generated files/dirs in a category folder.
const RESERVED_SLUGS = ['index', 'images', 'feed'];

const SITE_TITLE = 'Al Bohling';
const SITE_DESCRIPTION = 'Sketches and artwork by Al Bohling, landscape architect and artist.';
const SITE_URL = 'https://albohling.com';
const SITE_AUTHOR = 'Al Bohling';

// URL form: Cloudflare Pages strips `.html` (308 /foo.html -> /foo) and serves folder indexes with a trailing slash
// (308 /sketches -> /sketches/). So pages are `/<category>/<slug>` and categories are `/<category>/`. Canonical,
// og:url, sitemap, feed and internal links all use exactly these forms.

// Per-category nav/SEO config. Categories not listed here still appear in the
// nav automatically (Title-cased label, sorted after configured ones). Set
// `hidden: true` to keep a category out of the nav, sitemap and feeds (and mark its pages noindex) until it's ready.
// Set `feed: true` to publish an RSS feed at /<category>/feed.xml.
const CATEGORY_META = {
  sketches: { label: 'Sketches', order: 1, description: 'Sketches Al Bohling has done over the course of his life.' },
  assignment: {
    label: 'Assignment',
    order: 2,
    description: 'A daily 30-minute sketch exchange between Al Bohling and his grandson.',
    feed: true,
  },
  wisdom: { label: 'Wisdom', order: 3, hidden: true },
};

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const categoryLabel = (c) => CATEGORY_META[c]?.label || titleCase(c);

// Build the nav menu from the discovered categories. `current` is the active
// category name, or null on the homepage.
function buildNav(categories, current) {
  const items = categories
    .filter((c) => !CATEGORY_META[c]?.hidden)
    .map((c) => ({ name: c, label: categoryLabel(c), order: CATEGORY_META[c]?.order ?? 99 }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map((x) => ({ href: `/${x.name}/`, label: x.label, current: x.name === current }));

  return [...items, { href: '/', label: 'About', current: current === null }];
}

// Concurrency-limited map (replaces Bluebird's Promise.map)
async function pMap(items, fn, { concurrency = 10 } = {}) {
  const results = [];
  let i = 0;
  async function next() {
    const idx = i++;
    if (idx >= items.length) return;
    results[idx] = await fn(items[idx], idx);
    await next();
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => next()));
  return results;
}

async function getCategories() {
  const entries = await fsp.readdir(CONTENT_DIR, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
}

async function getImageFiles(directory) {
  const files = await fsp.readdir(directory);
  return files.filter((f) => path.extname(f).toLowerCase() === SOURCE_EXT).sort();
}

// True if the output is missing, or (when `trustOutputs` is false) older than its source.
async function needsBuild(srcPath, outPath, trustOutputs = false) {
  try {
    const o = await fsp.stat(outPath);
    if (trustOutputs) return false;
    const s = await fsp.stat(srcPath);
    return s.mtimeMs > o.mtimeMs;
  } catch {
    return true; // output missing
  }
}

// SHA-256 of a file's contents, used to recognise an unchanged source whose mtime moved (e.g. a fresh git checkout).
async function fileHash(filePath) {
  return require('crypto')
    .createHash('sha256')
    .update(await fsp.readFile(filePath))
    .digest('hex');
}

// Delete files (not directories) in `dir` that aren't in `keep`. With `keepDirs`, also delete subdirectories that
// aren't listed. Returns the number of entries removed.
async function pruneStale(dir, keep, keepDirs) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return 0; // dir doesn't exist yet
  }
  const stale = entries.filter((e) => (e.isDirectory() ? keepDirs && !keepDirs.has(e.name) : !keep.has(e.name)));
  await Promise.all(stale.map((e) => fsp.rm(path.join(dir, e.name), { recursive: true, force: true })));
  return stale.length;
}

// ---------------------------------------------------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------------------------------------------------

// Normalize an IPTC/XMP date ("2026-01-15", "20260115", "2026:01:15", "2026-01-15T10:00:00-06:00") to W3C YYYY-MM-DD.
// Returns null when there's no valid calendar date.
function toW3CDate(s) {
  const m = String(s ?? '').match(/(\d{4})[-:/.]?(\d{2})[-:/.]?(\d{2})/);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

const XML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
// Escape for XML text/attributes (also drops characters that are illegal in XML 1.0).
const xmlEscape = (s) =>
  String(s ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>"']/g, (c) => XML_ENTITIES[c]);

// JSON that is safe inside an HTML <script> block (no `</script>`, `<!--`, or JS line terminators).
const safeJson = (obj) =>
  JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

// One-line, length-limited text for meta descriptions.
function summarize(text, max = 200) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length <= max) return s;
  // Back off one unit rather than cut a surrogate pair in half (a lone surrogate renders as U+FFFD).
  const cut = /[\uD800-\uDBFF]/.test(s[max - 2]) ? max - 2 : max - 1;
  return `${s.slice(0, cut).trimEnd()}…`;
}

// Page background behind one sketch: its dominant colour washed into the paper colour. The weight backs off until the
// tint is light enough for the body (#111) and secondary (#4a4a45, see style.css) text to stay above WCAG AA.
const PAPER = [0xfa, 0xfa, 0xf8];
function tintFor(hex, weight = 0.3, minLuminance = 0.55) {
  if (!/^#[0-9a-f]{6}$/i.test(hex || '')) return '#fafaf8';
  const rgb = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  for (let w = weight; w > 0; w -= 0.02) {
    const mix = PAPER.map((p, i) => Math.round(p * (1 - w) + rgb[i] * w));
    const L = 0.2126 * lin(mix[0]) + 0.7152 * lin(mix[1]) + 0.0722 * lin(mix[2]);
    if (L >= minLuminance) return `#${mix.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  }
  return '#fafaf8';
}

const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');

// ---------------------------------------------------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------------------------------------------------

async function readMeta(srcPath) {
  let tags = {};
  try {
    tags = await ExifReader.load(srcPath, { expanded: true });
  } catch (err) {
    console.warn(`⚠ could not read metadata from ${srcPath}: ${err.message}`);
  }
  const text = (v) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim() : null);
  return {
    createdAt: toW3CDate(tags.iptc?.['Date Created']?.description) || toW3CDate(tags.xmp?.DateCreated?.description),
    title: text(tags.iptc?.['Object Name']?.description) || text(tags.xmp?.title?.description),
    caption: text(tags.iptc?.['Caption/Abstract']?.description) || text(tags.xmp?.description?.description),
  };
}

// Assign each item a unique `slug`. Runs in filename order (not date or concurrency order) so slugs are stable across
// builds. Duplicates get -2, -3, ... and a warning. Items need `sourceFilename`, `base` and `rawTitle`.
function assignSlugs(items) {
  const ordered = [...items].sort((a, b) => (a.sourceFilename < b.sourceFilename ? -1 : 1));
  const roots = new Map(
    ordered.map((item) => [
      item,
      slugify(item.rawTitle || item.base, slugifyOptions) || slugify(item.base, slugifyOptions) || 'image',
    ])
  );
  // The first item (by filename) with a given root keeps it; reserved names never qualify.
  const used = new Set(RESERVED_SLUGS);
  const duplicates = [];
  for (const item of ordered) {
    const root = roots.get(item);
    if (used.has(root)) duplicates.push(item);
    else {
      used.add(root);
      item.slug = root;
    }
  }
  // Duplicates get -2, -3, ..., skipping anything another item already owns or naturally claims.
  const claimed = new Set([...used, ...roots.values()]);
  for (const item of duplicates) {
    const root = roots.get(item);
    let slug = root;
    for (let n = 2; claimed.has(slug); n++) slug = `${root}-${n}`;
    console.warn(`⚠ duplicate slug "${root}": ${item.sourceFilename} will be published as "${slug}"`);
    claimed.add(slug);
    item.slug = slug;
  }
  return items;
}

// ---------------------------------------------------------------------------------------------------------------------
// Build cache: .cache/build.json (gitignored). Per source file, keyed by path and validated by size + content hash
// (mtime + size is a shortcut that skips hashing when the file is untouched since the last local build). It holds
// the IPTC metadata, the output dimensions of each variant, and the placeholder colour, so a warm build never re-reads
// the large JPGs. A missing/corrupt cache just means we recompute (dimensions come from the output files' headers); a
// cache written with different encode settings (CACHE_KEY) re-encodes everything.
// CI restores .cache/ and dist/*/images/ between runs (see .github/workflows/deploy.yml). A fresh checkout gives every
// source a new mtime, so there the content hash is what proves a source unchanged; its outputs are then trusted as
// long as they exist, whatever their mtimes.
// ---------------------------------------------------------------------------------------------------------------------

async function loadCache() {
  try {
    const data = JSON.parse(await fsp.readFile(CACHE_FILE, 'utf8'));
    if (data && typeof data === 'object' && data.files && typeof data.files === 'object') {
      if (data.key === CACHE_KEY) return { files: data.files, forceAll: false };
      return { files: {}, forceAll: true }; // encode settings changed: rebuild every output
    }
  } catch {
    // missing or corrupt: start over
  }
  return { files: {}, forceAll: false };
}

async function saveCache(cache, seen) {
  const files = Object.fromEntries(Object.entries(cache.files).filter(([k]) => seen.has(k)));
  try {
    await fsp.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ key: CACHE_KEY, files }));
    await fsp.rename(tmp, CACHE_FILE);
  } catch (err) {
    console.warn(`⚠ could not write build cache: ${err.message}`);
  }
}

const HEX = /^#[0-9a-f]{6}$/;
const validDims = (d) => d && Number.isInteger(d.width) && Number.isInteger(d.height) && d.width > 0 && d.height > 0;
// A cache entry we can trust without re-reading the source (anything else is treated as stale).
const strOrNull = (v) => v == null || typeof v === 'string';
const validEntry = (e) =>
  !!e.dims && typeof e.dims === 'object' && strOrNull(e.title) && strOrNull(e.caption) && strOrNull(e.createdAt);

// Generate every variant of one source image that is missing or out of date. Returns its metadata (title, caption,
// date, placeholder colour, and the actual pixel dimensions of each variant) plus whether anything was encoded.
async function processImage(file, sourceDir, imagesDir, cache) {
  const srcPath = path.join(sourceDir, file);
  const base = path.parse(file).name;
  const key = srcPath.split(path.sep).join('/');
  const st = await fsp.stat(srcPath);

  const cached = cache.files[key];
  // Untouched since the last local build: same mtime and size, and the hash was recorded then.
  const untouched = !!cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && !!cached.hash;
  const hash = untouched ? cached.hash : await fileHash(srcPath);
  // Entries written before hashes were recorded fall back to mtime + size (and gain a hash below).
  const sameSource =
    !!cached && cached.size === st.size && (cached.hash ? cached.hash === hash : cached.mtimeMs === st.mtimeMs);
  const fresh = sameSource && validEntry(cached);
  // Source changed since the cache entry was written (or settings changed): re-encode everything, even if the
  // outputs look newer than the source.
  const changed = cache.forceAll || (!!cached && !sameSource);
  const entry = fresh
    ? { ...cached, mtimeMs: st.mtimeMs, hash }
    : { mtimeMs: st.mtimeMs, size: st.size, hash, ...(await readMeta(srcPath)) };
  const dims = fresh ? { ...cached.dims } : {};

  const outPath = (v, fmt) => path.join(imagesDir, v.dir, `${base}.${fmt}`);
  const jobs = [];
  for (const v of VARIANTS) {
    for (const fmt of v.formats) {
      // A source proven unchanged by its hash keeps any output that exists; without a cache entry, fall back to mtimes.
      if (changed || (await needsBuild(srcPath, outPath(v, fmt), sameSource))) jobs.push({ v, fmt });
    }
  }

  const encoded = new Set();
  if (jobs.length) {
    console.log(`🖼 create images for: ${file}`);
    await Promise.all(
      jobs.map(async ({ v, fmt }) => {
        const out = outPath(v, fmt);
        const tmp = `${out}.tmp`; // write then rename so an interrupted build never leaves a half-written "fresh" file
        const resize = { width: v.size, height: v.size, fit: sharp.fit.inside, withoutEnlargement: true };
        const info = await ENCODERS[fmt](sharp(srcPath).rotate().resize(resize)).toFile(tmp);
        await fsp.rename(tmp, out);
        dims[v.key] = { width: info.width, height: info.height };
        encoded.add(v.key);
      })
    );
  }

  // Any variant we have no (valid) dimensions for: read them from the generated file's header (cheap).
  for (const v of VARIANTS) {
    if (!validDims(dims[v.key])) {
      const { width, height } = await sharp(outPath(v, v.formats[0])).metadata();
      dims[v.key] = { width, height };
    }
  }

  // Placeholder colour comes from the small thumb, not the multi-megabyte source.
  if (encoded.has('thumbSmall') || !HEX.test(entry.color)) {
    const small = VARIANTS.find((v) => v.key === 'thumbSmall');
    const { dominant } = await sharp(outPath(small, 'webp')).stats();
    entry.color = `#${[dominant.r, dominant.g, dominant.b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
  }

  entry.dims = dims;
  cache.files[key] = entry;

  return {
    rebuilt: jobs.length > 0,
    key,
    meta: {
      sourceFilename: file,
      base,
      createdAt: toW3CDate(entry.createdAt),
      rawTitle: entry.title || null,
      // Untitled images still need a heading, alt text and <title>.
      title: entry.title || `Untitled (${base})`,
      caption: entry.caption || null,
      color: entry.color,
      dims,
    },
  };
}

// Add URLs (and responsive-image strings) to an image's metadata once its slug is known.
function decorate(meta, category) {
  const img = (v, fmt) => `/${category}/images/${v.dir ? `${v.dir}/` : ''}${encodePath(meta.base)}.${fmt}`;
  const variant = (key) => VARIANTS.find((v) => v.key === key);
  const srcset = (fmt, keys = ['thumbSmall', 'thumb']) => {
    const seen = new Set();
    return keys
      .map((k) => ({ url: img(variant(k), fmt), w: meta.dims[k].width }))
      .filter((x) => !seen.has(x.w) && seen.add(x.w))
      .map((x) => `${x.url} ${x.w}w`)
      .join(', ');
  };

  meta.url = `/${category}/${meta.slug}`;
  meta.feedUrl = `/${category}/#${meta.slug}`;
  meta.tint = tintFor(meta.color);
  meta.main = {
    webp: img(variant('main'), 'webp'),
    avif: img(variant('main'), 'avif'),
    // The detail page lets phones pick the 800px thumb; the 2000px main is for large and high-density screens.
    webpSet: srcset('webp', ['thumb', 'main']),
    avifSet: srcset('avif', ['thumb', 'main']),
    width: meta.dims.main.width,
    height: meta.dims.main.height,
  };
  meta.thumb = {
    webp: img(variant('thumb'), 'webp'),
    webpSet: srcset('webp'),
    avifSet: srcset('avif'),
    width: meta.dims.thumb.width,
    height: meta.dims.thumb.height,
  };
  meta.og = {
    url: `${SITE_URL}${img(variant('og'), 'jpg')}`,
    path: path.join(BUILD_DIR, category, 'images', variant('og').dir, `${meta.base}.jpg`),
    width: meta.dims.og.width,
    height: meta.dims.og.height,
  };
  return meta;
}

// ---------------------------------------------------------------------------------------------------------------------
// Templates & rendering
// ---------------------------------------------------------------------------------------------------------------------

async function loadTemplates(categories) {
  const read = (name) => fsp.readFile(path.join(TEMPLATE_DIR, name), 'utf8');
  const [startSrc, endSrc, gallerySrc, viewerSrc, homeSrc] = await Promise.all(
    ['start.html', 'end.html', 'gallery.html', 'viewer.html', 'index.html'].map(read)
  );

  // Shared layout is provided as partials so pages can pass real data (title,
  // description, nav) into the header.
  handlebars.registerPartial('header', startSrc);
  handlebars.registerPartial('footer', endSrc);
  handlebars.registerPartial('gallery', gallerySrc);
  handlebars.registerPartial('viewer', viewerSrc);

  const homeTemplate = handlebars.compile(homeSrc);
  const categoryTemplates = {};

  await Promise.all(
    categories.map(async (cat) => {
      const [indexSrc, pageSrc] = await Promise.all([
        read(path.join(cat, 'index.html')).catch(() => null),
        read(path.join(cat, 'page.html')).catch(() => null),
      ]);
      categoryTemplates[cat] = {
        index: indexSrc ? handlebars.compile(indexSrc) : null,
        page: pageSrc ? handlebars.compile(pageSrc) : null,
      };
    })
  );

  return { homeTemplate, categoryTemplates };
}

// `ctx.path` is the page's public URL path; it drives canonical + og:url.
function renderPage(template, ctx, outPath) {
  const page = {
    ogType: 'website',
    ...ctx,
    ogImage: ctx.ogImage || ctx.defaultOgImage, // e.g. an empty category falls back to the portrait
    canonical: `${SITE_URL}${ctx.path}`,
    ogTitle: ctx.title ? `${ctx.title} · ${SITE_TITLE}` : SITE_TITLE,
  };
  return fsp.writeFile(outPath, template(page));
}

function generateSitemap(entries) {
  const urls = entries
    .map(({ loc, lastmod }) => {
      const d = toW3CDate(lastmod);
      return `  <url>\n    <loc>${xmlEscape(SITE_URL + loc)}</loc>${d ? `\n    <lastmod>${d}</lastmod>` : ''}\n  </url>`;
    })
    .join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return fsp.writeFile(path.join(BUILD_DIR, 'sitemap.xml'), xml);
}

// RSS 2.0 feed for a category (items are already newest first).
async function generateFeed(category, sketches) {
  const label = categoryLabel(category);
  const link = `${SITE_URL}/${category}/`;
  const selfUrl = `${SITE_URL}/${category}/feed.xml`;
  const rfc822 = (d) => new Date(`${d}T00:00:00Z`).toUTCString();
  const newest = sketches.find((s) => s.createdAt)?.createdAt;

  const items = await Promise.all(
    sketches.map(async (s) => {
      const size = await fsp.stat(s.og.path).then(
        (st) => st.size,
        () => 0
      );
      const html =
        `<p><img src="${xmlEscape(s.og.url)}" width="${s.og.width}" height="${s.og.height}" alt="${xmlEscape(s.title)}" /></p>` +
        (s.caption ? `<p>${xmlEscape(s.caption)}</p>` : '');
      return [
        '    <item>',
        `      <title>${xmlEscape(s.title)}</title>`,
        `      <link>${xmlEscape(SITE_URL + s.url)}</link>`,
        `      <guid isPermaLink="true">${xmlEscape(SITE_URL + s.url)}</guid>`,
        s.createdAt ? `      <pubDate>${rfc822(s.createdAt)}</pubDate>` : null,
        `      <description>${xmlEscape(html)}</description>`,
        `      <enclosure url="${xmlEscape(s.og.url)}" length="${size}" type="image/jpeg" />`,
        '    </item>',
      ]
        .filter(Boolean)
        .join('\n');
    })
  );

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    '  <channel>',
    `    <title>${xmlEscape(`${label} by ${SITE_TITLE}`)}</title>`,
    `    <link>${xmlEscape(link)}</link>`,
    `    <description>${xmlEscape(CATEGORY_META[category]?.description || `${label} by ${SITE_TITLE}.`)}</description>`,
    '    <language>en-us</language>',
    newest ? `    <lastBuildDate>${rfc822(newest)}</lastBuildDate>` : null,
    `    <atom:link href="${xmlEscape(selfUrl)}" rel="self" type="application/rss+xml" />`,
    ...items,
    '  </channel>',
    '</rss>',
    '',
  ]
    .filter((l) => l !== null)
    .join('\n');
  await fsp.writeFile(path.join(BUILD_DIR, category, 'feed.xml'), xml);
}

async function copyAssets() {
  await fsp.cp('./assets', BUILD_DIR, { recursive: true, preserveTimestamps: true });
}

// ---------------------------------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------------------------------

async function buildCategory(category, { cache, categoryTemplates, nav, site, seen }) {
  const config = CATEGORY_META[category] || {};
  const hidden = !!config.hidden;
  const label = categoryLabel(category);
  const sourceDir = path.join(CONTENT_DIR, category);
  const outputDir = path.join(BUILD_DIR, category);
  const imagesDir = path.join(outputDir, 'images');
  const catTemplates = categoryTemplates[category];

  // Create output dirs once per category (one per image variant)
  await Promise.all(VARIANTS.map((v) => fsp.mkdir(path.join(imagesDir, v.dir), { recursive: true })));

  // Generate images + metadata (unchanged images are skipped entirely)
  const files = await getImageFiles(sourceDir);
  const processed = await pMap(files, (file) => processImage(file, sourceDir, imagesDir, cache), { concurrency: 4 });
  processed.forEach((p) => seen.add(p.key));
  const rebuilt = processed.filter((p) => p.rebuilt).length;

  const sketches = processed.map((p) => p.meta);
  assignSlugs(sketches);
  sketches.forEach((m) => decorate(m, category));

  // Newest first by date (dateless last); ties keep filename order.
  sketches.sort(
    (a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || (a.sourceFilename < b.sourceFilename ? -1 : 1)
  );

  // Position in the feed ("02 / 62"), in display order.
  const width = Math.max(2, String(sketches.length).length);
  sketches.forEach((s, i) => {
    s.n = String(i + 1).padStart(width, '0');
    // Titles that are just a number (the Assignment days) read as "No. 05"; a position counter next to them would
    // be a second, conflicting number, so templates drop it.
    s.numbered = /^\d+$/.test(s.title);
  });

  const nonEmptyOg = sketches[0]?.og;
  const common = { ...site, category, nav, noindex: hidden, total: String(sketches.length).padStart(width, '0') };

  // Detail pages (skipped for categories without a page template)
  const keepFiles = new Set(['index.html']);
  if (catTemplates?.page) {
    for (const meta of sketches) keepFiles.add(`${meta.slug}.html`);
    await pMap(
      sketches,
      (meta, index) => {
        const previous = index > 0 ? sketches[index - 1] : null;
        const next = index < sketches.length - 1 ? sketches[index + 1] : null;
        const canonical = `${SITE_URL}${meta.url}`;
        return renderPage(
          catTemplates.page,
          {
            ...common,
            path: meta.url,
            meta,
            previousSketchMeta: previous,
            nextSketchMeta: next,
            title: meta.title,
            description: summarize(meta.caption) || meta.title,
            ogType: 'article',
            ogImage: meta.og,
            prefetch: [next?.url, previous?.url].filter(Boolean),
            jsonLd: safeJson({
              '@context': 'https://schema.org',
              '@type': 'VisualArtwork',
              name: meta.title,
              description: meta.caption || undefined,
              creator: { '@type': 'Person', name: SITE_AUTHOR },
              dateCreated: meta.createdAt || undefined,
              image: SITE_URL + meta.main.webp,
              url: canonical,
            }),
          },
          path.join(outputDir, `${meta.slug}.html`)
        );
      },
      { concurrency: 10 }
    );
  }

  // Gallery index, once per category
  if (catTemplates?.index) {
    await renderPage(
      catTemplates.index,
      {
        ...common,
        path: `/${category}/`,
        sketches,
        title: label,
        description: config.description || `${label} by ${SITE_TITLE}.`,
        ogImage: nonEmptyOg,
      },
      path.join(outputDir, 'index.html')
    );
  }

  if (config.feed && !hidden) {
    await generateFeed(category, sketches);
    keepFiles.add('feed.xml');
  }

  // Sitemap entries for public (non-hidden) categories.
  const sitemap = [];
  if (!hidden) {
    if (catTemplates?.index) sitemap.push({ loc: `/${category}/`, lastmod: sketches[0]?.createdAt });
    if (catTemplates?.page) for (const meta of sketches) sitemap.push({ loc: meta.url, lastmod: meta.createdAt });
  }

  // Prune outputs for content that was renamed or deleted: pages, and every file of every image variant.
  const variantDirs = new Set(VARIANTS.map((v) => v.dir).filter(Boolean));
  const pruned = await Promise.all([
    pruneStale(outputDir, new Set([...keepFiles, 'images'])),
    pruneStale(
      imagesDir,
      new Set(
        sketches.flatMap((s) => VARIANTS.filter((v) => !v.dir).flatMap((v) => v.formats.map((f) => `${s.base}.${f}`)))
      ),
      variantDirs
    ),
    ...VARIANTS.filter((v) => v.dir).map((v) =>
      pruneStale(path.join(imagesDir, v.dir), new Set(sketches.flatMap((s) => v.formats.map((f) => `${s.base}.${f}`))))
    ),
  ]);
  const prunedCount = pruned.reduce((a, b) => a + b, 0);

  console.log(
    `📁 ${category}: ${sketches.length} items, ${rebuilt} image(s) built, ${sketches.length - rebuilt} cached` +
      (prunedCount ? `, ${prunedCount} stale file(s) pruned` : '')
  );

  return { category, sketches, sitemap, rebuilt };
}

async function build() {
  const timeStart = Date.now();

  const cache = await loadCache();
  const categories = await getCategories();
  const { homeTemplate, categoryTemplates } = await loadTemplates(categories);

  await fsp.mkdir(BUILD_DIR, { recursive: true });

  // Only categories with a gallery template get a page, so only those belong in the nav.
  const nav = (current) =>
    buildNav(
      categories.filter((c) => categoryTemplates[c]?.index),
      current
    );
  // The portrait is the homepage's social image and the fallback for any page without one.
  const portrait = path.join('assets', 'images', 'al-bohling.jpg');
  const portraitSize = await sharp(portrait)
    .metadata()
    .catch(() => null);
  // CSS/JS URLs carry a content fingerprint. HTML is served with max-age=0, but the zone caches other files in the
  // browser for hours, so an unversioned /style.css could pair a new page with a stale stylesheet after a deploy.
  const versioned = async (file) => `/${file}?v=${(await fileHash(path.join('assets', file))).slice(0, 10)}`;
  const site = {
    assetCss: await versioned('style.css'),
    assetJs: await versioned('viewer.js'),
    gallerySizes: GALLERY_SIZES,
    defaultOgImage: portraitSize && {
      url: `${SITE_URL}/images/al-bohling.jpg`,
      width: portraitSize.width,
      height: portraitSize.height,
    },
    feeds: categories
      .filter((c) => CATEGORY_META[c]?.feed && !CATEGORY_META[c]?.hidden)
      .map((c) => ({ title: `${categoryLabel(c)} by ${SITE_TITLE}`, href: `${SITE_URL}/${c}/feed.xml` })),
  };

  const seen = new Set();
  const results = await pMap(
    categories,
    (category) => buildCategory(category, { cache, categoryTemplates, nav: nav(category), site, seen }),
    { concurrency: 3 }
  );

  const sitemapEntries = [{ loc: '/' }, ...results.flatMap((r) => r.sitemap)];

  await Promise.all([
    renderPage(
      homeTemplate,
      {
        ...site,
        path: '/',
        nav: nav(null),
        title: null,
        description: SITE_DESCRIPTION,
      },
      path.join(BUILD_DIR, 'index.html')
    ),
    generateSitemap(sitemapEntries),
    copyAssets(),
    saveCache(cache, seen),
  ]);

  const rebuilt = results.reduce((n, r) => n + r.rebuilt, 0);
  console.log('🥳 done.');
  console.log(`time: ${(Date.now() - timeStart) / 1000} seconds (${rebuilt} image(s) encoded)`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Dev server (`npm run dev`): serves dist/ with Cloudflare Pages' URL rules. `node --watch` re-runs this whole script
// (build + serve) when the sources change; builds are incremental so that is quick.
// ---------------------------------------------------------------------------------------------------------------------

function serve(port) {
  const http = require('http');
  const fs = require('fs');
  const root = path.resolve(BUILD_DIR);
  const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.svg': 'image/svg+xml',
    '.ttf': 'font/ttf',
    '.ico': 'image/x-icon',
  };
  const isFile = (f) =>
    fsp.stat(f).then(
      (s) => s.isFile(),
      () => false
    );
  const isDir = (f) =>
    fsp.stat(f).then(
      (s) => s.isDirectory(),
      () => false
    );

  const server = http.createServer(async (req, res) => {
    const redirect = (to) => {
      res.writeHead(308, { Location: to });
      res.end();
    };
    const send = async (file, status = 200) => {
      res.writeHead(status, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file)
        .on('error', () => res.destroy())
        .pipe(res);
    };
    try {
      // Decode once, then work only on the decoded path. Prefixing the origin (rather than passing it as a base) keeps
      // `//host/x` a path on this host instead of a protocol-relative URL.
      let url, p;
      try {
        url = new URL(req.url.startsWith('/') ? `http://localhost${req.url}` : req.url);
        p = decodeURIComponent(url.pathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Bad request');
        return;
      }
      const resolve = (rel) => {
        const f = path.join(root, rel);
        return f === root || f.startsWith(root + path.sep) ? f : null;
      };
      // Every redirect goes to a normalised path (one leading `/`, no empty or dot segments), re-encoded per segment,
      // so the Location can never be protocol-relative or carry raw non-ASCII/CRLF. Decoding it gives back `to`, so
      // the follow-up request lands on the canonical branch below instead of redirecting again.
      const redirectTo = (to) => redirect(encodePath(to) + url.search);

      // Canonical path: collapse `//`, resolve `.`/`..` (incl. ones that only appear after decoding `%2F`), then
      // Pages' rules /foo.html -> /foo and /foo/index(.html) -> /foo/.
      let c = path.posix.normalize(p);
      if (c.endsWith('.html')) c = c.slice(0, -'.html'.length);
      if (c.endsWith('/index')) c = c.slice(0, -'index'.length);
      if (c !== p) return redirectTo(c);

      if (c.endsWith('/')) {
        const f = resolve(`${c}index.html`);
        if (f && (await isFile(f))) return send(f);
        // /foo/ with only foo.html -> /foo
        const page = c.length > 1 && resolve(`${c.slice(0, -1)}.html`);
        if (page && (await isFile(page))) return redirectTo(c.slice(0, -1));
      } else {
        const exact = resolve(c);
        if (exact && (await isFile(exact))) return send(exact);
        const page = resolve(`${c}.html`);
        if (page && (await isFile(page))) return send(page);
        // a folder with an index is served at the trailing-slash URL
        const dir = resolve(c);
        if (dir && (await isFile(path.join(dir, 'index.html')))) return redirectTo(`${c}/`);
      }
      const notFound = path.join(root, '404.html');
      if (await isFile(notFound)) return send(notFound, 404);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end(String(err));
    }
  });
  // A busy port moves on to the next one, unless PORT pinned it explicitly.
  let tries = 0;
  server.on('error', (err) => {
    if (err.code !== 'EADDRINUSE') throw err;
    if (process.env.PORT || ++tries > 20) {
      console.error(`❌ port ${port} is already in use — try PORT=<number> npm run dev`);
      process.exit(1);
    }
    console.log(`⚠ port ${port} is in use, trying ${port + 1}`);
    server.listen(++port, '127.0.0.1');
  });
  server.on('listening', () => console.log(`🌐 serving ${BUILD_DIR} at http://localhost:${port}/`));
  server.listen(port, '127.0.0.1');
}

if (require.main === module) {
  build()
    .then(() => {
      if (process.argv.includes('--serve')) serve(Number(process.env.PORT) || 4000);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { assignSlugs, toW3CDate, xmlEscape, safeJson, summarize, tintFor };
