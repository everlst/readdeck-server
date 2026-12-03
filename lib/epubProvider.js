const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const JSZip = require('../public/vendor/jszip.min.js');
const config = require('./config');
const { validateResource } = require('./resourcePaths');
const {
  commandExists,
  assertSafeArchive,
  ensureDir,
  hashString,
  runCommand,
  safeArchivePath,
  statSafe,
  streamCommandToFile,
} = require('./utils');

const manifestCache = new Map();
const MAX_CACHED_EPUBS = 256;
const ARCHIVE_LIMITS = { maxEntries: 20000, maxEntryBytes: 256 * 1024 ** 2, maxTotalBytes: 2 * 1024 ** 3 };
const EPUB_MIMETYPE = 'application/epub+zip';
const IMAGE_MIME = new Map([
  ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'],
  ['.gif', 'image/gif'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
]);
const DOCUMENT_MIME = new Map([
  ['.css', 'text/css'],
  ['.htm', 'text/html'],
  ['.html', 'text/html'],
  ['.xhtml', 'application/xhtml+xml'],
]);

function resourceCacheKey(resource) {
  return hashString([
    resource.resourceId,
    resource.fileHash || '',
    resource.modifiedTime || '',
    resource.sourceRevision || '',
    resource.sourcePath || '',
  ].join('|'), 24);
}

function epubCacheDir(resource) {
  return path.join(config.READER_CACHE_DIR, `epub-${resourceCacheKey(resource)}`);
}

async function touchCache(resource) {
  const dir = epubCacheDir(resource);
  await ensureDir(dir);
  const stamp = await safeArchivePath(dir, '.last-access', { allowMissing: true });
  await fs.writeFile(stamp, new Date().toISOString(), 'utf-8');
}

async function requireBsdtar() {
  const bsdtar = await commandExists('bsdtar');
  if (!bsdtar) throw new Error('缺少 bsdtar/libarchive，无法读取 EPUB');
  return bsdtar;
}

function epubCacheRecord(resource) {
  const id = resource.resourceId;
  const key = resourceCacheKey(resource);
  const previous = manifestCache.get(id);
  const record = previous?.key === key ? previous : { key };
  manifestCache.delete(id);
  manifestCache.set(id, record);
  if (manifestCache.size > MAX_CACHED_EPUBS) manifestCache.delete(manifestCache.keys().next().value);
  return record;
}

async function listEpubEntries(resource, record = epubCacheRecord(resource)) {
  if (record.entries) return record.entries;
  const bsdtar = await requireBsdtar();
  const entries = await assertSafeArchive(bsdtar, resource.sourcePath);
  // bsdtar treats a leading "./" as optional when matching a member.
  const members = new Set(entries
    .map(line => line.replace(/^(?:\.\/)+/, ''))
    .filter(isLiteralEpubEntry));
  // A request for a newer revision can replace this record while listing.
  record.entries = members;
  return members;
}

function assetNotFound() {
  return Object.assign(new Error('EPUB asset not found'), { status: 404 });
}

function isLiteralEpubEntry(entry) {
  return typeof entry === 'string' && !!entry && !/^[-/]|^[a-z]:/i.test(entry) &&
    !/[\\*?\x00-\x1f\x7f]/.test(entry) &&
    entry.split('/').every(part => part && part !== '.' && part !== '..');
}

function literalMemberPattern(entry) {
  // libarchive uses fnmatch syntax even for operands following "--".
  return entry.replace(/[\[\]]/g, '\\$&');
}

function normalizeEntry(entry) {
  const name = String(entry || '').replace(/^(?:\.\/)+/, '');
  if (!isLiteralEpubEntry(name)) throw assetNotFound();
  return name;
}

function decodeUriText(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function resolveHref(baseEntry, href) {
  const raw = String(href || '').split('#')[0].split('?')[0];
  if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return '';
  const decoded = decodeUriText(raw);
  if (/^[\/\\]|^[a-z][a-z0-9+.-]*:/i.test(decoded)) return '';
  const baseDir = path.posix.dirname(normalizeEntry(baseEntry));
  const entry = path.posix.join(baseDir, decoded);
  return isLiteralEpubEntry(entry) ? entry : '';
}

function parseAttrs(tag) {
  const attrs = {};
  const re = /([\w:.-]+)\s*=\s*(["'])(.*?)\2/g;
  let match;
  while ((match = re.exec(String(tag || ''))) !== null) {
    attrs[match[1]] = decodeXml(match[3]);
  }
  return attrs;
}

function decodeXml(value) {
  const entities = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&', colon: ':', Tab: '\t', NewLine: '\n' };
  return String(value || '').replace(/&(quot|apos|lt|gt|amp|colon|Tab|NewLine|#\d+|#[xX][a-fA-F0-9]+);/g,
    (entity, name) => {
      if (name[0] !== '#') return entities[name];
      const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
        ? String.fromCodePoint(code) : '\ufffd';
    });
}

function stripTags(value) {
  return decodeXml(String(value || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim());
}

function basenameTitle(entry) {
  return decodeUriText(path.posix.basename(String(entry || ''), path.posix.extname(entry || '')))
    .replace(/[_-]+/g, ' ')
    .trim();
}

async function readEpubEntry(resource, entry, entries) {
  resource = await validateResource(resource);
  const normalized = normalizeEntry(entry);
  if (!(entries || await listEpubEntries(resource)).has(normalized)) throw assetNotFound();
  const bsdtar = await requireBsdtar();
  const { stdout } = await runCommand(bsdtar, ['--no-recursion', '--fast-read', '-xOf', resource.sourcePath, '--', literalMemberPattern(normalized)], {
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

function parseManifestItems(opfText, opfPath) {
  const items = new Map();
  const itemRe = /<item\b[^>]*>/gi;
  let match;
  while ((match = itemRe.exec(opfText)) !== null) {
    const attrs = parseAttrs(match[0]);
    if (!attrs.id || !attrs.href) continue;
    const href = resolveHref(opfPath, attrs.href);
    items.set(attrs.id, {
      id: attrs.id,
      href,
      mediaType: attrs['media-type'] || attrs.mediaType || '',
      properties: attrs.properties || '',
    });
  }
  return items;
}

function parseSpineIds(opfText) {
  const ids = [];
  const itemrefRe = /<itemref\b[^>]*>/gi;
  let match;
  while ((match = itemrefRe.exec(opfText)) !== null) {
    const attrs = parseAttrs(match[0]);
    if (attrs.idref) ids.push(attrs.idref);
  }
  return ids;
}

function parseBookTitle(opfText, fallback) {
  const match = opfText.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i) ||
    opfText.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  return stripTags(match?.[1] || '') || fallback || '';
}

function parseBookDescription(opfText) {
  const descriptionMatch = opfText.match(/<dc:description\b[^>]*>([\s\S]*?)<\/dc:description>/i) ||
    opfText.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i) ||
    opfText.match(/<meta\b[^>]*(?:property|name)\s*=\s*["'](?:dcterms:description|dc:description|description)["'][^>]*>([\s\S]*?)<\/meta>/i);
  const fromElement = stripTags(descriptionMatch?.[1] || '');
  if (fromElement) return fromElement;

  const metaRe = /<meta\b[^>]*>/gi;
  let match;
  while ((match = metaRe.exec(opfText)) !== null) {
    const attrs = parseAttrs(match[0]);
    const name = String(attrs.property || attrs.name || '').toLowerCase();
    if (!['dcterms:description', 'dc:description', 'description'].includes(name)) continue;
    const content = stripTags(attrs.content || '');
    if (content) return content;
  }
  return '';
}

function isIntroTitle(title) {
  const text = String(title || '')
    .replace(/[\s\u3000:：\-—_·.。]+/g, '')
    .toLowerCase();
  if (!text) return false;
  return /^(?:简介|簡介|介绍|介紹|内容简介|內容簡介|内容紹介|あらすじ|summary|description)$/.test(text) ||
    /(?:简介|簡介|内容简介|內容簡介|内容紹介|あらすじ|summary|description)/.test(text);
}

function chapterTextFromHtml(html) {
  const bodyMatch = String(html || '').match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const text = stripTags(bodyMatch ? bodyMatch[1] : html);
  return text.replace(/^\s*(?:简介|簡介|介绍|介紹|内容简介|內容簡介|内容紹介|あらすじ)\s*/i, '').trim();
}

function parseCoverEntry(opfText, manifestItems) {
  const metaCover = opfText.match(/<meta\b[^>]*(?:name|property)\s*=\s*["']cover["'][^>]*>/i);
  if (metaCover) {
    const attrs = parseAttrs(metaCover[0]);
    const id = attrs.content || attrs.refines || '';
    const item = manifestItems.get(String(id).replace(/^#/, ''));
    if (item?.href) return item.href;
  }

  for (const item of manifestItems.values()) {
    if (/\bcover-image\b/i.test(item.properties || '') && /^image\//i.test(item.mediaType || '')) {
      return item.href;
    }
  }

  for (const item of manifestItems.values()) {
    if (!/^image\//i.test(item.mediaType || '')) continue;
    if (/cover|封面/i.test(`${item.id} ${item.href}`)) return item.href;
  }
  return '';
}

function parseNavTitles(navText, navEntry) {
  const out = new Map();
  const linkRe = /<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = linkRe.exec(navText)) !== null) {
    const title = stripTags(match[3]);
    if (!title) continue;
    const entry = resolveHref(navEntry, decodeXml(match[2]));
    if (entry && !out.has(entry)) out.set(entry, title);
  }
  return out;
}

function parseNavTreeFromNavXhtml(navText, navEntry) {
  // Find the toc nav block first
  const tocBlockMatch = navText.match(/<nav\b[^>]*epub:type\s*=\s*(["'])([^"']*\btoc\b[^"']*)\1[^>]*>([\s\S]*?)<\/nav>/i)
    || navText.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/i);
  const block = tocBlockMatch ? (tocBlockMatch[3] || tocBlockMatch[1] || '') : navText;

  function parseList(html) {
    const items = [];
    const liRe = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
    let m;
    while ((m = liRe.exec(html)) !== null) {
      const inner = m[1];
      const aMatch = inner.match(/<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/i)
        || inner.match(/<span\b[^>]*>([\s\S]*?)<\/span>/i);
      if (!aMatch) continue;
      const hasHref = aMatch.length === 4;
      const title = stripTags(hasHref ? aMatch[3] : aMatch[1]);
      const href = hasHref ? resolveHref(navEntry, decodeXml(aMatch[2])) : '';
      const subOlMatch = inner.match(/<ol\b[^>]*>([\s\S]*?)<\/ol>/i);
      const children = subOlMatch ? parseList(subOlMatch[1]) : [];
      if (!title && !href && children.length === 0) continue;
      items.push({ title: title || basenameTitle(href) || '未命名', href, children });
    }
    return items;
  }
  return parseList(block);
}

function parseNavTitlesFromNcx(ncxText, ncxEntry) {
  const out = new Map();
  const navPointRe = /<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi;
  let m;
  while ((m = navPointRe.exec(ncxText)) !== null) {
    const inner = m[1];
    const labelMatch = inner.match(/<navLabel\b[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>/i);
    const contentMatch = inner.match(/<content\b[^>]*src\s*=\s*(["'])(.*?)\1/i);
    if (!labelMatch || !contentMatch) continue;
    const title = stripTags(labelMatch[1]);
    const entry = resolveHref(ncxEntry, decodeXml(contentMatch[2]));
    if (entry && title && !out.has(entry)) out.set(entry, title);
  }
  return out;
}

function parseNavTreeFromNcx(ncxText, ncxEntry) {
  // Recursively parse navMap > navPoint hierarchy
  function takeBlocks(src, tag) {
    const out = [];
    const re = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
    let m;
    while ((m = re.exec(src)) !== null) {
      const start = m.index + m[0].length;
      let depth = 1;
      const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
      const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'gi');
      openRe.lastIndex = start;
      closeRe.lastIndex = start;
      let pos = start;
      while (depth > 0) {
        openRe.lastIndex = pos;
        closeRe.lastIndex = pos;
        const o = openRe.exec(src);
        const c = closeRe.exec(src);
        if (!c) break;
        if (o && o.index < c.index) { depth += 1; pos = o.index + o[0].length; }
        else { depth -= 1; pos = c.index + c[0].length; if (depth === 0) { out.push({ inner: src.slice(start, c.index), end: pos }); re.lastIndex = pos; break; } }
      }
    }
    return out;
  }
  function parsePoints(src) {
    const items = [];
    for (const { inner } of takeBlocks(src, 'navPoint')) {
      const labelMatch = inner.match(/<navLabel\b[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>/i);
      const contentMatch = inner.match(/<content\b[^>]*src\s*=\s*(["'])(.*?)\1/i);
      const title = labelMatch ? stripTags(labelMatch[1]) : '';
      const href = contentMatch ? resolveHref(ncxEntry, decodeXml(contentMatch[2])) : '';
      const children = parsePoints(inner.replace(/^[\s\S]*?<\/navLabel>/i, ''));
      if (!title && !href && children.length === 0) continue;
      items.push({ title: title || basenameTitle(href) || '未命名', href, children });
    }
    return items;
  }
  const navMapMatch = ncxText.match(/<navMap\b[^>]*>([\s\S]*?)<\/navMap>/i);
  return parsePoints(navMapMatch ? navMapMatch[1] : ncxText);
}

function findNcxEntry(opfText, manifestItems) {
  // Spine attr `toc` references manifest item id
  const spineMatch = opfText.match(/<spine\b[^>]*>/i);
  if (spineMatch) {
    const attrs = parseAttrs(spineMatch[0]);
    if (attrs.toc) {
      const item = manifestItems.get(attrs.toc);
      if (item?.href) return item.href;
    }
  }
  for (const item of manifestItems.values()) {
    if (/application\/x-dtbncx\+xml/i.test(item.mediaType || '')) return item.href;
    if (/\.ncx$/i.test(item.href || '')) return item.href;
  }
  return '';
}

async function loadNavData(resource, opfText, manifestItems, entries) {
  // Returns { titles: Map<entry,title>, tree: [...] }
  const result = { titles: new Map(), tree: [] };
  // EPUB3 nav.xhtml first
  const navItem = Array.from(manifestItems.values())
    .find(item => /\bnav\b/i.test(item.properties || ''));
  if (navItem?.href) {
    try {
      const text = await readEpubEntry(resource, navItem.href, entries);
      result.titles = parseNavTitles(text, navItem.href);
      result.tree = parseNavTreeFromNavXhtml(text, navItem.href);
      if (result.titles.size > 0 || result.tree.length > 0) return result;
    } catch (error) {}
  }
  // EPUB2 NCX fallback
  const ncxEntry = findNcxEntry(opfText, manifestItems);
  if (ncxEntry) {
    try {
      const text = await readEpubEntry(resource, ncxEntry, entries);
      result.titles = parseNavTitlesFromNcx(text, ncxEntry);
      result.tree = parseNavTreeFromNcx(text, ncxEntry);
    } catch (error) {}
  }
  return result;
}

function chapterEntriesFromSpine(spineIds, manifestItems) {
  return spineIds
    .map(id => manifestItems.get(id))
    .filter(item => item?.href && /(?:xhtml|html|xml)/i.test(item.mediaType || item.href));
}

async function getEpubManifest(resource, { readOnly = false } = {}) {
  resource = await validateResource(resource);
  if (!resource || resource.type !== 'epub') throw new Error('Resource is not an EPUB');
  const record = epubCacheRecord(resource);
  if (record.manifest) return record.manifest;

  const entries = await listEpubEntries(resource, record);
  const container = await readEpubEntry(resource, 'META-INF/container.xml', entries);
  const rootfile = container.match(/<rootfile\b[^>]*>/i);
  const opfPath = normalizeEntry(parseAttrs(rootfile?.[0] || '')['full-path'] || '');
  if (!opfPath || !entries.has(opfPath)) throw new Error('EPUB 缺少 OPF package 文件');

  const opfText = await readEpubEntry(resource, opfPath, entries);
  const manifestItems = parseManifestItems(opfText, opfPath);
  const spineIds = parseSpineIds(opfText);
  const { titles: navTitles, tree: navTree } = await loadNavData(resource, opfText, manifestItems, entries);
  const spineItems = chapterEntriesFromSpine(spineIds, manifestItems);

  const chapters = spineItems.map((item, index) => ({
    index,
    title: navTitles.get(item.href) || basenameTitle(item.href) || `章节 ${index + 1}`,
    href: item.href,
    mediaType: item.mediaType,
  }));

  // Build a flat "book TOC" preserving the actual nav structure (for novel detail page).
  // Map each entry href → spine index when possible.
  const spineHrefIndex = new Map();
  spineItems.forEach((item, idx) => { if (item?.href) spineHrefIndex.set(item.href, idx); });
  function flattenTree(nodes, depth = 0, out = []) {
    for (const node of nodes || []) {
      const baseHref = String(node.href || '').split('#')[0];
      out.push({
        title: node.title || '',
        href: node.href || '',
        depth,
        chapterIndex: baseHref && spineHrefIndex.has(baseHref) ? spineHrefIndex.get(baseHref) : null,
      });
      if (node.children && node.children.length) flattenTree(node.children, depth + 1, out);
    }
    return out;
  }
  const tocFlat = flattenTree(navTree);

  const manifest = {
    resourceId: resource.resourceId,
    title: parseBookTitle(opfText, resource.title),
    description: parseBookDescription(opfText),
    opfPath,
    coverEntry: parseCoverEntry(opfText, manifestItems),
    chapters,
    toc: navTree,
    tocFlat,
    entryCount: entries.size,
    createdAt: new Date().toISOString(),
  };
  record.manifest = manifest;
  if (!readOnly) await touchCache(resource);
  return manifest;
}

// Identification reads the package metadata only; no navigation or book body is sent to AI.
async function getEpubEmbeddedMetadata(resource) {
  resource = await validateResource(resource);
  const entries = await listEpubEntries(resource);
  const container = await readEpubEntry(resource, 'META-INF/container.xml', entries);
  const rootfile = container.match(/<rootfile\b[^>]*>/i);
  const opfPath = normalizeEntry(parseAttrs(rootfile?.[0] || '')['full-path'] || '');
  if (!opfPath) throw new Error('EPUB 缺少 OPF package 文件');
  const text = await readEpubEntry(resource, opfPath, entries);
  const values = tag => [...text.matchAll(new RegExp(`<dc:${tag}\\b[^>]*>([\\s\\S]*?)<\\/dc:${tag}>`, 'gi'))]
    .map(match => stripTags(match[1]).slice(0, 4000)).filter(Boolean).slice(0, 30);
  return { title: parseBookTitle(text, ''), authors: values('creator'), publishers: values('publisher'),
    dates: values('date'), languages: values('language'), identifiers: values('identifier'),
    tags: values('subject'), description: parseBookDescription(text).slice(0, 8000) };
}

async function getEpubBrief(resource, options) {
  const manifest = await getEpubManifest(resource, options);
  const tocIntro = (manifest.tocFlat || []).find(item =>
    isIntroTitle(item?.title) && Number.isInteger(item.chapterIndex)
  );
  const chapterIntro = !tocIntro
    ? (manifest.chapters || []).find(chapter => isIntroTitle(chapter?.title))
    : null;
  const introChapterIndex = tocIntro?.chapterIndex ?? chapterIntro?.index;
  const introChapter = Number.isInteger(introChapterIndex)
    ? (manifest.chapters || [])[introChapterIndex]
    : null;

  if (introChapter?.href) {
    try {
      const html = await readEpubEntry(resource, introChapter.href);
      const text = chapterTextFromHtml(html);
      if (text) return text;
    } catch (error) {}
  }

  return String(manifest.description || '').trim();
}

function epubAssetApiPath(resourceId, entry) {
  return `/api/resources/${encodeURIComponent(resourceId)}/epub/assets/${
    normalizeEntry(entry).split('/').map(encodeURIComponent).join('/')
  }`;
}

const CHAPTER_TAGS = new Set(('a abbr address article aside b bdi bdo blockquote br caption cite code col colgroup ' +
  'dd del dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark ' +
  'nav ol p pre q rp rt ruby s samp section small span strong sub sup table tbody td tfoot th thead time tr u ul var wbr').split(' '));
const SKIP_CONTENT = new Set(['script', 'style', 'iframe', 'object', 'svg', 'math', 'template', 'head', 'textarea', 'title']);
const CHAPTER_ATTRIBUTES = new Set(['alt', 'class', 'colspan', 'dir', 'height', 'id', 'lang', 'rowspan', 'start', 'title', 'width']);

function escapeAttribute(value) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function rewriteChapterAssets(resourceId, chapterEntry, tag, attr, value) {
  const image = tag === 'img' && attr === 'src';
  const link = tag === 'a' && attr === 'href';
  if (!image && !link) return '';
  value = value.trim();
  if (!value || /[\x00-\x1f\x7f\\]/.test(value) || value.startsWith('//')) return '';
  if (link && value.startsWith('#')) return value;
  if (/^https?:\/\//i.test(value) || (link && /^mailto:/i.test(value))) {
    try { return new URL(value).href; } catch { return ''; }
  }
  if (image && /^data:image\/(?:avif|bmp|gif|jpeg|png|webp);base64,[a-z0-9+/]+=*$/i.test(value)) return value;
  const entry = resolveHref(chapterEntry, value);
  if (!entry || (image && !IMAGE_MIME.has(path.posix.extname(entry).toLowerCase()))) return '';
  const fragment = link && value.includes('#') ? value.slice(value.indexOf('#')) : '';
  return epubAssetApiPath(resourceId, entry) + fragment;
}

function sanitizeChapterHtml(resourceId, chapterEntry, html) {
  const output = [];
  let skippedTag = '';
  // Generate every tag and attribute from the allowlists. Literal '<' in
  // unrecognised markup is text, including when a malformed tag is truncated.
  const tokens = /<!--[\s\S]*?(?:-->|$)|<\/?[a-z][a-z0-9:-]*(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>|<[^<>]*>|[^<]+|</gi;
  for (const [token] of String(html || '').matchAll(tokens)) {
    if (token[0] !== '<' || token === '<') {
      if (!skippedTag) output.push(token === '<' ? '&lt;' : token);
      continue;
    }
    const match = /^<(\/?)([a-z][a-z0-9:-]*)(?=[\s/>])/i.exec(token);
    if (!match) {
      if (!skippedTag && !/^<[!?]/.test(token)) output.push(token.replace('<', '&lt;'));
      continue;
    }
    const [, closing, rawTag] = match;
    const tag = rawTag.toLowerCase();
    if (skippedTag) {
      if (closing && tag === skippedTag) skippedTag = '';
      continue;
    }
    if (SKIP_CONTENT.has(tag) && !closing && !/\/\s*>$/.test(token)) skippedTag = tag;
    if (!CHAPTER_TAGS.has(tag)) continue;
    if (closing) {
      output.push(`</${tag}>`);
      continue;
    }
    const attributes = [];
    const seen = new Set();
    const attrPattern = /[\s/]+([\w:.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
    attrPattern.lastIndex = match[0].length;
    let attr;
    while ((attr = attrPattern.exec(token))) {
      const name = attr[1].toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      let value = decodeXml(attr[2] ?? attr[3] ?? attr[4] ?? '');
      if (name === 'src' || name === 'href') value = rewriteChapterAssets(resourceId, chapterEntry, tag, name, value);
      else if (!CHAPTER_ATTRIBUTES.has(name)) continue;
      if (value) attributes.push(` ${name}="${escapeAttribute(value)}"`);
    }
    output.push(`<${tag}${attributes.join('')}>`);
  }
  return output.join('');
}

async function getEpubChapter(resource, chapterIndex) {
  const manifest = await getEpubManifest(resource);
  const index = Number(chapterIndex);
  if (!Number.isInteger(index) || index < 0 || index >= manifest.chapters.length) {
    throw new Error('EPUB chapter not found');
  }
  const chapter = manifest.chapters[index];
  const html = await readEpubEntry(resource, chapter.href);
  await touchCache(resource);
  return {
    resourceId: resource.resourceId,
    chapterIndex: index,
    title: chapter.title,
    html: sanitizeChapterHtml(resource.resourceId, chapter.href, html),
  };
}

async function extractEpubEntryToCache(resource, entry, subdir = 'assets') {
  const normalized = normalizeEntry(entry);
  resource = await validateResource(resource);
  if (!(await listEpubEntries(resource)).has(normalized)) throw assetNotFound();
  const cacheDir = epubCacheDir(resource);
  await ensureDir(cacheDir);
  // Older versions passed bracketed names to libarchive as glob patterns.
  const cacheSubdir = /[\[\]]/.test(normalized) ? `${subdir}-v2` : subdir;
  const target = await safeArchivePath(cacheDir, path.posix.join(cacheSubdir, normalized), { allowMissing: true });
  const stat = await statSafe(target);
  if (stat?.isFile() && stat.size > 0) {
    await touchCache(resource);
    return target;
  }

  await ensureDir(path.dirname(target));
  const tmpPath = `${target}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const bsdtar = await requireBsdtar();
    await streamCommandToFile(bsdtar, ['--no-recursion', '--fast-read', '-xOf', resource.sourcePath, '--', literalMemberPattern(normalized)], tmpPath);
    const tmpStat = await statSafe(tmpPath);
    if (!tmpStat?.isFile() || tmpStat.size <= 0) throw new Error('EPUB 资源为空');
    await fs.rename(tmpPath, target);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
  await touchCache(resource);
  return target;
}

async function getEpubCoverFile(resource) {
  const manifest = await getEpubManifest(resource);
  if (!manifest.coverEntry) throw new Error('EPUB cover not found');
  return extractEpubEntryToCache(resource, manifest.coverEntry, 'cover');
}

async function getEpubAssetFile(resource, entry) {
  return extractEpubEntryToCache(resource, entry, 'assets');
}

function sanitizeNcxText(ncxText) {
  let text = String(ncxText || '');
  let previous = '';
  const leafNavPoint = /<navPoint\b[^>]*>(?:(?!<navPoint\b)[\s\S])*?<\/navPoint>/gi;
  while (text !== previous) {
    previous = text;
    text = text.replace(leafNavPoint, block => /<content\b/i.test(block) ? block : '');
  }
  return text;
}

function archiveLimitError() {
  return new Error('压缩包包含不安全或超限的条目');
}

function countArchiveEntry(usage, size, limits) {
  usage.entries++;
  usage.bytes += size;
  if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxEntryBytes ||
      usage.entries > limits.maxEntries || usage.bytes > limits.maxTotalBytes) throw archiveLimitError();
}

async function checkDeclaredSizes(bsdtar, archivePath, limits) {
  const { stdout } = await runCommand(bsdtar, ['--numeric-owner', '-tvf', archivePath], {
    timeout: 180000, maxBuffer: 128 * 1024 * 1024,
  });
  const usage = { entries: 0, bytes: 0 };
  let start = 0;
  while (start < stdout.length) {
    const newline = stdout.indexOf('\n', start);
    const line = stdout.slice(start, newline === -1 ? stdout.length : newline);
    const fields = /^[-d][rwxStTs-]{9}[+.@]?\s+\d+\s+\d+\s+\d+\s+(\d+)\s/.exec(line);
    if (!fields) throw archiveLimitError();
    countArchiveEntry(usage, Number(fields[1]), limits);
    if (newline === -1) break;
    start = newline + 1;
  }
}

async function inspectExtractedTree(root, limits) {
  if (!(await fs.lstat(root)).isDirectory()) throw archiveLimitError();
  const realRoot = await fs.realpath(root);
  const usage = { entries: 0, bytes: 0 };
  const members = [];
  const directories = [''];
  while (directories.length) {
    const parent = directories.pop();
    const entries = await fs.opendir(path.join(root, parent));
    for await (const entry of entries) {
      const name = path.posix.join(parent, entry.name);
      const file = path.join(root, name);
      const stat = await fs.lstat(file);
      const directory = stat.isDirectory();
      if (!directory && (!stat.isFile() || stat.nlink !== 1)) throw archiveLimitError();
      countArchiveEntry(usage, directory ? 0 : stat.size, limits);
      if (await fs.realpath(file) !== path.join(realRoot, name)) throw archiveLimitError();
      members.push({ name, directory });
      if (directory) directories.push(name);
    }
  }
  return members;
}

// The caller supplies its own newly created, private staging directory.
async function extractBoundedArchive(bsdtar, archivePath, targetDir, overrides = {}) {
  if (!(await fs.lstat(targetDir)).isDirectory()) throw archiveLimitError();
  const limits = { ...ARCHIVE_LIMITS };
  try {
    for (const key of Object.keys(limits)) {
      const limit = overrides[key] ?? limits[key];
      if (!Number.isSafeInteger(limit) || limit < 0) throw archiveLimitError();
      limits[key] = Math.min(limits[key], limit);
    }
    await checkDeclaredSizes(bsdtar, archivePath, limits);
    await assertSafeArchive(bsdtar, archivePath);
    await runCommand(bsdtar, ['--no-same-owner', '--no-same-permissions', '-xf', archivePath, '-C', targetDir, '--'], {
      timeout: 180000, maxBuffer: 128 * 1024 * 1024,
    });
    return await inspectExtractedTree(targetDir, limits);
  } catch {
    await fs.rm(targetDir, { recursive: true, force: true });
    throw archiveLimitError();
  }
}

async function packDirectoryAsZip(sourceDir, members, targetPath) {
  const archive = new JSZip();
  archive.file('mimetype', EPUB_MIMETYPE, { compression: 'STORE' });
  for (const { name, directory } of members) {
    if (name === 'mimetype') {
      if (directory) throw archiveLimitError();
      continue;
    }
    if (directory) {
      archive.folder(name);
    } else {
      const contents = Readable.from((async function* () {
        yield* createReadStream(path.join(sourceDir, name));
      })());
      archive.file(name, contents, { createFolders: false });
    }
  }
  // Object enumeration puts integer-like filenames before other keys.
  // Give the ZIP writer the OCF order explicitly even for books with such names.
  const visitAll = archive.forEach.bind(archive);
  archive.forEach = visit => {
    visit('mimetype', archive.file('mimetype'));
    visitAll((name, file) => { if (name !== 'mimetype') visit(name, file); });
  };
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await pipeline(archive.generateNodeStream({ compression: 'DEFLATE' }), createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 }));
    const stat = await statSafe(tmpPath);
    if (!stat?.isFile() || stat.size <= 0) throw new Error('兼容 EPUB 打包失败');
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function getCompatibleEpubFile(resource) {
  resource = await validateResource(resource);
  const manifest = await getEpubManifest(resource);
  const opfText = await readEpubEntry(resource, manifest.opfPath);
  const manifestItems = parseManifestItems(opfText, manifest.opfPath);
  const ncxEntry = findNcxEntry(opfText, manifestItems);
  if (!ncxEntry) return resource.sourcePath;

  const ncxText = await readEpubEntry(resource, ncxEntry);
  const sanitized = sanitizeNcxText(ncxText);
  if (sanitized === ncxText) return resource.sourcePath;

  const cacheDir = epubCacheDir(resource);
  await ensureDir(cacheDir);
  const targetPath = await safeArchivePath(cacheDir, 'compatible-v2/book.epub', { allowMissing: true });
  const cached = await statSafe(targetPath);
  if (cached?.isFile() && cached.size > 0) {
    await touchCache(resource);
    return targetPath;
  }

  const tmpDir = path.join(cacheDir, `compatible-src-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`);
  await fs.mkdir(tmpDir, { mode: 0o700 });
  try {
    const bsdtar = await requireBsdtar();
    const members = await extractBoundedArchive(bsdtar, resource.sourcePath, tmpDir);
    const ncxPath = await safeArchivePath(tmpDir, ncxEntry);
    await fs.writeFile(ncxPath, sanitized, 'utf-8');
    await ensureDir(path.dirname(targetPath));
    await packDirectoryAsZip(tmpDir, members, targetPath);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
  await touchCache(resource);
  return targetPath;
}

function contentTypeForEpubAsset(entry) {
  const ext = path.posix.extname(String(entry || '')).toLowerCase();
  return IMAGE_MIME.get(ext) || DOCUMENT_MIME.get(ext) || 'application/octet-stream';
}

async function hasEpubCover(resource, options) {
  try {
    const manifest = await getEpubManifest(resource, options);
    return !!manifest.coverEntry;
  } catch (error) {
    return false;
  }
}

module.exports = {
  extractBoundedArchive,
  contentTypeForEpubAsset,
  epubAssetApiPath,
  getEpubBrief,
  getEpubAssetFile,
  getEpubChapter,
  getCompatibleEpubFile,
  getEpubCoverFile,
  getEpubManifest,
  getEpubEmbeddedMetadata,
  hasEpubCover,
};
