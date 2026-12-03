const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const { Socket } = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { mock } = require('node:test');
const { fixtureSource, prepareSettings } = require('./settings-fixture');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+iZHkAAAAASUVORK5CYII=', 'base64');
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1"/></svg>';

// Exercise Express routing, JSON parsing and request-scoped authorization without opening a socket.
function requestApp(app, root, url, { token, method = 'GET', body } = {}) {
  const req = new http.IncomingMessage(new Socket());
  req.method = method;
  req.url = url;
  if (token) req.headers.authorization = 'Bearer ' + token;
  if (body !== undefined) {
    const data = Buffer.from(JSON.stringify(body));
    req.headers['content-type'] = 'application/json';
    req.headers['content-length'] = String(data.length);
    req.push(data);
  }
  req.push(null);
  return new Promise((resolve, reject) => {
    const res = new http.ServerResponse(req);
    const timer = setTimeout(() => reject(new Error('Request timed out: ' + method + ' ' + url)), 10000);
    res.end = (data = '') => {
      clearTimeout(timer);
      const bytes = Buffer.from(data);
      const headers = res.getHeaders();
      const json = headers['content-type']?.startsWith('application/json') ? JSON.parse(bytes) : null;
      resolve({ status: res.statusCode, headers, bytes, json });
    };
    res.sendFile = (file, callback) => {
      fs.realpath(file).then(actual => {
        assert.ok(actual.startsWith(root + path.sep), 'Test responses may only read fixture files');
        return fs.readFile(actual);
      }).then(bytes => { res.end(bytes); callback?.(); }, error => { if (callback) callback(error); else reject(error); });
    };
    app.handle(req, res);
  });
}

// Full extraction in this stub only creates regular files from a fixed list of fixture paths.
function archiveCommandFixture() {
  const fss = require('node:fs');
  const paths = require('node:path');
  const args = process.argv.slice(2);
  fss.appendFileSync(process.env.READDECK_TEST_TAR_LOG, JSON.stringify(args) + '\n');
  const index = args.findIndex(arg => ['-tf', '-tvf', '-xOf', '-xf'].includes(arg));
  if (index < 0) process.exit(2);
  const [mode, archive, separator, name] = args.slice(index);
  const members = JSON.parse(fss.readFileSync(archive));
  switch (mode) {
    case '-tf':
      process.stdout.write(members.map(m => m.name).join('\n') + '\n');
      break;
    case '-tvf':
      process.stdout.write(members.map(m => {
        const size = m.declaredBytes ?? Buffer.from(m.content || '', 'base64').length;
        return (m.type || '-') + 'rw-r--r--  1 1000 1000 ' + size + ' Jan 1 00:00 ' + m.name;
      }).join('\n') + '\n');
      break;
    case '-xOf': {
      const member = members.find(m => m.name === name);
      if (args.length !== index + 4 || separator !== '--' || !member || member.fullOnly) process.exit(2);
      if (name === 'Book/unreadable.txt') {
        process.stderr.write('fixture-internal-diagnostic');
        process.exit(1);
      }
      process.stdout.write(Buffer.from(member.content || '', 'base64'));
      break;
    }
    case '-xf': {
      const directory = fss.realpathSync(args[args.indexOf('-C') + 1]);
      if (!directory.startsWith(paths.join(process.env.DATA_DIR, 'cache', 'reader') + paths.sep)) process.exit(2);
      for (const allowedName of ['page.png', '.complete', 'nested/inner/page.png']) {
        const member = members.find(m => m.name === allowedName && !m.type);
        if (member) {
          const file = paths.join(directory, allowedName);
          fss.mkdirSync(paths.dirname(file), { recursive: true });
          fss.writeFileSync(file, Buffer.from(member.content, 'base64'), { flag: 'wx' });
        }
      }
      break;
    }
    default: process.exit(2);
  }
}

async function writeArchive(file, contents) {
  const entries = Object.entries(contents).map(([name, data]) => ({ name, content: Buffer.from(data).toString('base64') }));
  await fs.writeFile(file, JSON.stringify(entries));
}

async function seedLibrary(sources) {
  const store = require('../lib/metadataStore');
  await store.ensureMetadataLayout();
  for (const id of ['', '.', '..']) assert.throws(() => store.seriesStorageDir(id));
  const [a, b] = sources;
  const shared = 'shared', other = 'private';
  function resource(seriesId, resourceId, source, filename, type) {
    return {
      seriesId, resourceId, sourceId: source.id, title: resourceId, originalTitle: resourceId,
      type, contentType: 'volume', category: 'comic', readable: true,
      pageCount: 0, seriesRelativePath: 'book', relativePath: 'book/' + filename,
      sourcePath: path.join(source.path, 'book', filename),
    };
  }
  const visible = resource(shared, 'public-volume', a, 'pages', 'directory');
  const hidden = resource(shared, 'private-volume', b, 'page.png', 'image');
  hidden.originalTitle = '南区原始卷名';
  const novel = resource(other, 'book-epub', b, 'book.epub', 'epub');
  const comic = resource(other, 'book-cbz', b, 'book.cbz', 'cbz');
  await fs.mkdir(visible.sourcePath, { recursive: true });
  await fs.writeFile(path.join(visible.sourcePath, 'page.png'), png);
  await fs.mkdir(path.dirname(hidden.sourcePath), { recursive: true });
  await fs.writeFile(hidden.sourcePath, png);
  const legacy = path.join(a.path, 'book', 'group', 'chapter');
  await fs.mkdir(path.join(legacy, 'part'), { recursive: true });
  await fs.writeFile(path.join(legacy, 'page.png'), png);
  await fs.writeFile(path.join(legacy, 'part', 'page.png'), png);
  await fs.writeFile(path.join(legacy, 'notes.txt'), 'Reading notes');
  await writeArchive(comic.sourcePath, { 'page.png': png });
  await writeArchive(novel.sourcePath, {
    'META-INF/container.xml': '<container><rootfile full-path="Book/main.opf"/></container>',
    'Book/main.opf': '<package><manifest><item id="ch" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch"/></spine></package>',
    'Book/chapter.xhtml': '<html><body><p id="intro">开篇 <em>正文</em></p><img src="art.svg"/><a href="#intro">回到开头</a>' +
      '<input autofocus/><form action="unused"><button>备注</button></form><img src="urn:fixture:cover" onload=""/>' +
      '<img/onerror="" alt="A &quot;quoted&quot; title"/><a href="javascript:">注</a><img src="data:text/plain,fixture"/>' +
      '<object></object><iframe></iframe><embed/>' +
      '<script type="application/json">{}</script></body></html>',
    'Book/art.svg': svg,
    'Book/unreadable.txt': '',
    '-unused.png': png,
    'Book/figure*.png': png,
  });
  const longTitle = '文'.repeat(200);
  async function persist(seriesId, title, resources, options = {}) {
    const series = await store.writeSeriesBundle({ seriesId, title, category: 'comic', hasVolumes: true, ...options.series },
      resources, { bangumi: options.bangumi || {}, volumeDetails: options.volumeDetails || {},
        translations: options.translations || [] });
    await store.upsertSeriesIndexes(series, resources);
    await fs.writeFile(path.join(store.seriesStorageDir(seriesId), 'custom_cover.png'), png);
  }
  const visibleSummary = '北区可读简介';
  const hiddenSummary = '南区本地简介';
  await persist(shared, '星.图', [visible, hidden], {
    series: { category: 'novel' },
    volumeDetails: {
      71: { resourceIds: [hidden.resourceId, visible.resourceId], summary: hiddenSummary },
      private: { resourceIds: [hidden.resourceId], nameCn: hidden.originalTitle },
    },
    translations: [{ resourceId: hidden.resourceId, sourceText: hiddenSummary, translatedText: hiddenSummary }],
    bangumi: {
      volumeMatches: [hidden, visible].map(r => ({
        resourceId: r.resourceId, originalTitle: r.originalTitle, matched: true, subjectId: 71,
        localSummary: { summary: r === hidden ? hiddenSummary : visibleSummary },
      })),
      pendingResourceIds: [hidden.resourceId, visible.resourceId],
      resourceFingerprints: { [hidden.resourceId]: 'hidden', [visible.resourceId]: 'visible' },
    },
  });
  await persist(other, '星河.图', [novel, comic], { series: { alternateTitles: [longTitle] } });
  const zero = { ...visible, seriesId: 'numbered', resourceId: 'zero', detectedNumber: 0, title: 'Z' };
  const one = { ...zero, resourceId: 'one', detectedNumber: 1, title: 'A' };
  await persist(zero.seriesId, '编号测试', [one, zero]);
  const uncached = { ...visible, seriesId: 'uncached', resourceId: 'uncached-volume' };
  await persist(uncached.seriesId, '无缓存资料', [uncached], {
    bangumi: { volumeMatches: [{ resourceId: uncached.resourceId, matched: true, subjectId: 35 }] },
  });
  return { shared, other, visible, hidden, novel, comic, longTitle, hiddenSummary, visibleSummary, zero, uncached };
}

async function assertAuthAndCovers(request, data, reader, admin) {
  for (const route of ['/api/users', '/API/users', '/api/Users', '/Api/UsErs/']) {
    assert.equal((await request(route)).status, 401, route);
    assert.equal((await request(route, { token: reader })).status, 403, route);
    assert.equal((await request(route, { token: admin })).status, 200, route);
  }
  assert.equal((await request('/api/server')).status, 200);
  const cover = id => '/api/series/' + id + '/custom-cover';
  const allowed = await request(cover(data.shared), { token: reader });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.bytes, png);
  assert.equal((await request(cover(data.other), { token: reader })).status, 404);
  assert.equal((await request(cover(data.other), { token: admin })).status, 200);
}

async function metadataSnapshot(directory) {
  const entries = [];
  for (const name of (await fs.readdir(directory)).sort()) {
    const file = path.join(directory, name);
    const stat = await fs.stat(file, { bigint: true });
    if (stat.isDirectory()) entries.push([name, await metadataSnapshot(file)]);
    else entries.push([name, stat.mtimeNs, crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex')]);
  }
  return entries;
}

async function assertReadOnlyDetail(request, data, reader, otherReader) {
  const paths = require('../lib/runtimePaths');
  const store = require('../lib/metadataStore');
  const access = require('../lib/access');
  const before = await metadataSnapshot(paths.DATA_DIR);
  const detailUrl = '/api/comics/' + data.shared + '/volumes/';
  const response = await request(detailUrl + data.visible.resourceId, { token: reader });
  assert.equal(response.status, 200);
  assert.equal(response.json.resourceId, data.visible.resourceId);
  assert.equal(response.json.pageCount, 1);
  assert.deepEqual(response.json.versions.map(v => v.resourceId), [data.visible.resourceId]);
  const work = await request('/api/comics/' + data.shared, { token: reader });
  assert.equal(work.status, 200);
  assert.equal(work.json.comic.brief, data.visibleSummary);
  assert.equal(response.json.summary, data.visibleSummary);
  for (const result of [work, response]) {
    for (const privateValue of [data.hidden.resourceId, data.hidden.originalTitle, data.hiddenSummary]) {
      assert.ok(!result.bytes.toString().includes(privateValue), 'Hidden volume metadata appeared in a reader response: ' + privateValue);
    }
  }
  assert.equal((await request(detailUrl + data.hidden.resourceId, { token: reader })).status, 404);
  const epub = await request('/api/comics/' + data.other + '/volumes/' + data.novel.resourceId, { token: otherReader });
  assert.equal(epub.status, 200);
  assert.equal(epub.json.subChapters.length, 1);
  const uncached = await request('/api/comics/' + data.uncached.seriesId + '/volumes/' + data.uncached.resourceId, { token: reader });
  assert.equal(uncached.status, 200);
  assert.equal(uncached.json.bangumiSubjectId, 35);
  assert.deepEqual(await metadataSnapshot(paths.DATA_DIR), before, 'Reader detail wrote to the data directory');
  const bundle = await store.readSeriesBundle(data.shared);
  assert.deepEqual(bundle.resources.map(r => r.resourceId).sort(), [data.hidden.resourceId, data.visible.resourceId].sort());
  assert.ok((await store.readLibraryIndexes()).resourceIndex[data.hidden.resourceId]);
  assert.ok(bundle.search.text.includes(data.hidden.originalTitle));
  const scoped = await access.context.run({ role: 'reader', sourceIds: [data.visible.sourceId] }, () => store.readSeriesBundle(data.shared));
  assert.deepEqual(scoped.volumeDetails['71'].resourceIds, [data.visible.resourceId]);
  for (const value of [data.hidden.resourceId, data.hidden.originalTitle, data.hiddenSummary]) {
    assert.ok(!JSON.stringify(scoped).includes(value), 'Scoped bundle contained hidden metadata: ' + value);
  }
}

async function assertArchiveRoutes(request, data, admin, logPath) {
  const epubUrl = '/api/resources/' + data.novel.resourceId + '/epub';
  const get = url => request(url, { token: admin });
  const chapter = await get(epubUrl + '/chapter/0');
  assert.equal(chapter.status, 200, 'EPUB chapter failed');
  const html = chapter.json.html;
  assert.match(html, /开篇/);
  assert.match(html, /<em>正文<\/em>/);
  assert.match(html, /\/api\/resources\/book-epub\/epub\/assets\/Book\/art\.svg/);
  assert.match(html, /href="#intro"/);
  assert.match(html, /alt="A &quot;quoted&quot; title"/);
  assert.doesNotMatch(html, /<(?:input|form|button|script|object|iframe|embed)\b|\bon(?:load|error)=|javascript:|data:text|urn:fixture:cover/i);

  const asset = await get(epubUrl + '/assets/Book/art.svg');
  assert.equal(asset.status, 200);
  assert.equal(asset.bytes.toString(), svg);
  assert.match(asset.headers['content-type'], /^image\/svg\+xml\b/);
  assert.match(asset.headers['content-security-policy'] || '', /\bsandbox\b/i);
  assert.match(asset.headers['content-security-policy'] || '', /(?:default|script)-src 'none'/i);
  assert.equal(asset.headers['x-content-type-options'], 'nosniff');
  const page = await get('/api/resources/' + data.comic.resourceId + '/page/1');
  assert.equal(page.status, 200);
  assert.deepEqual(page.bytes, png);
  const calls = async () => (await fs.readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const reads = (await calls()).filter(args => args.includes('-xOf'));
  for (const member of ['META-INF/container.xml', 'Book/chapter.xhtml', 'Book/art.svg', 'page.png']) {
    assert.ok(reads.some(args => args.at(-2) === '--' && args.at(-1) === member), member);
  }
  const errors = [];
  for (const member of ['Book/missing.png', '-unused.png', 'Book/figure*.png']) {
    const result = await get(epubUrl + '/assets/' + member);
    assert.equal(result.status, 404);
    errors.push(result.json.error);
  }
  assert.equal(new Set(errors).size, 1, 'Asset errors must use the same public message');
  assert.ok(errors[0] && !/[\\/]|bsdtar|ENOENT|missing\.png|unused\.png|figure/i.test(errors[0]));
  assert.deepEqual((await calls()).filter(args => args.includes('-xOf')), reads, 'Rejected names reached the archive extraction command');
  const failed = await get(epubUrl + '/assets/Book/unreadable.txt');
  assert.equal(failed.status, 404);
  assert.equal(failed.json.error, errors[0]);
  const document = await get(epubUrl + '/assets/Book/chapter.xhtml');
  assert.equal(document.status, 200);
  assert.equal(document.headers['content-security-policy'], asset.headers['content-security-policy']);
  assert.equal(document.headers['x-content-type-options'], 'nosniff');
}

async function assertArchiveTypes(root, comic, request, admin) {
  const { assertSafeArchive, safeArchivePath } = require('../lib/utils');
  const listing = path.join(root, 'listing.json');
  const command = path.join(root, 'bin', 'bsdtar');
  for (const type of ['-', 'd', 'l', 'h']) {
    await fs.writeFile(listing, JSON.stringify([{ name: 'sample', type }]));
    if (type === '-' || type === 'd') await assertSafeArchive(command, listing);
    else await assert.rejects(assertSafeArchive(command, listing), 'Archive link type ' + type);
  }
  // Both ends of each link are test files inside the same disposable directory.
  const cache = path.join(root, 'cache-check');
  await fs.mkdir(cache);
  const document = path.join(cache, 'document');
  await fs.writeFile(document, 'fixture');
  for (const createLink of [fs.symlink, fs.link]) {
    const marker = path.join(cache, '.complete');
    await createLink(document, marker);
    await assert.rejects(safeArchivePath(cache, '.complete', { allowMissing: true }));
    await fs.unlink(marker);
  }
  assert.equal(await fs.readFile(document, 'utf8'), 'fixture');

  const page = { name: 'page.png', content: png.toString('base64'), fullOnly: true };
  const refresh = () => request('/api/resources/' + comic.resourceId + '/page/1?refresh=1', { token: admin });
  const tarLog = process.env.READDECK_TEST_TAR_LOG;
  const logLength = (await fs.readFile(tarLog, 'utf8')).length;
  await fs.writeFile(comic.sourcePath, JSON.stringify([page, { name: 'note', type: 'l' }]));
  assert.notEqual((await refresh()).status, 200);
  const log = (await fs.readFile(tarLog, 'utf8')).slice(logLength);
  assert.ok(log.includes('"-tvf"') && !log.includes('"-xf"'), 'Link listing must stop full extraction');

  const marker = { name: '.complete', content: Buffer.from('fixture marker').toString('base64') };
  await fs.writeFile(comic.sourcePath, JSON.stringify([page, marker]));
  const attemptedOverwrites = [];
  const originalWrite = fs.writeFile;
  const writes = mock.method(fs, 'writeFile', async (file, bytes, options) => {
    if (path.basename(file) === marker.name && !options?.flag?.includes('x') &&
        await fs.readFile(file, 'utf8').catch(() => '') === 'fixture marker') attemptedOverwrites.push(file);
    return originalWrite(file, bytes, options);
  });
  try {
    const result = await refresh();
    if (result.status === 200) assert.deepEqual(result.bytes, png);
    assert.deepEqual(attemptedOverwrites, [], 'A completion marker overwrote a fixture member');
  } finally {
    writes.mock.restore();
  }
}

async function assertExtractionLimits(root) {
  const { extractBoundedArchive } = require('../lib/epubProvider');
  const command = path.join(root, 'bin', 'bsdtar');
  const archive = path.join(root, 'sized-members.json');
  const limits = { maxEntries: 2, maxEntryBytes: 5, maxTotalBytes: 8 };
  const entry = (name, bytes, declaredBytes = bytes) => ({
    name, declaredBytes, content: Buffer.alloc(bytes, 1).toString('base64'),
  });
  const cases = [
    { label: 'valid', members: [entry('page.png', 4), entry('.complete', 4)], valid: true },
    { label: 'declared-count', members: [entry('a', 0), entry('b', 0), entry('c', 0)] },
    { label: 'declared-member', members: [entry('page.png', 1, 6)] },
    { label: 'declared-total', members: [entry('page.png', 1, 5), entry('.complete', 1, 4)] },
    { label: 'actual-count', members: [entry('nested/inner/page.png', 1)], actual: true },
    { label: 'actual-member', members: [entry('page.png', 6, 4)], actual: true },
    { label: 'actual-total', members: [entry('page.png', 5, 4), entry('.complete', 5, 4)], actual: true },
  ];
  for (const { label, members, valid, actual } of cases) {
    const target = path.join(require('../lib/runtimePaths').READER_CACHE_DIR, 'limits-' + label);
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(archive, JSON.stringify(members));
    const offset = (await fs.stat(process.env.READDECK_TEST_TAR_LOG)).size;
    const extraction = extractBoundedArchive(command, archive, target, limits);
    if (valid) {
      await extraction;
      assert.equal((await fs.stat(path.join(target, 'page.png'))).size, 4);
    } else {
      await assert.rejects(extraction, { message: '压缩包包含不安全或超限的条目' });
      await assert.rejects(fs.stat(target), { code: 'ENOENT' });
    }
    const log = (await fs.readFile(process.env.READDECK_TEST_TAR_LOG)).subarray(offset).toString();
    if (!valid && !actual) assert.ok(!log.includes('"-xf"'), 'Declared limit must be checked before extraction: ' + label);
  }
}

async function assertRealEpub(data) {
  const JSZip = require('../public/vendor/jszip.min.js');
  const { getEpubManifest, getEpubChapter, getEpubAssetFile, getCompatibleEpubFile } = require('../lib/epubProvider');
  const { READER_CACHE_DIR } = require('../lib/runtimePaths');
  const input = { ...data.novel, resourceId: 'punctuation', relativePath: 'book/literal.epub',
    sourcePath: path.join(path.dirname(data.novel.sourcePath), 'literal.epub') };
  const chapterName = '[1]+chapter.xhtml';
  const artName = '[2]+art.svg';
  const ncx = '<ncx><navMap><navPoint id="empty"><navLabel><text>empty</text></navLabel></navPoint>' +
    '<navPoint id="chapter"><navLabel><text>start</text></navLabel><content src="' + chapterName + '"/></navPoint></navMap></ncx>';
  async function edition(label) {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml', '<container><rootfile full-path="Book/main.opf"/></container>');
    zip.file('Book/main.opf', '<package><metadata><dc:title>' + label + '</dc:title></metadata><manifest>' +
      '<item id="start" href="' + chapterName + '" media-type="application/xhtml+xml"/>' +
      '<item id="toc" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
      '</manifest><spine toc="toc"><itemref idref="start"/></spine></package>');
    zip.file('Book/toc.ncx', ncx);
    zip.file('Book/' + chapterName, '<html><body><p>' + label + '</p><img src="' + artName + '"/></body></html>');
    zip.file('Book/1+chapter.xhtml', '<html><body><p>different member</p></body></html>');
    zip.file('Book/' + artName, svg);
    zip.file('Book/2+art.svg', '<svg/>');
    await fs.writeFile(input.sourcePath, await zip.generateAsync({ type: 'nodebuffer' }));
  }
  await edition('First Edition');
  const before = await fs.readdir(READER_CACHE_DIR);
  const manifest = await getEpubManifest(input);
  assert.equal(manifest.chapters[0].href, 'Book/' + chapterName);
  const created = (await fs.readdir(READER_CACHE_DIR)).filter(name => !before.includes(name));
  assert.equal(created.length, 1);
  const oldDir = path.join(READER_CACHE_DIR, created[0], 'compatible');
  await fs.mkdir(oldDir);
  await fs.writeFile(path.join(oldDir, 'book.epub'), 'obsolete fixture cache');
  const chapter = await getEpubChapter(input, 0);
  assert.match(chapter.html, /First Edition/);
  assert.doesNotMatch(chapter.html, /different member/);
  assert.equal(await fs.readFile(await getEpubAssetFile(input, 'Book/' + artName), 'utf8'), svg);
  const result = await getCompatibleEpubFile(input);
  const zipped = await fs.readFile(result);
  assert.equal(zipped.readUInt32LE(0), 0x04034b50);
  assert.equal(zipped.subarray(30, 30 + zipped.readUInt16LE(26)).toString(), 'mimetype');
  assert.equal(zipped.readUInt16LE(8), 0, 'First member uses ZIP STORE');
  const output = await JSZip.loadAsync(zipped);
  assert.equal(await output.file('mimetype').async('string'), 'application/epub+zip');
  assert.doesNotMatch(await output.file('Book/toc.ncx').async('string'), /id="empty"/);
  assert.match(await output.file('Book/' + chapterName).async('string'), /First Edition/);
  await edition('Second Edition with a longer title');
  const fresh = await getEpubManifest(input);
  assert.equal(fresh.title, 'Second Edition with a longer title');
  const freshFile = await getCompatibleEpubFile(input);
  const freshBook = await JSZip.loadAsync(await fs.readFile(freshFile));
  assert.match(await freshBook.file('Book/' + chapterName).async('string'), /Second Edition/);
}

async function assertVolumeZero(request, data, reader) {
  const url = '/api/comics/' + data.zero.seriesId;
  const book = await request(url, { token: reader });
  const volume = await request(url + '/volumes/' + data.zero.resourceId, { token: reader });
  assert.equal(book.status, 200);
  assert.equal(volume.status, 200);
  assert.equal(volume.json.order, 0);
  const ordered = [0, 1];
  assert.deepEqual(book.json.localVolumes.map(v => v.order), ordered);
  assert.deepEqual(book.json.bookSections.flatMap(s => s.items.map(v => v.order)), ordered);
  assert.deepEqual(book.json.groups.volumes.map(v => v.order), ordered);
}

async function assertPageCountRevision(data) {
  const store = require('../lib/metadataStore');
  const { validateResource } = require('../lib/resourcePaths');
  const series = { seriesId: 'page-count', title: '页数测试', category: 'comic' };
  const resource = { ...data.hidden, seriesId: series.seriesId, resourceId: 'page-count-image',
    sourcePath: path.join(path.dirname(data.hidden.sourcePath), 'recount.png'), relativePath: 'book/recount.png',
    fileHash: 'old-index-fingerprint', readable: false, readError: '旧读取错误' };
  await fs.writeFile(resource.sourcePath, png);
  const persist = async next => {
    const saved = await store.writeSeriesBundle(series, [next]);
    await store.upsertSeriesIndexes(saved, [next]);
  };
  const assertStored = async expected => {
    assert.deepEqual((await store.readSeriesBundle(series.seriesId)).resources, [expected]);
    assert.deepEqual((await store.readLibraryIndexes()).resourceIndex[resource.resourceId], expected);
  };
  await persist(resource);
  const { sourceRevision } = await validateResource(resource);
  const updated = { ...resource, fileHash: 'fresh-index-fingerprint' };
  await persist(updated);
  const oldProbe = { ...resource, pageCount: 5, readable: true, readError: '' };
  assert.equal(await store.updateResourcePageCount(series.seriesId, oldProbe, sourceRevision), null);
  await assertStored(updated);
  await fs.appendFile(resource.sourcePath, Buffer.from([0]));
  const newProbe = { ...updated, pageCount: 1, readable: true, readError: '' };
  assert.equal(await store.updateResourcePageCount(series.seriesId, newProbe, sourceRevision), null);
  await assertStored(updated);
  const fresh = await validateResource(updated);
  await store.updateResourcePageCount(series.seriesId, newProbe, fresh.sourceRevision);
  await assertStored(newProbe);
}

async function assertLegacyImages(request, data, reader, admin) {
  const base = '/api/comics/' + data.shared + '/group/chapter';
  const get = url => request(url, { token: reader });
  const list = await get(base + '/images');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.images, ['page.png']);
  assert.deepEqual((await get(base + '/image/page.png')).bytes, png);
  for (const url of [base + '/image/notes.txt', base + '/image/part%2Fpage.png',
    '/api/comics/' + data.shared + '/group%2Fchapter/part/image/page.png',
    '/api/comics/' + data.shared + '/group/chapter%2Fpart/images']) {
    assert.ok([400, 404].includes((await get(url)).status), 'Invalid legacy image path: ' + url);
  }
  for (const url of [base + '/image/notes.txt', base + '/image/part%2Fpage.png',
    '/api/comics/' + data.shared + '/group/chapter%2Fpart']) {
    assert.ok([400, 404].includes((await request(url, { method: 'DELETE', token: admin })).status));
  }
  assert.deepEqual((await get(base + '/image/page.png')).bytes, png);
}

async function assertSearchAndAuthors(request, data, admin) {
  for (const route of ['/api/comics/search', '/api/library/search']) {
    const get = query => request(route + '?' + query, { token: admin });
    const normal = await get('q=' + encodeURIComponent('星.图'));
    assert.equal(normal.status, 200);
    assert.deepEqual(normal.json.map(row => row.id), [data.shared, data.other]);
    for (const query of ['q=one&q=two', 'q%5Btitle%5D=one']) {
      const response = await get(query);
      assert.ok(response.status === 400 || (response.status === 200 && Array.isArray(response.json) && !response.json.length));
    }
    const over = await get('q=' + encodeURIComponent(data.longTitle + '尾'));
    assert.ok(over.status === 400 || (over.status === 200 && over.json.some(row => row.id === data.other)),
      'Search must reject or truncate a query over 200 characters');
  }
  const authors = ['甲', '乙', '丙'];
  const saved = await request('/api/comics/' + data.shared + '/metadata', {
    token: admin, method: 'PUT', body: { author: authors.join('、') },
  });
  assert.equal(saved.status, 200);
  assert.deepEqual((await require('../lib/metadataStore').readSeriesBundle(data.shared)).series.authors, authors);
}

async function assertAccountChanges(request, admin, sources, user) {
  const settings = require('../lib/settingsStore');
  const users = require('../lib/userStore');
  const auth = require('../lib/auth');
  const [a, b] = sources;
  const reader = await users.save(user.id, { sourceIds: [a.id, b.id] });
  const previousToken = auth.createToken(users.get(reader.id));
  const access = require('../lib/access');
  // Keep an authorization context that predates the settings changes.
  const canReadB = () => access.context.run(reader, () => access.canRead({ sourceId: b.id }));
  assert.equal(canReadB(), true);
  async function updateSources(sources) {
    const update = settings.snapshot();
    update.sources = sources;
    await settings.save(update);
  }
  await updateSources([a, { ...b, enabled: false }]);
  assert.equal(canReadB(), false);
  await updateSources([a, b]);
  const file = path.join(require('../lib/runtimePaths').CONFIG_DIR, 'users.json');
  const storedIds = async () => JSON.parse(await fs.readFile(file, 'utf8')).users.find(record => record.id === reader.id).sourceIds;
  const sync = require('node:fs');
  const rename = sync.renameSync;
  const failedWrite = mock.method(sync, 'renameSync', (from, to) => {
    if (to === file) throw Object.assign(new Error('Fixture storage unavailable'), { code: 'EIO' });
    return rename(from, to);
  });
  try {
    await updateSources([a]);
    assert.equal(canReadB(), false);
    assert.deepEqual(users.get(reader.id).sourceIds, [a.id]);
    assert.equal(auth.verifyToken(previousToken), null);
    assert.ok((await storedIds()).includes(b.id), 'Failed write must remain observable in the fixture');
  } finally {
    failedWrite.mock.restore();
  }
  assert.deepEqual(users.get(reader.id).sourceIds, [a.id]);
  assert.deepEqual(await storedIds(), [a.id], 'A later user read must retry grant cleanup');
  assert.equal(auth.verifyToken(previousToken), null);
  const edit = body => request('/api/users/' + reader.id, { token: admin, method: 'PUT', body });
  assert.equal((await edit({ username: 'updated-reader' })).status, 200);
  assert.equal((await edit({ sourceIds: [b.id] })).status, 400);
  assert.deepEqual(users.get(reader.id).sourceIds, [a.id]);

  const legacy = JSON.parse(await fs.readFile(file, 'utf8'));
  legacy.users.find(record => record.id === reader.id).sourceIds.push(b.id);
  await fs.writeFile(file, JSON.stringify(legacy));
  assert.equal((await users.save(reader.id, { enabled: false })).enabled, false);
  assert.deepEqual(users.get(reader.id).sourceIds, [a.id]);
  assert.deepEqual(await storedIds(), [a.id], 'A later user update must prune stale persisted grants');
}

async function assertDownloadFailures(request, data, user, reader) {
  const { initialize } = require('../lib/downloads');
  const cache = path.join(require('../lib/runtimePaths').CACHE_DIR, 'downloads');
  const errorText = '下载包生成失败，请重试';
  const legacy = { id: crypto.randomUUID(), userId: user.id, sourceId: data.visible.sourceId,
    seriesId: data.shared, resourceId: data.visible.resourceId, title: '旧任务', createdAt: new Date().toISOString(),
    state: 'failed', error: 'ENOENT: ' + data.visible.sourcePath };
  const legacyDir = path.join(cache, legacy.id);
  await fs.mkdir(legacyDir, { recursive: true });
  await fs.writeFile(path.join(legacyDir, 'job.json'), JSON.stringify(legacy));
  await initialize();
  const getJob = id => request('/api/downloads/' + id, { token: reader });
  const previous = await getJob(legacy.id);
  assert.equal(previous.status, 200);
  assert.equal(previous.json.error, errorText);
  // The archive stub does not implement download packaging. The builder therefore fails locally.
  const created = await request('/api/downloads', { token: reader, method: 'POST', body: { resourceId: data.visible.resourceId } });
  assert.equal(created.status, 202);
  const deadline = Date.now() + 5000;
  let job;
  do {
    job = (await getJob(created.json.id)).json;
    if (job.state === 'failed') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.equal(job.state, 'failed');
  assert.equal(job.error, errorText);
  const listed = await request('/api/downloads', { token: reader });
  for (const id of [legacy.id, created.json.id]) {
    assert.equal(listed.json.find(item => item.id === id)?.error, errorText);
  }
}

async function assertCommandLimits(root) {
  const { streamCommandToFile } = require('../lib/utils');
  const target = path.join(root, 'command-output');
  const write = (program, options) => streamCommandToFile(process.execPath, ['-e', program], target, options);
  await write("process.stdout.write('ok')");
  await assert.rejects(write("process.stdout.write('large')", { maxOutputBytes: 2 }), /limit/);
  await assert.rejects(write('setTimeout(() => {}, 10000)', { timeout: 50 }), /timed out/);
  await assert.rejects(write("process.stderr.write('abcdefghijk'); process.exitCode = 1", { maxStderrBytes: 4 }),
    error => error.message.endsWith('abcd'));
  assert.equal(await fs.readFile(target, 'utf8'), 'ok');
  assert.deepEqual((await fs.readdir(root)).filter(name => name.startsWith('command-output')), ['command-output']);
}

async function main(root) {
  const dataRoot = path.join(root, 'data');
  process.env.DATA_DIR = dataRoot;
  process.env.READDECK_TEST_TAR_LOG = path.join(root, 'tar.log');
  await fs.writeFile(process.env.READDECK_TEST_TAR_LOG, '');
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'bsdtar'), '#!/usr/bin/env node\n(' + archiveCommandFixture.toString() + ')();\n', { mode: 0o700 });
  const realPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + realPath;
  const sources = ['north', 'south'].map(id => fixtureSource(path.join(root, id), { id }));
  prepareSettings({ dataRoot, sources });
  const settings = require('../lib/settingsStore');
  const users = require('../lib/userStore');
  const auth = require('../lib/auth');
  await settings.initialize();
  users.initialize();
  const data = await seedLibrary(sources);
  const external = mock.fn(async () => { throw new Error('Unexpected external service call'); });
  mock.method(globalThis, 'fetch', external);
  const archive = require('../lib/archiveSource');
  for (const name of ['getApiJson', 'maybeTranslate', 'maybeSimplifyChinese']) mock.method(archive, name, external);
  const app = require('../server');
  const request = (url, options) => requestApp(app, root, url, options);
  const admin = auth.createToken(users.get('admin'));
  const password = 'fixture-reader-initial';
  const user = await users.save(null, { username: 'sample-reader', password, sourceIds: [sources[0].id] });
  const initial = auth.createToken(users.get(user.id));
  assert.equal((await request('/API/Verify/', { token: initial })).status, 200);
  assert.equal((await request('/Api/Library', { token: initial })).json.code, 'PASSWORD_CHANGE_REQUIRED');
  const change = value => request('/api/account', { token: initial, method: 'PUT', body: { currentPassword: password, password: value } });
  assert.equal((await change(password)).status, 400);
  assert.equal(users.get(user.id).mustChangePassword, true);
  assert.equal((await change('fixture-reader-updated')).status, 200);
  const reader = auth.createToken(users.get(user.id));
  const otherUser = await users.save(null, { username: 'south-reader', password, sourceIds: [sources[1].id] });
  await users.updateAccount(otherUser.id, { currentPassword: password, password: 'fixture-south-updated' });
  const otherReader = auth.createToken(users.get(otherUser.id));
  await assertAuthAndCovers(request, data, reader, admin);
  await assertReadOnlyDetail(request, data, reader, otherReader);
  await assertVolumeZero(request, data, reader);
  assert.equal(external.mock.callCount(), 0, 'Reader detail must use local metadata only');
  await fs.writeFile(data.hidden.sourcePath, 'fixture text in place of an image');
  const invalidPage = await request('/api/resources/' + data.hidden.resourceId + '/page/1', { token: otherReader });
  assert.equal(invalidPage.status, 404);
  assert.equal(invalidPage.json.error, 'Page not found');
  await assertArchiveRoutes(request, data, admin, process.env.READDECK_TEST_TAR_LOG);
  const volume = await request('/api/comics/' + data.other + '/volumes/' + data.comic.resourceId, { token: admin });
  assert.equal(volume.status, 200);
  const { readSeriesBundle, readLibraryIndexes } = require('../lib/metadataStore');
  const resources = (await readSeriesBundle(data.other)).resources;
  assert.deepEqual(resources.find(r => r.resourceId === data.novel.resourceId), data.novel);
  assert.deepEqual(resources.find(r => r.resourceId === data.comic.resourceId), { ...data.comic, pageCount: 1, readError: '' });
  assert.equal((await readLibraryIndexes()).resourceIndex[data.comic.resourceId].pageCount, 1);
  await assertArchiveTypes(root, data.comic, request, admin);
  await assertExtractionLimits(root);
  const mockPath = process.env.PATH;
  process.env.PATH = realPath;
  try { await assertRealEpub(data); } finally { process.env.PATH = mockPath; }
  await assertPageCountRevision(data);
  await assertLegacyImages(request, data, reader, admin);
  await assertSearchAndAuthors(request, data, admin);
  await assertDownloadFailures(request, data, user, reader);
  await assertAccountChanges(request, admin, sources, user);
  await assertCommandLimits(root);
}

(async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'readdeck-security-')));
  try {
    await main(root);
    console.log('Security hardening regression tests passed');
  } finally {
    mock.restoreAll();
    await fs.rm(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
