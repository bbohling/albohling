const ExifReader = require('exifreader');
const sharp = require('sharp');
const fsp = require('fs').promises;
const path = require('path');
const slugify = require('slugify');
const handlebars = require('handlebars');

const CONTENT_DIR = './content';
const BUILD_DIR = './dist';
const TEMPLATE_DIR = './templates';
const SOURCE_EXT = '.jpg';
const TARGET_EXT = '.webp';
const IMAGE_QUALITY = 70;
const MAIN_SIZE = 2000;
const THUMB_SIZE = 800;

const slugifyOptions = { lower: true, strict: true };

const SITE_TITLE = 'Al Bohling';
const SITE_DESCRIPTION = 'Sketches and artwork by Al Bohling, landscape architect and artist.';
const SITE_URL = 'https://albohling.com';

// Per-category nav/SEO config. Categories not listed here still appear in the
// nav automatically (Title-cased label, sorted after configured ones). Set
// `hidden: true` to keep a category out of the nav until it's ready.
const CATEGORY_META = {
  sketches: { label: 'Sketches', order: 1, description: "Sketches Al Bohling has done over the course of his life." },
  assignment: { label: 'Assignment', order: 2, description: 'A daily 30-minute sketch exchange between Al Bohling and his grandson.' },
  wisdom: { label: 'Wisdom', order: 3, hidden: true },
};

const titleCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Build the nav menu from the discovered categories. `current` is the active
// category name, or null on the homepage.
function buildNav(categories, current) {
  const items = categories
    .filter((c) => !CATEGORY_META[c]?.hidden)
    .map((c) => ({ name: c, label: CATEGORY_META[c]?.label || titleCase(c), order: CATEGORY_META[c]?.order ?? 99 }))
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map((x) => ({ href: `/${x.name}`, label: x.label, current: x.name === current }));

  return [{ href: '/', label: 'Home', current: current === null }, ...items];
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
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

async function getImageFiles(directory) {
  const files = await fsp.readdir(directory);
  return files.filter((f) => path.extname(f).toLowerCase() === SOURCE_EXT);
}

// True if the output is missing or older than its source (needs (re)building).
async function needsBuild(srcPath, outPath) {
  try {
    const [s, o] = await Promise.all([fsp.stat(srcPath), fsp.stat(outPath)]);
    return s.mtimeMs > o.mtimeMs;
  } catch {
    return true; // output missing
  }
}

// Delete files in `dir` with the given extension that aren't in `keep`.
async function pruneStale(dir, keep, ext) {
  let entries;
  try {
    entries = await fsp.readdir(dir);
  } catch {
    return 0; // dir doesn't exist yet
  }
  const stale = entries.filter((f) => f.endsWith(ext) && !keep.has(f));
  await Promise.all(stale.map((f) => fsp.rm(path.join(dir, f))));
  return stale.length;
}

async function extractMetadata(filename, sourceDir) {
  const imagePath = path.join(sourceDir, filename);
  const tags = await ExifReader.load(imagePath, { includeUnknown: true, expanded: true });

  const meta = {
    sourceFilename: filename,
    targetFilename: `${path.parse(filename).name}${TARGET_EXT}`,
    createdAt: tags.iptc?.['Date Created']?.description || tags.xmp?.DateCreated?.description,
    title: tags.iptc?.['Object Name']?.description || tags.xmp?.title?.description,
    caption: tags.iptc?.['Caption/Abstract']?.description || tags.xmp?.description?.description,
  };

  meta.slug = slugify(meta.title || filename, slugifyOptions);
  return meta;
}

async function processImages(sourceFilename, targetFilename, sourceDir, outputDir) {
  const srcPath = path.join(sourceDir, sourceFilename);
  const mainPath = path.join(outputDir, targetFilename);
  const thumbPath = path.join(outputDir, 'thumbs', targetFilename);

  const [mainStale, thumbStale] = await Promise.all([needsBuild(srcPath, mainPath), needsBuild(srcPath, thumbPath)]);

  if (!mainStale && !thumbStale) {
    return false; // up to date — skip re-encoding
  }

  console.log(`🖼 create images for: ${sourceFilename}`);
  const pipeline = sharp(srcPath);
  const resizeOpts = { fit: sharp.fit.inside, background: { r: 255, g: 255, b: 255, alpha: 1 } };

  const jobs = [];
  if (mainStale) {
    jobs.push(
      pipeline
        .clone()
        .resize({ width: MAIN_SIZE, height: MAIN_SIZE, ...resizeOpts })
        .webp({ quality: IMAGE_QUALITY })
        .toFile(mainPath)
    );
  }
  if (thumbStale) {
    jobs.push(
      pipeline
        .clone()
        .resize({ width: THUMB_SIZE, height: THUMB_SIZE, ...resizeOpts })
        .webp({ quality: IMAGE_QUALITY })
        .toFile(thumbPath)
    );
  }
  await Promise.all(jobs);
  return true;
}

async function loadTemplates() {
  const [startSrc, endSrc, homeSrc] = await Promise.all([
    fsp.readFile(path.join(TEMPLATE_DIR, 'start.html'), 'utf8'),
    fsp.readFile(path.join(TEMPLATE_DIR, 'end.html'), 'utf8'),
    fsp.readFile(path.join(TEMPLATE_DIR, 'index.html'), 'utf8'),
  ]);

  // Shared layout is provided as partials so pages can pass real data (title,
  // description, nav) into the header.
  handlebars.registerPartial('header', startSrc);
  handlebars.registerPartial('footer', endSrc);

  const homeTemplate = handlebars.compile(homeSrc);

  const categories = await getCategories();
  const categoryTemplates = {};

  await Promise.all(
    categories.map(async (cat) => {
      const [indexSrc, pageSrc] = await Promise.all([
        fsp.readFile(path.join(TEMPLATE_DIR, cat, 'index.html'), 'utf8').catch(() => null),
        fsp.readFile(path.join(TEMPLATE_DIR, cat, 'page.html'), 'utf8').catch(() => null),
      ]);
      categoryTemplates[cat] = {
        index: indexSrc ? handlebars.compile(indexSrc) : null,
        page: pageSrc ? handlebars.compile(pageSrc) : null,
      };
    })
  );

  return { homeTemplate, categoryTemplates };
}

function renderPage(template, context, outPath) {
  return fsp.writeFile(outPath, template(context));
}

// Normalize an IPTC/XMP date ("2026-01-15", "20260115", "2026:01:15") to W3C YYYY-MM-DD.
function toW3CDate(s) {
  const m = String(s || '').match(/(\d{4})[-:/]?(\d{2})[-:/]?(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function generateSitemap(entries) {
  const urls = entries
    .map(({ loc, lastmod }) => {
      const d = toW3CDate(lastmod);
      return `  <url>\n    <loc>${SITE_URL}${loc}</loc>${d ? `\n    <lastmod>${d}</lastmod>` : ''}\n  </url>`;
    })
    .join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
  return fsp.writeFile(path.join(BUILD_DIR, 'sitemap.xml'), xml);
}

async function copyAssets() {
  await fsp.cp('./assets', BUILD_DIR, { recursive: true, preserveTimestamps: true });
}

(async () => {
  const timeStart = Date.now();

  const [categories, templates] = await Promise.all([getCategories(), loadTemplates()]);
  const { homeTemplate, categoryTemplates } = templates;

  await fsp.mkdir(BUILD_DIR, { recursive: true });

  const sitemapEntries = [{ loc: '/' }];

  await pMap(
    categories,
    async (category) => {
      const sourceDir = path.join(CONTENT_DIR, category);
      const outputDir = path.join(BUILD_DIR, category);
      const imagesDir = path.join(outputDir, 'images');

      // Create output dirs once per category
      await fsp.mkdir(path.join(imagesDir, 'thumbs'), { recursive: true });

      // Extract metadata in parallel
      const files = await getImageFiles(sourceDir);
      const sketches = await pMap(files, (file) => extractMetadata(file, sourceDir), { concurrency: 10 });

      // Sort by createdAt descending (newest first)
      sketches.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

      // Process images in parallel (unchanged images are skipped)
      const built = await pMap(
        sketches,
        (meta) => processImages(meta.sourceFilename, meta.targetFilename, sourceDir, imagesDir),
        { concurrency: 10 }
      );
      const rebuilt = built.filter(Boolean).length;

      // Generate detail pages in parallel (skip categories without page template)
      const catTemplates = categoryTemplates[category];
      const nav = buildNav(categories, category);
      const htmlKeep = new Set(['index.html']);
      if (catTemplates?.page) {
        for (const meta of sketches) htmlKeep.add(`${meta.slug}.html`);
        await pMap(
          sketches,
          (meta, index) =>
            renderPage(
              catTemplates.page,
              {
                meta,
                previousSketchMeta: index > 0 ? sketches[index - 1] : null,
                nextSketchMeta: index < sketches.length - 1 ? sketches[index + 1] : null,
                nav,
                title: meta.title,
                description: meta.caption || meta.title,
              },
              path.join(outputDir, `${meta.slug}.html`)
            ),
          { concurrency: 10 }
        );
      }

      // Generate index ONCE per category (was inside per-image loop before)
      if (catTemplates?.index) {
        const label = CATEGORY_META[category]?.label || titleCase(category);
        await renderPage(
          catTemplates.index,
          { sketches, nav, title: label, description: CATEGORY_META[category]?.description || `${label} by ${SITE_TITLE}.` },
          path.join(outputDir, 'index.html')
        );
      }

      // Collect sitemap URLs for public (non-hidden) categories.
      if (!CATEGORY_META[category]?.hidden) {
        if (catTemplates?.index) sitemapEntries.push({ loc: `/${category}`, lastmod: sketches[0]?.createdAt });
        if (catTemplates?.page) {
          for (const meta of sketches) sitemapEntries.push({ loc: `/${category}/${meta.slug}.html`, lastmod: meta.createdAt });
        }
      }

      // Prune outputs for content that was renamed or deleted.
      const imageKeep = new Set(sketches.map((s) => s.targetFilename));
      const [staleHtml, staleMain, staleThumb] = await Promise.all([
        pruneStale(outputDir, htmlKeep, '.html'),
        pruneStale(imagesDir, imageKeep, TARGET_EXT),
        pruneStale(path.join(imagesDir, 'thumbs'), imageKeep, TARGET_EXT),
      ]);
      const pruned = staleHtml + staleMain + staleThumb;

      console.log(
        `📁 ${category}: ${sketches.length} items, ${rebuilt} image(s) built, ${sketches.length - rebuilt} cached` +
          (pruned ? `, ${pruned} stale file(s) pruned` : '')
      );
    },
    { concurrency: 5 }
  );

  await Promise.all([
    renderPage(
      homeTemplate,
      { nav: buildNav(categories, null), title: null, description: SITE_DESCRIPTION },
      path.join(BUILD_DIR, 'index.html')
    ),
    generateSitemap(sitemapEntries),
    copyAssets(),
  ]);

  const timeEnd = Date.now();
  console.log('🥳 done.');
  console.log(`time: ${(timeEnd - timeStart) / 1000} seconds`);
})();
