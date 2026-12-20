import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import sharp from 'sharp';
import { codeToHtml } from 'shiki';
import { generateOgp, generatePwaIcon } from './ogp.js';
import { formatDate, htmlLanguage, localeKey, localeText } from './locales.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist');
const readJson = async (file) => JSON.parse(await fs.readFile(path.join(root, file), 'utf8'));
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const slug = (value) => value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ぁ-んァ-ヶ一-龠ー]+/g, '-').replace(/^-|-$/g, '') || 'section';
const codeEscape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const codeLanguageLabels = {
  bash: 'Bash', c: 'C', cpp: 'C++', css: 'CSS', diff: 'Diff', html: 'HTML',
  java: 'Java', javascript: 'JavaScript', js: 'JavaScript', json: 'JSON',
  jsx: 'JSX', markdown: 'Markdown', md: 'Markdown', php: 'PHP', py: 'Python',
  python: 'Python', sh: 'Shell', shell: 'Shell', sql: 'SQL', ts: 'TypeScript',
  tsx: 'TSX', typescript: 'TypeScript', txt: 'Text', text: 'Text', xml: 'XML',
  yaml: 'YAML', yml: 'YAML',
};

function parseCodeInfo(info) {
  const raw = String(info || '').trim();
  const language = raw.split(/\s+/, 1)[0].toLowerCase();
  const options = Object.fromEntries([...raw.matchAll(/(?:^|\s)(theme|title)=([^\s]+)/gi)].map((match) => [match[1].toLowerCase(), match[2]]));
  return {
    language,
    label: codeLanguageLabels[language] || (language ? language : 'Text'),
    theme: options.theme || '',
    title: options.title || '',
  };
}

function decodeHtmlCode(value) {
  const namedEntities = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  };
  return String(value).replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== '#') return namedEntities[entity.toLowerCase()] ?? match;
    const hex = entity[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
      ? String.fromCodePoint(codePoint)
      : match;
  });
}

function greatestCommonDivisor(a, b) {
  return b ? greatestCommonDivisor(b, a % b) : a;
}

function indentationUnit(code, language) {
  const widths = String(code).split('\n').map((line) => {
    const content = language === 'diff' && /^[+-]/.test(line) ? line.slice(1) : line;
    const indent = content.match(/^[ \t]+/)?.[0] || '';
    return indent.includes('\t') ? indent.length * 2 : indent.length;
  }).filter(Boolean);
  return widths.reduce((unit, width) => greatestCommonDivisor(unit, width), 0) || 2;
}

async function renderCodeBlock({ text, lang, labels, theme }) {
  const { language, label, theme: localTheme, title } = parseCodeInfo(lang);
  const selectedTheme = localTheme || theme;
  const diff = language === 'diff';
  const indentSize = indentationUnit(text, language);
  const sourceLines = String(text).replace(/\r\n?/g, '\n').split('\n');
  let highlighterLanguage = language || 'text';
  let highlighted;
  const transformers = [{
    name: 'ojapp-code-block-guides',
    line(node, lineNumber) {
      let sourceLine = sourceLines[lineNumber - 1] || '';
      if (diff && /^[+-]/.test(sourceLine)) sourceLine = sourceLine.slice(1);
      const indent = sourceLine.match(/^[ \t]+/)?.[0] || '';
      const width = indent.includes('\t') ? indent.length * 2 : indent.length;
      node.properties.style = `--indent-width:${Math.floor(width / indentSize) * indentSize}ch`;
      if (diff && sourceLines[lineNumber - 1]?.startsWith('+')) this.addClassToHast(node, 'is-addition');
      if (diff && sourceLines[lineNumber - 1]?.startsWith('-')) this.addClassToHast(node, 'is-deletion');
    },
  }];

  try {
    highlighted = await codeToHtml(String(text), { lang: highlighterLanguage, theme: selectedTheme, transformers });
  } catch {
    // Unknown language names remain readable as plain text instead of failing the whole build.
    highlighterLanguage = 'text';
    highlighted = await codeToHtml(String(text), { lang: highlighterLanguage, theme: selectedTheme, transformers });
  }

  const copyData = Buffer.from(String(text), 'utf8').toString('base64');
  return `<div class="code-block${diff ? ' code-block--diff' : ''}" style="--indent-size:${indentSize}ch"><div class="code-header"><span class="code-language">${codeEscape(title || localTheme || label)}</span><button class="code-copy" type="button" data-copy-code="${copyData}" data-copy-success="${codeEscape(labels.copyCodeSuccess)}" data-copy-failure="${codeEscape(labels.copyCodeFailure)}" aria-label="${codeEscape(labels.copyCode)}" title="${codeEscape(labels.copyCode)}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></button><span class="code-copy-status" data-code-copy-status role="status" aria-live="polite"></span></div>${highlighted}</div>\n`;
}

function collectCodeTokens(tokens, result = []) {
  for (const token of tokens || []) {
    if (token.type === 'code' || token.type === 'ojappHtmlCode') result.push(token);
    if (token.tokens) collectCodeTokens(token.tokens, result);
    if (token.items) {
      for (const item of token.items) collectCodeTokens(item.tokens, result);
    }
  }
  return result;
}

function withBase(basePath, pathname) {
  const cleanPath = `/${String(pathname).replace(/^\/+/, '')}`;
  return `${basePath}${cleanPath}` || '/';
}

function normalizeAttributes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([key, val]) => key.trim() && ['string', 'number', 'boolean'].includes(typeof val) && String(val).trim())
    .map(([key, val]) => [key.trim(), String(val).trim()]));
}

function renderAttributes(attributes) {
  const entries = Object.entries(attributes || {});
  return entries.length ? `<dl class="article-attributes">${entries.map(([key, value]) => `<div class="article-attribute"><dt>${esc(key)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>` : '';
}

function fillTemplate(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? '');
}

function imageUrl(basePath, value) {
  const image = String(value ?? '').trim();
  if (!image) return '';
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(image)) return image;
  const imagePath = image.startsWith('/')
    ? image
    : `/images/${image.replace(/^images\//, '')}`;
  return withBase(basePath, imagePath);
}

const webpImages = new Map();
const rasterExtensions = new Set(['.jpg', '.jpeg', '.png']);

async function generateWebpImages() {
  const sourceRoot = path.join(root, 'public/images');
  const visit = async (directory) => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const source = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(source);
        continue;
      }
      const extension = path.extname(entry.name).toLowerCase();
      if (!entry.isFile() || !rasterExtensions.has(extension)) continue;
      const relative = path.relative(sourceRoot, source);
      const webpRelative = path.join(path.dirname(relative), `${path.basename(relative, extension)}.webp`);
      const destination = path.join(out, 'images', 'webp', webpRelative);
      try {
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await sharp(source).rotate().webp({ quality: webpQuality, effort: 4 }).toFile(destination);
        webpImages.set(relative.split(path.sep).join('/'), `/images/webp/${webpRelative.split(path.sep).join('/')}`);
      } catch (error) {
        console.warn(`WebP conversion skipped for ${relative}: ${error.message}`);
      }
    }
  };
  await visit(sourceRoot);
}

function optimizedImageUrl(basePath, value, preserveOriginal = false) {
  const image = String(value ?? '').trim();
  if (!image || preserveOriginal || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(image)) return imageUrl(basePath, image);
  const suffixIndex = image.search(/[?#]/);
  const imagePath = suffixIndex < 0 ? image : image.slice(0, suffixIndex);
  const suffix = suffixIndex < 0 ? '' : image.slice(suffixIndex);
  const normalized = imagePath.startsWith('/') ? imagePath : `/images/${imagePath.replace(/^images\//, '')}`;
  if (!normalized.startsWith('/images/')) return imageUrl(basePath, image);
  const relative = normalized.slice('/images/'.length).split('/').join(path.sep);
  const extension = path.extname(relative).toLowerCase();
  if (!rasterExtensions.has(extension)) return imageUrl(basePath, image);
  const webp = webpImages.get(relative.split(path.sep).join('/'));
  return webp ? `${withBase(basePath, webp)}${suffix}` : imageUrl(basePath, image);
}

function shell({ title, description, canonical, site, basePath, body, extra = '', ogImage = '', pwaIcon = '', customHeadHtml = '', customBodyHtml = '', footerHtml = '', lang = 'ja', brandColor = '#187a68', labels = localeText(lang), homePath = '/', languageHomeUrl = '' }) {
  const homeUrl = withBase(basePath, homePath);
  const cssUrl = withBase(basePath, '/css/style.css');
  const highlightUrl = withBase(basePath, '/css/highlight.css');
  const rssUrl = withBase(basePath, '/rss.xml');
  const thumbnailStyles = `<style>
.article-card.has-thumbnail,.recommendation-list>li.has-thumbnail{display:flex;align-items:center;gap:16px}
.article-card-copy{min-width:0;flex:1}
.article-card-thumbnail{display:block;width:112px;height:84px;object-fit:cover;border-radius:8px;flex:0 0 112px}
.recommendation-list .article-card-thumbnail{width:88px;height:66px;flex-basis:88px}
@media(max-width:480px){.article-card.has-thumbnail,.recommendation-list>li.has-thumbnail{gap:12px}.article-card-thumbnail{width:88px;height:66px;flex-basis:88px}.recommendation-list .article-card-thumbnail{width:72px;height:54px;flex-basis:72px}}

/* Opt-in side-by-side code comparisons (including mobile). */
.prose .code-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:24px 0}
.prose .code-grid>.code-block{min-width:0;margin:0}
.prose .code-grid .shiki{max-width:100%;overflow-x:auto}
</style>`;
  const footerLinksStyles = `<style>
.footer-external-links{display:flex;flex-wrap:wrap;gap:8px 22px;margin:0 0 16px}
.footer-external-links a{color:var(--muted);font-size:.9rem;font-weight:550}
.footer-external-links a:hover{color:var(--brand)}
.footer-pages:has(+ .footer-external-links){padding-bottom:0;margin-bottom:16px}
@media(max-width:760px){.footer-external-links{gap:8px 18px}}
</style>`;
  const faviconUrl = site.icon ? imageUrl(basePath, site.icon) : '';
  const faviconTag = faviconUrl ? `<link rel="icon" href="${esc(faviconUrl)}">` : '';
  const pwaIconUrl = pwaIcon ? imageUrl(basePath, pwaIcon) : '';
  const pwaIconTag = pwaIconUrl ? `<meta name="ojapp:icon" content="${esc(pwaIconUrl)}">` : '';
  const ogImageTags = ogImage
    ? `<meta property="og:image" content="${esc(ogImage)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(ogImage)}">`
    : '<meta name="twitter:card" content="summary">';
  return `<!doctype html><html lang="${esc(htmlLanguage(lang))}" style="--brand:${brandColor}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><meta name="description" content="${esc(description)}"><link rel="canonical" href="${esc(canonical)}">${faviconTag}${pwaIconTag}<meta property="og:type" content="${extra ? 'article' : 'website'}"><meta property="og:site_name" content="${esc(site.title)}"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(description)}"><meta property="og:url" content="${esc(canonical)}">${ogImageTags}<meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(description)}"><link rel="stylesheet" href="${esc(cssUrl)}"><link rel="stylesheet" href="${esc(highlightUrl)}"><link rel="alternate" type="application/rss+xml" title="${esc(site.title)} RSS" href="${esc(rssUrl)}">${extra}${thumbnailStyles}${footerLinksStyles}${customHeadHtml}</head><body><header class="site-header"><div class="header-inner"><a class="brand" href="${esc(homeUrl)}">${esc(site.title)}</a><nav class="nav"><a href="${esc(homeUrl)}">${esc(labels.articles)}</a><a href="${esc(rssUrl)}">${esc(labels.rss)}</a>${languageHomeUrl ? `<a href="${esc(languageHomeUrl)}" lang="${lang === 'en' ? 'ja' : 'en'}">${esc(labels.languageName)}</a>` : ''}</nav></div></header>${body}${footerHtml}${customBodyHtml}</body></html>`;
}

await fs.rm(out, { recursive: true, force: true });
await fs.mkdir(out, { recursive: true });

const [site, metadata, pageMetadata] = await Promise.all([readJson('site.json'), readJson('articles.json'), readJson('pages.json')]);
// Optional hub definitions. Existing sites work without hubs.json.
let hubs = {};
try {
  hubs = await readJson('hubs.json');
  if (!hubs || typeof hubs !== 'object' || Array.isArray(hubs)) throw new Error('hubs.json must be a JSON object');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const integerSetting = (value, fallback, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
const articlesPerPage = integerSetting(site.display?.articles_per_page, 15, 1);
const recommendationsCount = integerSetting(site.display?.recommendations_count, 3, 0);
const webpQuality = integerSetting(site.image?.webp_quality, 82, 1, 100);
const enabled = (key) => site.features?.[key] !== false;
const shikiTheme = String(site.shiki_theme || 'dark-plus').trim() || 'dark-plus';
const shareScript = await fs.readFile(path.join(root, 'public/js/share.js'), 'utf8');
const homeTemplate = await fs.readFile(path.join(root, 'templates/index.html'), 'utf8');
const pageTemplate = await fs.readFile(path.join(root, 'templates/page.html'), 'utf8');
const allPagesStyles = `<style>
.footer-brand-row{display:flex;align-items:baseline;flex-wrap:wrap;gap:8px 18px}
.footer-all-pages-link{font-size:.85em;font-weight:400}
.all-pages-list{list-style:none;padding:0;margin:12px 0 28px}
.all-pages-list li{padding:5px 0;overflow-wrap:anywhere}
.all-pages-section{margin-top:28px}
</style>`;
const attributeStyles = `<style>
.article-attributes { display:flex; flex-wrap:wrap; gap:6px; margin:8px 0 0; padding:0; font-size:.78rem; line-height:1.5; }
.article-attribute { display:inline-flex; flex-wrap:wrap; align-items:baseline; gap:0 4px; max-width:100%; min-width:0; padding:3px 8px; border:1px solid currentColor; border-color:color-mix(in srgb,currentColor 20%,transparent); border-radius:6px; overflow-wrap:anywhere; }
.article-attribute dt, .article-attribute dd { margin:0; min-width:0; max-width:100%; }
.article-attribute dt { opacity:.75; }
.article-attribute dt::after { content:":"; }
.article-head .article-attributes { margin-top:12px; font-size:.85rem; }
</style>`;
const footerAboutStyles = `<style>
.footer-about{margin:16px 0;color:var(--muted)}
.footer-about summary{cursor:pointer;color:var(--brand);font-weight:600}
.footer-about p{margin:12px 0;line-height:1.7;white-space:pre-line}
</style>`;
const customHeadHtml = (await fs.readFile(path.join(root, 'templates/custom-head.html'), 'utf8')) + allPagesStyles + attributeStyles + footerAboutStyles;
const customBodyHtml = await fs.readFile(path.join(root, 'templates/custom-body-end.html'), 'utf8');
const siteUrl = new URL(site.url);
const basePath = siteUrl.pathname.replace(/\/$/, '');
const brandColor = /^#[\da-f]{3}(?:[\da-f]{3})?$/i.test(String(site.brand_color || '')) ? site.brand_color : '#187a68';
const absoluteUrl = (pathname) => new URL(withBase(basePath, pathname), siteUrl.origin).href;
if (enabled('image_webp')) await generateWebpImages();
const renderer = new marked.Renderer();
renderer.image = ({ href, title, text }) => {
  const preserveOriginal = title?.trim().toLowerCase() === 'blogkit:original';
  const imageTitle = preserveOriginal ? '' : title;
  return `<img src="${esc(optimizedImageUrl(basePath, href, preserveOriginal))}" alt="${esc(text)}"${imageTitle ? ` title="${esc(imageTitle)}"` : ''} loading="lazy">`;
};

const adHtmlFor = (number) => {
  const ad = site.ads?.[number] || (number === 1 ? site.ad : null);
  const image = imageUrl(basePath, ad?.image);
  let href = '';
  try {
    const candidate = new URL(String(ad?.url || ''));
    if (candidate.protocol === 'https:' || candidate.protocol === 'http:') href = candidate.href;
  } catch {
    // Leave the marker empty when its ad URL is missing or invalid.
  }
  return image && href
    ? `<a class="ad-banner" href="${esc(href)}" rel="sponsored noopener"><img src="${esc(image)}" alt="${esc(ad?.alt || '')}" loading="lazy"></a>`
    : '';
};
const codeBlockHtml = new Map();
const codeKey = (language, token) => JSON.stringify([language, token.text, token.lang || '']);
const cachedCode = (language, token) => codeBlockHtml.get(codeKey(language, token)) || `<pre><code>${codeEscape(token.text)}</code></pre>\n`;
let activeCodeLanguage = localeKey(site.language || 'ja');
marked.use({
  extensions: [{
    name: 'ojappCodeGrid',
    level: 'block',
    start(source) { return /^:::code-grid[ \t]*$/m.exec(source)?.index; },
    tokenizer(source) {
      const match = /^:::code-grid[ \t]*\r?\n([\s\S]*?)\r?\n:::[ \t]*(?:\r?\n|$)/.exec(source);
      if (!match) return;
      // Do not call marked.lexer() recursively from a tokenizer: it can
      // interfere with the outer lexer and blank out subsequent headings.
      const inner = match[1].trim();
      const tokens = [];
      const fence = /(?:^|\n)[ \t]*(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n[ \t]*\1[ \t]*(?=\n|$)/g;
      let cursor = 0;
      for (const codeMatch of inner.matchAll(fence)) {
        const between = inner.slice(cursor, codeMatch.index);
        if (between.trim()) return;
        tokens.push({ type: 'code', lang: codeMatch[2].trim(), text: codeMatch[3] });
        cursor = codeMatch.index + codeMatch[0].length;
      }
      if (tokens.length < 2 || inner.slice(cursor).trim()) return;
      return { type: 'ojappCodeGrid', raw: match[0], tokens };
    },
    renderer(token) {
      return `<div class=\"code-grid\">${token.tokens.map((code) => cachedCode(activeCodeLanguage, code)).join('')}</div>\n`;
    },
  }, {
    name: 'ojappAd',
    level: 'block',
    start(source) {
      return /^\[\[ad(?:[1-6])?\]\]\s*$/m.exec(source)?.index;
    },
    tokenizer(source) {
      const match = /^\[\[ad([1-6])?\]\](?:\r?\n|$)/.exec(source);
      if (match) return { type: 'ojappAd', raw: match[0], number: match[1] || '1' };
    },
    renderer(token) {
      const adHtml = adHtmlFor(token.number);
      return adHtml ? `${adHtml}\n` : '';
    },
  }, {
    name: 'ojappHtmlCode',
    level: 'block',
    start(source) {
      return /<pre\b/i.exec(source)?.index;
    },
    tokenizer(source) {
      const match = source.match(/^<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>(?:\r?\n|$)/i);
      if (!match) return;
      const classValue = match[1].match(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const classes = classValue?.slice(1).find(Boolean) || '';
      const language = classes.match(/(?:^|\s)language-([\w.+-]+)/i)?.[1];
      if (!language) return;
      return {
        type: 'ojappHtmlCode',
        raw: match[0],
        text: decodeHtmlCode(match[2]),
        lang: language,
      };
    },
    renderer(token) {
      const key = JSON.stringify([activeCodeLanguage, token.text, token.lang || '']);
      return codeBlockHtml.get(key)
        || `<pre><code>${codeEscape(token.text)}</code></pre>\n`;
    },
  }],
});

const pageDirectory = path.join(root, 'pages');
await fs.mkdir(pageDirectory, { recursive: true });
const pageFiles = (await fs.readdir(pageDirectory)).filter((file) => file.endsWith('.md'));
const pages = [];
for (const file of pageFiles) {
  const key = path.basename(file, '.md');
    const raw = await fs.readFile(path.join(pageDirectory, file), 'utf8');
  const tokens = marked.lexer(raw);
  const firstHeading = tokens.find((token) => token.type === 'heading' && token.depth === 1);
  const headingText = (token) => token.tokens?.map((part) => part.text || part.raw || '').join('') || token.text || '';
  const meta = pageMetadata[key] || {};
  const title = meta.title || (firstHeading && headingText(firstHeading)) || key.replace(/[-_]/g, ' ');
  const permalink = (meta.permalink || key).replace(/^\/+|\/+$/g, '');
  const contentTokens = firstHeading ? tokens.slice(tokens.indexOf(firstHeading) + 1) : [...tokens];
  const firstParagraphIndex = contentTokens.findIndex((token) => token.type === 'paragraph');
  const firstParagraph = firstParagraphIndex >= 0 ? contentTokens[firstParagraphIndex] : null;
  const explicitDescription = meta.description || '';
  const description = explicitDescription || raw.replace(/^#+ .*$/gm, '').replace(/<[^>]*>/g, ' ').replace(/[`*_>#\[\]()-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || title;
  const visibleDescription = explicitDescription || (firstParagraph ? firstParagraph.text.slice(0, 160) : '');
  if (!explicitDescription && firstParagraph) contentTokens.splice(firstParagraphIndex, 1);
  pages.push({ key, title, description, visibleDescription, permalink, language: localeKey(meta.language || site.language || 'ja'), footerLabel: meta.footer_label || title, showInFooter: meta.show_in_footer !== false, translationKey: meta.translation || '', contentTokens, firstHeading });
}

// Fixed pages use explicit translation references only (no en-- filename inference).
const pageByKey = new Map(pages.map((page) => [page.key, page]));
const pageByPermalink = new Map(pages.map((page) => [page.permalink, page]));
const pageTranslationPairs = new Map();
for (const page of pages) {
  if (!page.translationKey) continue;
  const target = pageByKey.get(page.translationKey) || pageByPermalink.get(page.translationKey);
  if (target && target !== page && target.language !== page.language) {
    pageTranslationPairs.set(page.key, target);
  }
}
for (const page of pages) {
  if (pageTranslationPairs.has(page.key) || page.translationKey) continue;
  const reverse = pages.find((other) => pageTranslationPairs.get(other.key) === page && other.language !== page.language);
  if (reverse) pageTranslationPairs.set(page.key, reverse);
}

const footerHtmlFor = (language) => {
  const labels = localeText(language);
  const links = pages.filter((page) => page.language === language && page.showInFooter)
    .map((page) => `<a href="${esc(withBase(basePath, `/${page.permalink}/`))}">${esc(page.footerLabel)}</a>`).join('');
  const pageNav = links ? `<nav class="footer-pages" aria-label="${esc(labels.sitePages)}">${links}</nav>` : '';
  const externalLinks = (Array.isArray(site.footer_links) ? site.footer_links : []).map((item) => {
    if (!item || !item.label || !item.url) return '';
    try {
      const url = new URL(String(item.url));
      if (!['https:', 'http:'].includes(url.protocol)) return '';
      return `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(item.label)}</a>`;
    } catch { return ''; }
  }).filter(Boolean).join('');
  const externalNav = externalLinks ? `<nav class="footer-external-links" aria-label="${esc(labels.externalLinks)}">${externalLinks}</nav>` : '';
  const about = site.footer?.about?.[language];
  const aboutHtml = typeof about?.description === 'string' && about.description.trim()
    ? `<details class="footer-about"><summary>${esc(about.title || (language === 'en' ? `About ${site.title}` : `${site.title}について`))}</summary><p>${esc(about.description)}</p></details>` : '';
  const credit = site.footer?.credit ?? 'Built for the OJapp Blog Kit.';
  const creditHtml = typeof credit === 'string' && credit.trim() ? `<p class="footer-tagline">${esc(credit)}</p>` : '';
  return `<footer class="footer"><div class="footer-inner"><div class="footer-brand-row"><a class="footer-brand" href="${esc(withBase(basePath, language === localeKey(site.language || 'ja') ? '/' : `/${language}/`))}">${esc(site.title)}</a><a class="footer-all-pages-link" href="${esc(withBase(basePath, language === localeKey(site.language || 'ja') ? '/all-pages/' : `/${language}/all-pages/`))}">${language === 'en' ? 'All Pages' : 'ページ一覧'}</a></div>${pageNav}${externalNav}${aboutHtml}${creditHtml}</div></footer>`;
};

const files = (await fs.readdir(path.join(root, 'content'))).filter((file) => file.endsWith('.md'));
const articles = [];
for (const file of files) {
  const key = path.basename(file, '.md');
  const source = await fs.readFile(path.join(root, 'content', file), 'utf8');
  const frontMatterMatch = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const frontMatter = {};
  if (frontMatterMatch) {
    for (const line of frontMatterMatch[1].split(/\r?\n/)) {
      const match = line.match(/^([\w-]+):\s*(.*?)\s*$/);
      if (match) frontMatter[match[1]] = match[2].replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, (_, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted);
    }
  }
  const raw = frontMatterMatch ? source.slice(frontMatterMatch[0].length) : source;
  const tokens = marked.lexer(raw);
  const firstHeading = tokens.find((token) => token.type === 'heading' && token.depth === 1);
  const headingText = (token) => token.tokens?.map((part) => part.text || part.raw || '').join('') || token.text || '';
  const meta = metadata[key] || {};
  const title = meta.title || (firstHeading && headingText(firstHeading)) || key.replace(/[-_]/g, ' ');
  const contentTokens = firstHeading ? tokens.slice(tokens.indexOf(firstHeading) + 1) : [...tokens];
  const firstParagraphIndex = contentTokens.findIndex((token) => token.type === 'paragraph');
  const firstParagraph = firstParagraphIndex >= 0 ? contentTokens[firstParagraphIndex] : null;
  // Frontmatter takes precedence over articles.json for the five basic fields.
  const explicitExcerpt = frontMatter.excerpt ?? meta.excerpt ?? '';
  const excerpt = explicitExcerpt || (firstParagraph ? firstParagraph.text.slice(0, 160) : '');
  const explicitMetaDescription = meta.meta_description || '';
  const description = explicitExcerpt || explicitMetaDescription || (firstParagraph ? firstParagraph.text.slice(0, 160) : '') || raw.replace(/^#+ .*$/gm, '').replace(/[`*_>#\[\]()-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || title;
  const visibleDescription = excerpt;
  if (!explicitExcerpt && firstParagraph) contentTokens.splice(firstParagraphIndex, 1);
  const defaultLanguage = localeKey(site.language || 'ja');
  const configuredLanguage = meta.language ? localeKey(meta.language) : '';
  const inferredEnglish = key.startsWith('en--');
  const defaultPermalink = (configuredLanguage === 'en' || (!configuredLanguage && inferredEnglish))
    ? `en/${inferredEnglish ? key.slice(4) : key}` : key;
  const permalink = String(frontMatter.permalink ?? meta.permalink ?? defaultPermalink).replace(/^\/+|\/+$/g, '');
  // URL language prefix is authoritative; otherwise honor existing JSON metadata.
  const prefix = permalink.split('/')[0];
  const language = prefix === 'en' ? 'en' : prefix === 'ja' ? 'ja' : (configuredLanguage || (inferredEnglish ? 'en' : defaultLanguage));
  articles.push({ key, title, description, visibleDescription, contentTokens, excerpt, summary: meta.summary || '', attributes: enabled('article_attributes') ? normalizeAttributes(meta.attributes) : {}, permalink, language, published: frontMatter.published ?? meta.published ?? '', updated: frontMatter.updated ?? meta.updated ?? '', category: frontMatter.category ?? meta.category ?? '', nextArticleKey: meta.next_article || '', hubKey: meta.hub || '', translationKey: meta.translation || '', metaLanguage: language, pwaIcon: meta.pwa_icon || '', thumbnail: meta.thumbnail || '', thumbnailAlt: meta.thumbnail_alt || title, showThumbnail: meta.show_thumbnail !== false, tokens, firstHeading });
}
articles.sort((a, b) => (b.published || '').localeCompare(a.published || '') || a.title.localeCompare(b.title));

// Explicit translation settings win. Otherwise match en--filename.md with filename.md.
// A one-sided explicit link is also visible from the other article.
const articleByKey = new Map(articles.map((article) => [article.key, article]));
const articleByPermalink = new Map(articles.map((article) => [article.permalink, article]));
const explicitTranslation = (article) => article.translationKey
  ? (articleByKey.get(article.translationKey) || articleByPermalink.get(article.translationKey))
  : null;
const translationPairs = new Map();
for (const article of articles) {
  const target = explicitTranslation(article);
  if (target && target !== article && target.language !== article.language) translationPairs.set(article.key, target);
}
for (const article of articles) {
  if (translationPairs.has(article.key)) continue;
  const reverse = articles.find((other) => translationPairs.get(other.key) === article && other.language !== article.language);
  if (reverse) { translationPairs.set(article.key, reverse); continue; }
  // An explicitly specified translation that cannot be resolved is not guessed.
  if (article.translationKey) continue;
  const partnerKey = article.key.startsWith('en--') ? article.key.slice(4) : `en--${article.key}`;
  const partner = articleByKey.get(partnerKey);
  if (partner && partner.language !== article.language && !partner.translationKey) translationPairs.set(article.key, partner);
}


const permalinkOwners = new Map();
for (const item of [...articles, ...pages]) {
  if (permalinkOwners.has(item.permalink)) {
    throw new Error(`Duplicate permalink "${item.permalink}" used by "${permalinkOwners.get(item.permalink)}" and "${item.key}".`);
  }
  permalinkOwners.set(item.permalink, item.key);
}

for (const item of [...articles, ...pages]) {
  item.language = item.language || localeKey(item.metaLanguage || site.language || 'ja');
  item.labels = localeText(item.language);
  for (const token of collectCodeTokens(item.tokens || item.contentTokens)) {
    const key = codeKey(item.language, token);
    if (!codeBlockHtml.has(key)) codeBlockHtml.set(key, await renderCodeBlock({ ...token, labels: item.labels, theme: shikiTheme }));
  }
}

// Thumbnail is the article's representative image for lists, recommendations and social previews.
const thumbnailCardImage = (article) => article.thumbnail
  ? `<img class="article-card-thumbnail" src="${esc(optimizedImageUrl(basePath, article.thumbnail))}" alt="${esc(article.thumbnailAlt)}" loading="lazy">`
  : '';

const makeSearchIndex = (languageArticles) => languageArticles.map((article) => ({
  title: article.title,
  description: article.description,
  excerpt: article.excerpt,
  url: absoluteUrl(`/${article.permalink}/`),
  published: article.published,
  displayDate: formatDate(article.published, article.language),
  category: article.category,
  attributes: article.attributes,
  thumbnailAlt: article.thumbnailAlt,
  thumbnail: optimizedImageUrl(basePath, article.thumbnail),
}));
const defaultLanguage = localeKey(site.language || 'ja');
const defaultLabels = localeText(defaultLanguage);
const languages = [...new Set(articles.map((article) => article.language))];
// Generate a localized HTML sitemap from actual Markdown articles and pages.
const allPagesLanguages = [...new Set([defaultLanguage, ...languages, ...pages.map((page) => page.language)])];
for (const language of allPagesLanguages) {
  const reserved = language === defaultLanguage ? 'all-pages' : `${language}/all-pages`;
  if (permalinkOwners.has(reserved)) throw new Error(`Reserved permalink "${reserved}" conflicts with the generated page list.`);
  const english = language === 'en';
  const route = language === defaultLanguage ? '/all-pages/' : `/${language}/all-pages/`;
  const title = english ? 'All Pages' : 'ページ一覧';
  const description = english ? `All articles and pages on ${site.title}.` : `${site.title}の全記事・固定ページ一覧。`;
  const languagePages = pages.filter((page) => page.language === language);
  const languageArticles = articles.filter((article) => article.language === language);
  const listHtml = (items) => `<ul class="all-pages-list">${items.map((item) => `<li><a href="${esc(withBase(basePath, `/${item.permalink}/`))}">${esc(item.title)}</a></li>`).join('')}</ul>`;
  const sectionHtml = (heading, items) => items.length ? `<section class="all-pages-section"><h2>${esc(heading)}</h2>${listHtml(items)}</section>` : '';
  const body = `<main class="article"><header class="article-head"><h1>${esc(title)}</h1><p class="article-description">${esc(description)}</p></header><div class="prose">${sectionHtml(english ? 'Pages' : '固定ページ', languagePages)}${sectionHtml(english ? 'Articles' : '記事一覧', languageArticles)}</div></main>`;
  const destination = path.join(out, route.replace(/^\/+|\/+$/g, ''), 'index.html');
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, shell({ title: `${title} | ${site.title}`, description, canonical: absoluteUrl(route), site, basePath, body, customHeadHtml, customBodyHtml, footerHtml: footerHtmlFor(language), brandColor, lang: language, labels: localeText(language), homePath: language === defaultLanguage ? '/' : `/${language}/` }));
}
const languageHomePath = (language) => language === defaultLanguage ? '/' : `/${language}/`;
for (const language of languages) {
  const languageArticles = articles.filter((article) => article.language === language);
  const labels = localeText(language);
  const route = languageHomePath(language);
  const searchFilename = language === defaultLanguage ? 'search-index.json' : `search-index.${language}.json`;
  const searchIndexUrl = withBase(basePath, `/${searchFilename}`);
  const pageCount = Math.max(1, Math.ceil(languageArticles.length / articlesPerPage));
  const cardsFor = (page) => languageArticles.slice((page - 1) * articlesPerPage, page * articlesPerPage).map((article) => `<li class="article-card${article.thumbnail ? ' has-thumbnail' : ''}" data-card>${thumbnailCardImage(article)}<div class="article-card-copy"><div class="article-meta">${article.published ? `<time datetime="${esc(article.published)}">${esc(formatDate(article.published, article.language))}</time>` : `<span>${esc(labels.noDate)}</span>`}${article.category ? ` · ${esc(article.category)}` : ''}</div><h2><a href="${esc(withBase(basePath, `/${article.permalink}/`))}">${esc(article.title)}</a></h2><p>${esc(article.excerpt)}</p>${renderAttributes(article.attributes)}</div></li>`).join('');
  const languageHomeUrl = languages.length > 1
    ? withBase(basePath, languageHomePath(language === 'en' ? 'ja' : 'en'))
    : '';
  for (let page = 1; page <= pageCount; page += 1) {
  const pageRoute = page === 1 ? route : `${route.replace(/\/$/, '')}/page/${page}/`;
  const previous = page > 1 ? `<a href="${esc(withBase(basePath, page === 2 ? route : `${route.replace(/\/$/, '')}/page/${page - 1}/`))}">${esc(String(labels.previousPage).replace(/15/g, String(articlesPerPage)))}</a>` : '';
  const next = page < pageCount ? `<a href="${esc(withBase(basePath, `${route.replace(/\/$/, '')}/page/${page + 1}/`))}">${esc(String(labels.nextPage).replace(/15/g, String(articlesPerPage)))}</a>` : '';
  const pagination = pageCount > 1 ? `<nav class="pagination" aria-label="${esc(labels.pagination)}">${previous}<span>${page} / ${pageCount}</span>${next}</nav>` : '';
  const home = fillTemplate(homeTemplate, {
    introTitle: esc(labels.introTitle),
    introDescription: esc(labels.introDescription),
    searchLabel: esc(labels.search),
    searchPlaceholder: esc(labels.searchPlaceholder),
    noResults: esc(language === 'en' ? 'No matching articles.' : '該当する記事はありません'),
    searchIndexUrl: esc(searchIndexUrl),
    articleCards: cardsFor(page) || `<li class="empty">${esc(labels.noArticles)}</li>`,
    pagination,
    sideDescription: esc(labels.sideDescription),
    searchScriptUrl: esc(withBase(basePath, '/js/search.js?v=3')),
  });
  const destination = path.join(out, pageRoute.replace(/^\/+|\/+$/g, ''), 'index.html');
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, shell({ title: site.title, description: site.description, canonical: absoluteUrl(pageRoute), site, basePath, body: home.replace(/\bdata-search(?=\s|>)/, `data-page-size="${articlesPerPage}" data-search`), pwaIcon: site.pwa_icon || site.icon || '', customHeadHtml, customBodyHtml, footerHtml: footerHtmlFor(language), brandColor, lang: language, labels, homePath: route, languageHomeUrl }));
  }
  await fs.writeFile(path.join(out, searchFilename), JSON.stringify(makeSearchIndex(languageArticles), null, 2));
}
// Optional hub sections: only hubs with a nonempty `section` generate a link list.
// Child membership is controlled solely by articles.json -> `hub`.
const hubSectionsByParent = new Map();
for (const [hubKey, config] of Object.entries(hubs)) {
  if (!config || typeof config !== 'object' || typeof config.section !== 'string' || !config.section.trim()) continue;
  const parent = articles.find((candidate) => candidate.key === config.article || candidate.permalink === config.article);
  if (!parent) continue;
  const children = articles.filter((candidate) => candidate !== parent && candidate.hubKey === hubKey && candidate.language === parent.language);
  if (!children.length) continue;
  const list = `<h3>${esc(config.section.trim())}</h3>\n<ul>${children.map((child) => `<li><a href="${esc(withBase(basePath, `/${child.permalink}/`))}">${esc(child.title)}</a></li>`).join('')}</ul>\n`;
  hubSectionsByParent.set(parent.key, (hubSectionsByParent.get(parent.key) || '') + list);
}

const sitemap = [];
const rss = [];
for (const article of articles) {
  activeCodeLanguage = article.language;
  const toc = [];
  const usedIds = new Map();
  const articleRenderer = new marked.Renderer();
  articleRenderer.image = renderer.image;
  articleRenderer.code = (token) => cachedCode(article.language, token);
  articleRenderer.heading = ({ tokens, depth }) => {
    const rendered = articleRenderer.parser.parseInline(tokens);
    const plain = decodeHtmlCode(rendered.replace(/<[^>]*>/g, ''));
    const base = slug(plain);
    const count = usedIds.get(base) || 0;
    usedIds.set(base, count + 1);
    const id = count ? `${base}-${count + 1}` : base;
    if (depth >= 2) toc.push({ id, text: plain, level: depth });
    return `<h${depth} id="${id}">${rendered}</h${depth}>\n`;
  };
  const html = marked.parser(article.contentTokens, { renderer: articleRenderer, extensions: marked.defaults.extensions });
  const labels = article.labels;
  const tocHtml = enabled('article_toc') && toc.length ? `<details class="toc"${site.display?.toc_open !== false ? ' open' : ''}><summary>${esc(labels.toc)}</summary><ul>${toc.map((item) => `<li class="${item.level === 3 ? 'toc-h3' : ''}"><a href="#${esc(item.id)}">${esc(item.text)}</a></li>`).join('')}</ul></details>` : '';
  const canonical = absoluteUrl(`/${article.permalink}/`);
  const author = site.author_locales?.[article.language] || {};
  const authorName = author.name || site.author || (article.language === 'en' ? 'Author' : '著者');
  const authorDescription = author.description || site.author_description || '';
  const authorUrl = author.url || site.author_url || '';
  const ogpFilename = `${slug(article.key)}.png`;
  const ogpPath = path.join(out, 'ogp', ogpFilename);
  const localizedSite = { ...site, author: authorName };
   if (!article.thumbnail) {
     await generateOgp({ root, destination: ogpPath, title: article.title, site: localizedSite, brandColor });
   }
  const generatedPwaIcon = `pwa-icons/${slug(article.key)}.png`;

if (site.features?.article_pwa_icons === true && !article.pwaIcon) {
  await generatePwaIcon({
    root,
    destination: path.join(out, 'images', generatedPwaIcon),
    title: article.title,
    site,
    brandColor,
  });
}
  const thumbnailOgUrl = optimizedImageUrl(basePath, article.thumbnail);
  const ogImage = thumbnailOgUrl
    ? new URL(thumbnailOgUrl, siteUrl.origin).href
    : absoluteUrl(`/ogp/${ogpFilename}`);
  const articleIndex = articles.indexOf(article);
  const explicitNext = article.nextArticleKey
    ? articles.find((candidate) => candidate !== article && (candidate.key === article.nextArticleKey || candidate.permalink === article.nextArticleKey))
    : null;
  const sameLanguageArticles = articles.filter((candidate) => candidate.language === article.language);
  const fallbackNext = sameLanguageArticles[sameLanguageArticles.indexOf(article) + 1]
    || sameLanguageArticles.find((candidate) => candidate !== article);
  const nextArticle = explicitNext || fallbackNext;
  // A valid hub takes precedence inside the summary; the end-of-article Next remains unchanged.
  const hub = article.hubKey ? hubs[article.hubKey] : null;
  const hubArticle = hub && typeof hub === 'object'
    ? articles.find((candidate) => candidate.key === hub.article || candidate.permalink === hub.article)
    : null;
  const hubTitle = hub && typeof hub.title === 'string' ? hub.title.trim() : '';
  const validHub = hubArticle && hubArticle.language === article.language && hubTitle;
  const summaryNextHtml = validHub
    ? `<p class="article-summary-next"><span>${esc(labels.hub)}</span><a href="${esc(withBase(basePath, `/${hubArticle.permalink}/`))}">${esc(hubTitle)}</a></p>`
    : enabled('article_next') && nextArticle
      ? `<p class="article-summary-next"><span>${esc(labels.next)}</span><a href="${esc(withBase(basePath, `/${nextArticle.permalink}/`))}">${esc(nextArticle.title)}</a></p>`
      : '';
  const summaryHtml = site.features?.article_summary !== false && article.summary
    ? `<details class="article-summary"><summary>${esc(labels.summary)}</summary><div class="article-summary-content">${marked.parse(article.summary)}${summaryNextHtml}</div></details>`
    : '';
  const recommendations = articles.filter((candidate) => candidate.language === article.language && candidate !== article && candidate !== nextArticle).slice(0, recommendationsCount);
  const nextSection = enabled('article_next') && nextArticle
    ? `<section class="next-read" aria-labelledby="next-read-heading"><h2 class="related-section-title" id="next-read-heading">${esc(labels.next)}</h2><h3 id="next-read-title"><a href="${esc(withBase(basePath, `/${nextArticle.permalink}/`))}">${esc(nextArticle.title)}</a></h3><p>${esc(nextArticle.excerpt)}</p></section>`
    : '';
  const authorImage = site.author_image
    ? `<img src="${esc(imageUrl(basePath, site.author_image))}" alt="" loading="lazy">`
    : `<span aria-hidden="true">${esc([...String(authorName)][0])}</span>`;
  const authorSection = `<section class="author-card" aria-label="${esc(labels.author)}"><div class="author-avatar">${authorImage}</div><div class="author-copy"><div class="section-label">${esc(labels.author)}</div><strong>${esc(authorName)}</strong>${authorDescription ? `<p>${esc(authorDescription)}</p>` : ''}${authorUrl ? `<a class="author-link" href="${esc(authorUrl)}" rel="author">${esc(labels.profile)}</a>` : ''}</div></section>`;
  const thumbnailImageUrl = optimizedImageUrl(basePath, article.thumbnail);
  const thumbnail = thumbnailImageUrl && article.showThumbnail
    ? `<figure class="article-thumbnail"><img src="${esc(thumbnailImageUrl)}" alt="${esc(article.thumbnailAlt)}" fetchpriority="high"></figure>`
    : '';
  const articleActions = `<div class="article-actions" aria-label="${esc(labels.articleActions)}"><button type="button" class="icon-button" data-copy-link data-share-url="${esc(canonical)}" data-copy-failed="${esc(labels.copyFailed)}" data-link-copying="${esc(labels.linkCopying)}" data-link-copied="${esc(labels.linkCopied)}" aria-label="${esc(labels.copyLink)}" title="${esc(labels.copyLink)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></button><button type="button" class="icon-button" data-share data-share-title="${esc(article.title)}" data-share-url="${esc(canonical)}" data-share-label="${esc(labels.sharing)}" data-copy-failed="${esc(labels.shareFailed)}" data-share-success="${esc(labels.shared)}" data-share-cancelled="${esc(labels.shareCancelled)}" data-url-copied="${esc(labels.urlCopied)}" aria-label="${esc(labels.shareArticle)}" title="${esc(labels.shareArticle)}"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.7 10.7 6.6-4.4M8.7 13.3l6.6 4.4"/></svg></button><span class="share-status" data-share-status role="status" aria-live="polite"></span></div>`;
  const recommendationSection = recommendations.length
    ? `<section class="recommendations" aria-labelledby="recommendations-title"><h2 class="related-section-title" id="recommendations-title">${esc(labels.recommendations)}</h2><ul class="recommendation-list">${recommendations.map((candidate) => `<li class="${candidate.thumbnail ? 'has-thumbnail' : ''}">${thumbnailCardImage(candidate)}<div class="article-card-copy"><div class="article-meta">${candidate.published ? `<time datetime="${esc(candidate.published)}">${esc(formatDate(candidate.published, candidate.language))}</time>` : ''}${candidate.category ? ` · ${esc(candidate.category)}` : ''}</div><h3><a href="${esc(withBase(basePath, `/${candidate.permalink}/`))}">${esc(candidate.title)}</a></h3><p>${esc(candidate.excerpt)}</p></div></li>`).join('')}</ul></section>`
    : '';
  const translation = translationPairs.get(article.key) || null;
  const translationHtml = translation ? `<a class="translation-link" href="${esc(withBase(basePath, `/${translation.permalink}/`))}" lang="${esc(htmlLanguage(translation.language))}">${esc(labels.languageName)}</a>` : '';
  const jsonld = { '@context': 'https://schema.org', '@type': 'BlogPosting', headline: article.title, description: article.description, datePublished: article.published || undefined, dateModified: article.updated || article.published || undefined, inLanguage: htmlLanguage(article.language), author: { '@type': 'Person', name: authorName }, mainEntityOfPage: canonical, url: canonical, publisher: { '@type': 'Organization', name: site.title } };
  // Inline the small share handler so it still works when a static host's
  // fallback/rewrite rules return HTML for /js/share.js instead of the asset.
  const articleHomePath = languageHomePath(article.language);
  const articleLanguageHomeUrl = languages.length > 1
    ? withBase(basePath, languageHomePath(article.language === 'en' ? 'ja' : 'en'))
    : '';
  const articleDescriptionHtml = article.visibleDescription ? `<p class="article-description">${esc(article.visibleDescription)}</p>` : '';
  const articleBody = `<main class="article"><header class="article-head"><div class="article-meta">${article.published ? `<time datetime="${esc(article.published)}">${esc(formatDate(article.published, article.language))}</time>` : ''}${article.category ? ` · ${esc(article.category)}` : ''}${translationHtml ? ` · ${translationHtml}` : ''}</div><h1>${esc(article.title)}</h1>${articleDescriptionHtml}${renderAttributes(article.attributes)}</header>${thumbnail}${summaryHtml}${tocHtml}<article class="prose">${html}${hubSectionsByParent.get(article.key) || ''}</article>${enabled('article_share') ? articleActions : ''}${nextSection}${enabled('article_author') ? authorSection : ''}${recommendationSection}<p class="muted"><a href="${esc(withBase(basePath, articleHomePath))}">${esc(labels.backToArticles)}</a></p></main><script>${shareScript}</script>`;
  const defaultLanguageArticle = translation && translation.language === defaultLanguage ? translation : article;
  const alternateLanguages = translation
    ? `<link rel="alternate" hreflang="${esc(htmlLanguage(article.language))}" href="${esc(canonical)}"><link rel="alternate" hreflang="${esc(htmlLanguage(translation.language))}" href="${esc(absoluteUrl(`/${translation.permalink}/`))}"><link rel="alternate" hreflang="x-default" href="${esc(absoluteUrl(`/${defaultLanguageArticle.permalink}/`))}">`
    : '';
  const extra = `${alternateLanguages}<script type="application/ld+json">${JSON.stringify(jsonld)}</script>`;
  const pwaIcon = article.pwaIcon
  || (site.features?.article_pwa_icons === true
    ? generatedPwaIcon
    : site.pwa_icon || site.icon || '');
  const htmlPage = shell({ title: `${article.title} | ${site.title}`, description: article.description, canonical, site, basePath, body: articleBody, extra, ogImage, pwaIcon, customHeadHtml, customBodyHtml, footerHtml: footerHtmlFor(article.language), brandColor, lang: article.language, labels, homePath: articleHomePath, languageHomeUrl: articleLanguageHomeUrl });
  const destination = path.join(out, article.permalink, 'index.html');
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, htmlPage);
  const lastModified = article.updated || article.published;
  sitemap.push(`<url><loc>${esc(canonical)}</loc>${lastModified ? `<lastmod>${esc(lastModified)}</lastmod>` : ''}</url>`);
  rss.push(`<item><title>${esc(article.title)}</title><link>${esc(canonical)}</link><guid>${esc(canonical)}</guid>${article.published ? `<pubDate>${new Date(`${article.published}T00:00:00Z`).toUTCString()}</pubDate>` : ''}<description>${esc(article.description)}</description></item>`);
}

for (const page of pages) {
  activeCodeLanguage = page.language;
  const pageRenderer = new marked.Renderer();
  pageRenderer.image = renderer.image;
  pageRenderer.code = (token) => cachedCode(page.language, token);
  const content = marked.parser(page.contentTokens, { renderer: pageRenderer, extensions: marked.defaults.extensions });
  const translation = pageTranslationPairs.get(page.key) || null;
  const body = fillTemplate(pageTemplate, {
    pageTitle: esc(page.title),
    pageDescription: page.visibleDescription ? `<p class="article-description">${esc(page.visibleDescription)}</p>` : '',
    pageContent: content,
  });
  const canonical = absoluteUrl(`/${page.permalink}/`);
  const defaultLanguagePage = translation && translation.language === defaultLanguage ? translation : page;
  const alternateLanguages = translation
    ? `<link rel="alternate" hreflang="${esc(htmlLanguage(page.language))}" href="${esc(canonical)}"><link rel="alternate" hreflang="${esc(htmlLanguage(translation.language))}" href="${esc(absoluteUrl(`/${translation.permalink}/`))}"><link rel="alternate" hreflang="x-default" href="${esc(absoluteUrl(`/${defaultLanguagePage.permalink}/`))}">`
    : '';
  const destination = path.join(out, page.permalink, 'index.html');
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.writeFile(destination, shell({
    title: `${page.title} | ${site.title}`,
    description: page.description,
    canonical,
    site,
    basePath,
    body,
    customHeadHtml: customHeadHtml + alternateLanguages,
    customBodyHtml,
    footerHtml: footerHtmlFor(page.language),
    brandColor,
    lang: page.language,
    homePath: page.language === defaultLanguage ? '/' : `/${page.language}/`,
    languageHomeUrl: translation ? withBase(basePath, `/${translation.permalink}/`) : '',
  }));
}

await fs.writeFile(path.join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${esc(absoluteUrl('/'))}</loc></url>${languages.filter((language) => language !== defaultLanguage).map((language) => `<url><loc>${esc(absoluteUrl(languageHomePath(language)))}</loc></url>`).join('')}${sitemap.join('')}${pages.map((page) => `<url><loc>${esc(absoluteUrl(`/${page.permalink}/`))}</loc></url>`).join('')}${allPagesLanguages.map((language) => `<url><loc>${esc(absoluteUrl(language === defaultLanguage ? '/all-pages/' : `/${language}/all-pages/`))}</loc></url>`).join('')}</urlset>`);
await fs.writeFile(path.join(out, 'rss.xml'), `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${esc(site.title)}</title><link>${esc(absoluteUrl('/'))}</link><description>${esc(site.description)}</description><language>${esc(site.language || 'ja-JP')}</language>${rss.join('')}</channel></rss>`);
await fs.writeFile(path.join(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${absoluteUrl('/sitemap.xml')}\n`);
await fs.cp(path.join(root, 'public'), out, { recursive: true });
console.log(`Built ${articles.length} article(s) and ${pages.length} static page(s) into dist/ (base path: ${basePath || '/'})`);
