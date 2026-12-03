const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { Writable } = require('node:stream');
const { setTimeout: delay, setImmediate: nextTurn } = require('node:timers/promises');
const { execFileSync } = require('node:child_process');
const { prepareSettings, fixtureSource } = require('./settings-fixture');

let root, library, otherLibrary, archive, storage, settings;
let observeScrapeLock;
before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'readdeck-scan-queue-'));
  library = path.join(root, 'library');
  otherLibrary = path.join(root, 'other-library');
  await Promise.all([fsp.mkdir(library), fsp.mkdir(otherLibrary)]);
  process.env.DATA_DIR = path.join(root, 'data');
  prepareSettings({ dataRoot: process.env.DATA_DIR, sources: [
    fixtureSource(library, { watch: true, autoScrape: true }),
    fixtureSource(otherLibrary, { id: 'other', watch: true }),
  ] });
  storage = require('../lib/metadataStore');
  // Observe when the scraper requests the real lock. Fixture writers use the original entry point.
  const lock = storage.withSeriesOperation;
  try {
    storage.withSeriesOperation = (id, operation) => {
      observeScrapeLock?.(id);
      return lock(id, operation);
    };
    archive = require('../lib/archiveSource');
  } finally { storage.withSeriesOperation = lock; }
  settings = require('../lib/settingsStore');
});
after(async () => {
  if (root) await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

async function until(check, message) {
  const start = Date.now();
  while (!await check()) {
    if (Date.now() - start > 4000) throw Error(message);
    await delay(5);
  }
}

test('H6 validates every redirect and atomically replaces complete downloads', { timeout: 8000 }, async t => {
  const dir = path.join(root, 'downloads');
  await fsp.mkdir(dir);
  const file = path.join(dir, 'archive.zip');
  await fsp.writeFile(file, 'original');
  const start = 'https://github.com/bangumi/archive';
  const cdn = 'https://release-assets.githubusercontent.com/file';
  const requests = [];
  let reply;
  t.mock.method(global, 'fetch', async (url, options) => {
    requests.push(String(url));
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect, 'manual');
    return reply(String(url), options);
  });
  const redirect = location => new Response(null, { status: 302, headers: { location } });
  for (const bad of ['http://github.com/data', 'https://github.com.invalid/data', 'https://fakegithubusercontent.com/data']) {
    requests.length = 0;
    await assert.rejects(archive.download(bad, file));
    assert.deepEqual(requests, []);
    reply = () => redirect(bad);
    await assert.rejects(archive.download(start, file));
    assert.deepEqual(requests, [start]);
  }

  let remaining = 6;
  reply = () => remaining-- ? redirect('/next') : new Response('complete');
  requests.length = 0;
  await assert.rejects(archive.download(start, file));
  assert.equal(requests.length, 6, 'at most five redirects may be followed');
  assert.equal(await fsp.readFile(file, 'utf8'), 'original');
  assert.deepEqual(await fsp.readdir(dir), ['archive.zip']);

  // Two transfers to the same destination can overlap, including a failed transfer.
  const bodies = [];
  const redirects = new Map([
    [start, '../download'],
    ['https://github.com/download', 'https://api.github.com/assets/1'],
    ['https://api.github.com/assets/1', 'https://objects.githubusercontent.com/archive'],
    ['https://objects.githubusercontent.com/archive', 'https://raw.githubusercontent.com/archive'],
    ['https://raw.githubusercontent.com/archive', cdn],
  ]);
  reply = url => {
    if (redirects.has(url)) return redirect(redirects.get(url));
    assert.equal(url, cdn);
    return new Response(new ReadableStream({ start(controller) {
      bodies.push(controller);
      controller.enqueue(Buffer.from('partial'));
    } }));
  };
  const good = archive.download(start, file);
  await until(() => bodies.length === 1, 'first overlapping transfer did not start');
  const broken = assert.rejects(archive.download(start, file), /connection lost/);
  await until(() => bodies.length === 2, 'second overlapping transfer did not start');
  const temps = (await fsp.readdir(dir)).filter(name => name.endsWith('.tmp'));
  assert.equal(temps.length, 2);
  for (const name of temps) assert.match(name, /^archive\.zip\.\d+\.[a-f0-9]{12}\.tmp$/);
  assert.equal(await fsp.readFile(file, 'utf8'), 'original');
  bodies[0].enqueue(Buffer.from('-complete'));
  bodies[0].close();
  await good;
  bodies[1].error(Error('connection lost'));
  await broken;
  assert.equal(await fsp.readFile(file, 'utf8'), 'partial-complete');
  assert.deepEqual(await fsp.readdir(dir), ['archive.zip']);

  const open = fsp.open.bind(fsp);
  const failingOpen = t.mock.method(fsp, 'open', async (...args) => {
    const handle = await open(...args);
    handle.createWriteStream = () => new Writable({
      write(chunk, encoding, callback) { callback(Object.assign(Error('disk full'), { code: 'ENOSPC' })); },
    });
    return handle;
  });
  reply = () => new Response('new bytes');
  await assert.rejects(archive.download(start, file), { code: 'ENOSPC' });
  failingOpen.mock.restore();
  assert.equal(await fsp.readFile(file, 'utf8'), 'partial-complete');
  assert.deepEqual(await fsp.readdir(dir), ['archive.zip']);

  // Expire the production deadlines promptly, including a stalled response body.
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.ok(Number.isSafeInteger(ms) && ms > 0);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    return controller.signal;
  });
  reply = () => new Response(new ReadableStream());
  await assert.rejects(archive.download(start, file), { name: 'AbortError' });
  assert.equal(await fsp.readFile(file, 'utf8'), 'partial-complete');
  assert.deepEqual(await fsp.readdir(dir), ['archive.zip']);
  reply = async (url, { signal }) => {
    assert.ok(url.endsWith('/latest.json'));
    await once(signal, 'abort');
    throw signal.reason;
  };
  await assert.rejects(archive.updateArchiveIfNeeded({ force: true }), { name: 'AbortError' });
});

test('H7 stops reading on early return and propagates callback errors', async t => {
  const file = path.join(root, 'sample.jsonlines');
  await fsp.writeFile(file, 'broken JSON\n' + '{"id":1}\n'.repeat(50000));
  const create = fs.createReadStream;
  let input, closed;
  t.mock.method(fs, 'createReadStream', (...args) => {
    input = create(...args);
    closed = once(input, 'close');
    return input;
  });
  let visits = 0;
  await archive.streamJsonLines(file, item => { assert.equal(item.id, 1); visits++; return false; });
  assert.equal(visits, 1);
  assert.ok(input.destroyed, 'stream destruction must start before the function returns');
  await closed;
  assert.equal(input.fd, null);
  const failure = Error('consumer failed');
  await assert.rejects(archive.streamJsonLines(file, async () => { throw failure; }), e => e === failure);
  assert.ok(input.destroyed);
  await closed;
});

test('H8 recognizes complete English chapter and volume markers', () => {
  const { parseName } = require('../lib/nameParser');
  for (const [name, title, type, number] of [
    ['Bleach 01.cbz', 'Bleach', 'volume', 1], ['One Punch 05.cbz', 'One Punch', 'volume', 5],
    ['Witch 02.epub', 'Witch', 'volume', 2], ['March 03.cbz', 'March', 'volume', 3],
    ['Bleach Vol.01.cbz', 'Bleach', 'volume', 1], ['作品 Ch.01', '作品', 'chapter', 1],
    ['作品 第01话', '作品', 'chapter', 1], ['作品 第01卷', '作品', 'volume', 1],
    ['作品 第零卷', '作品', 'volume', 0], ['作品 第0卷', '作品', 'volume', 0],
  ]) {
    const parsed = parseName(name);
    assert.deepEqual([parsed.title, parsed.detectedNumberType, parsed.detectedNumber, parsed.detectedNumberEnd],
      [title, type, number, number], name);
    if (type === 'volume') assert.equal(parsed.chapterRange, null);
  }
  assert.equal(parseName('Ch.01').chapterRange.start, 1);
});

test('H10 missing subject detail leaves all three metadata caches untouched', async t => {
  const descriptor = { title: '找不到详情', author: '测试作者', originalName: '找不到详情 01.cbz', mediaType: 'comic' };
  const cache = require('../lib/metadataCache');
  const { ARCHIVE_DIR } = require('../lib/config');
  await fsp.mkdir(ARCHIVE_DIR, { recursive: true });
  await fsp.writeFile(path.join(ARCHIVE_DIR, 'subject.jsonlines'), '');
  let cancelled = 0;
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal);
    const pathname = new URL(url).pathname;
    if (/^\/v0\/subjects\/987654\/(subjects|persons|characters)$/.test(pathname)) return Response.json([]);
    assert.equal(pathname, '/v0/subjects/987654');
    return new Response(new ReadableStream({ cancel() { cancelled++; } }), { status: 404 });
  });
  for (const force of [false, true]) {
    await assert.rejects(archive.resolveMetadataOnly(descriptor, { subjectId: 987654, force }),
      { code: 'BANGUMI_SUBJECT_UNAVAILABLE' });
    assert.equal(await cache.findDescription(descriptor), null);
    assert.equal(await cache.findDescriptionWork(descriptor), null);
    assert.equal(await cache.find({ title: descriptor.title }, [], { subjectId: 987654 }), null);
  }
  assert.equal(cancelled, 2);
  await fsp.writeFile(path.join(ARCHIVE_DIR, 'subject.jsonlines'), JSON.stringify({
    id: 987654, type: 1, name: '离线详情', name_cn: '离线详情',
  }));
  const recovered = await archive.resolveMetadataOnly(descriptor, { subjectId: 987654 });
  assert.equal(recovered.workTitle, '离线详情');
  assert.equal((await cache.findDescription(descriptor)).subjectId, 987654);
});

test('H9 forced scrape preserves local cover and respects a manual clear in flight', { timeout: 8000 }, async t => {
  const seriesId = 'fixture-cover';
  const cover = path.join(library, 'cover.jpg');
  const resource = n => ({
    resourceId: 'cover-volume-' + n, seriesId, sourceId: 'fixture-source',
    type: 'zip', contentType: 'volume', detectedNumberType: 'volume', originalTitle: 'Vol.' + n,
    title: 'Vol.' + n, sourcePath: path.join(library, '本地书名', 'Vol.' + n + '.cbz'),
    relativePath: '本地书名/Vol.' + n + '.cbz', pageCount: 0, readable: false, readError: 'old error',
  });
  await storage.writeSeriesBundle({ seriesId, title: '本地书名', category: 'comic', cover,
    searchInterpretations: [{ title: '旧版本残留' }] }, [resource(1), resource(2)]);
  let id = 51, onDetail;
  t.mock.method(global, 'fetch', async url => {
    const pathname = new URL(url).pathname;
    if (pathname === '/v0/subjects/' + id) {
      if (onDetail) { const action = onDetail; onDetail = null; await action(); }
      return Response.json({ id, type: 1, name: '离线书名', name_cn: '离线书名', infobox: {}, summary: '' });
    }
    assert.match(pathname, /\/(subjects|persons|characters)$/);
    return Response.json([]);
  });
  await archive.scrapeSeries(seriesId, { subjectId: id, force: true });
  const saved = await storage.readSeriesBundle(seriesId);
  assert.equal(saved.bangumi.subjectId, id);
  assert.equal(saved.series.cover, cover);
  assert.ok(!Object.hasOwn(saved.series, 'searchInterpretations'));
  const uploaded = '/api/series/fixture-cover/custom-cover';
  const editorEntered = Promise.withResolvers(), scrapeQueued = Promise.withResolvers();
  let edit;
  t.after(async () => {
    observeScrapeLock = undefined;
    scrapeQueued.resolve();
    await edit;
  });
  onDetail = () => {
    edit = storage.withSeriesOperation(seriesId, async () => {
      observeScrapeLock = id => { if (id === seriesId) scrapeQueued.resolve(); };
      editorEntered.resolve();
      await scrapeQueued.promise;
      const latest = await storage.readSeriesBundle(seriesId);
      const book = { ...latest.resources[0], pageCount: 347, readable: true, readError: '' };
      await storage.writeSeriesBundle({ ...latest.series, cover: uploaded }, [book, resource(3)]);
    });
    return editorEntered.promise;
  };
  await archive.scrapeSeries(seriesId, { subjectId: id, force: true });
  observeScrapeLock = undefined;
  await edit;
  const edited = await storage.readSeriesBundle(seriesId);
  assert.equal(edited.series.cover, uploaded);
  assert.deepEqual(edited.resources.map(row => row.resourceId), ['cover-volume-1', 'cover-volume-3']);
  for (const row of [edited.resources[0], await storage.getResource('cover-volume-1')]) {
    assert.deepEqual([row.pageCount, row.readable, row.readError], [347, true, '']);
  }
  assert.ok(edited.bangumi.pendingResourceIds.includes('cover-volume-3'));
  assert.equal(await storage.getResource('cover-volume-2'), null);
  id++;
  let cleared;
  onDetail = async () => {
    await archive.fallbackBangumiToLocalMode(seriesId);
    cleared = await storage.readSeriesBundle(seriesId);
    assert.equal(cleared.overrides.bangumiScrapeDisabled, true);
  };
  await archive.scrapeSeries(seriesId, { subjectId: id, force: true });
  assert.ok(cleared);
  assert.deepEqual(await storage.readSeriesBundle(seriesId), cleared);
});

test('H10 a search result without subject details leaves the library entry retryable', async t => {
  const seriesId = 'fixture-retry', id = 73492, title = '等待完整详情的作品';
  const { ARCHIVE_DIR } = require('../lib/config');
  await fsp.mkdir(ARCHIVE_DIR, { recursive: true });
  await fsp.writeFile(path.join(ARCHIVE_DIR, 'subject.jsonlines'), '');
  await storage.writeSeriesBundle({ seriesId, title, category: 'comic' }, []);
  const before = await storage.readSeriesBundle(seriesId);
  const candidate = { id, type: 1, name: title, name_cn: title, platform: '漫画' };
  let available = false, detailRequests = 0;
  t.mock.method(global, 'fetch', async url => {
    const pathname = new URL(url).pathname;
    if (pathname.includes('/search/')) return Response.json({ data: [candidate] });
    if (pathname === '/v0/subjects/' + id) {
      detailRequests++;
      return available ? Response.json({ ...candidate, summary: '已恢复的详情', infobox: {} }) :
        new Response(null, { status: 503 });
    }
    assert.match(pathname, /\/(subjects|persons|characters)$/);
    return Response.json([]);
  });
  await assert.rejects(archive.scrapeSeries(seriesId), { code: 'BANGUMI_SUBJECT_UNAVAILABLE' });
  assert.ok(detailRequests > 0);
  assert.deepEqual(await storage.readSeriesBundle(seriesId), before);
  assert.equal(await require('../lib/metadataCache').find(before.series, [], { subjectId: id }), null);
  available = true;
  assert.equal((await archive.scrapeSeries(seriesId)).bangumi.subjectId, id);
});

test('H11 BOM and malformed legacy metadata coexist with regular books and disk errors remain fatal', async t => {
  const write = async (relative, content) => {
    const file = path.join(library, relative);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, content);
    return file;
  };
  const valid = { comic: { name: '零号卷', groups: { '单行本': [
    { order: 0, chapterTitle: '第零卷' }, { order: -1, chapterTitle: '未编号' },
  ] } } };
  const bom = await write('旧书/元数据.json', '\uFEFF' + JSON.stringify(valid));
  await write('旧书/单行本/0 第零卷/1.jpg', 'fixture');
  await write('旧书/单行本/-1 未编号/1.jpg', 'fixture');
  const invalid = {
    '语法损坏': '{',
    '分组损坏': JSON.stringify({ comic: { groups: { chapters: {} } } }),
    '越界分组': JSON.stringify({ comic: { groups: { '../outside': [] } } }),
  };
  for (const [dir, json] of Object.entries(invalid)) {
    await write(dir + '/元数据.json', json);
    await write(dir + '/Vol.01.cbz', 'fixture');
  }
  await write('旁边的书 第0卷.cbz', 'fixture');
  const warn = t.mock.method(console, 'warn', () => {});
  const { scanLibrary } = require('../lib/scanner');
  const result = await scanLibrary({ fast: true });
  const persisted = (await storage.readLibraryIndexes()).resourceIndex;
  for (const dir of Object.keys(invalid)) {
    const item = result.resourceList.find(row => row.relativePath === dir + '/Vol.01.cbz');
    assert.ok(item && persisted[item.resourceId], dir + ' should commit as a regular directory');
    assert.ok(warn.mock.calls.some(call => call.arguments.join(' ').includes(dir)), 'missing warning for ' + dir);
  }
  const zero = result.resourceList.find(r => r.legacy?.chapterTitle === '第零卷');
  assert.deepEqual([zero.detectedNumber, zero.detectedNumberEnd, zero.volumeNumber], [0, 0, 0]);
  assert.equal(result.resourceList.find(r => r.legacy?.order === -1).volumeNumber, null);
  assert.equal(result.resourceList.find(r => r.relativePath === '旁边的书 第0卷.cbz').volumeNumber, 0);
  const readFile = fsp.readFile.bind(fsp);
  t.mock.method(fsp, 'readFile', (file, ...args) => {
    if (file === bom) throw Object.assign(Error('legacy read failed'), { code: 'EIO' });
    return readFile(file, ...args);
  });
  await assert.rejects(scanLibrary({ fast: true }), { code: 'SCAN_INCOMPLETE' });
  assert.ok((await storage.readLibraryIndexes()).resourceIndex[zero.resourceId]);
});

test('H12 provider settings and credentials become visible together', { timeout: 8000 }, async t => {
  const ai = require('../lib/aiProvider');
  t.mock.method(ai, 'validateSelection', async () => {});
  const initialMetadata = settings.snapshot().metadata;
  const pair = () => ai.connection({}, settings.snapshot(), settings.secrets());
  const savePair = (baseUrl, apiKey) => {
    const draft = settings.snapshot();
    draft.metadata.aiBaseUrl = baseUrl;
    draft.metadata.aiModel = 'fixture-model';
    return settings.save({ ...draft, credentials: { aiApiKey: apiKey } });
  };
  const old = { baseUrl: 'https://first.invalid/v1', apiKey: 'first-fixture-key' };
  const next = { baseUrl: 'https://second.invalid/v1', apiKey: 'second-fixture-key' };
  const rename = fsp.rename.bind(fsp);
  const configDir = path.join(process.env.DATA_DIR, 'config');
  await savePair(old.baseUrl, old.apiKey);
  try {
    for (const failure of ['settings', 'rollback', null]) {
      const atSettingsWrite = Promise.withResolvers(), release = Promise.withResolvers();
      let rollingBack = false;
      const hook = t.mock.method(fsp, 'rename', async (from, to) => {
        if (rollingBack && failure === 'rollback' && to === path.join(configDir, 'secrets.json')) {
          throw Object.assign(Error('rollback write failed'), { code: 'EIO' });
        }
        if (to === path.join(configDir, 'settings.json')) {
          atSettingsWrite.resolve();
          await release.promise;
          if (failure) {
            rollingBack = true;
            throw Object.assign(Error('settings write failed'), { code: 'EIO' });
          }
        }
        return rename(from, to);
      });
      const saving = savePair(next.baseUrl, next.apiKey);
      const outcome = failure ? assert.rejects(saving, { code: 'EIO' }) : saving;
      try {
        await atSettingsWrite.promise;
        assert.equal(JSON.parse(await fsp.readFile(path.join(configDir, 'secrets.json'))).aiApiKey, next.apiKey);
        assert.equal(settings.isApplying(), true);
        assert.deepEqual(pair(), old);
        const detached = settings.secrets();
        detached.account.username = 'changed-in-caller';
        assert.notEqual(settings.secrets().account.username, detached.account.username);
      } finally {
        release.resolve();
        await outcome;
        hook.mock.restore();
      }
      assert.equal(settings.isApplying(), false);
      assert.deepEqual(pair(), failure ? old : next);
      if (failure === 'rollback') {
        // A fresh process sees the old endpoint and the uncommitted provider's credentials file.
        execFileSync(process.execPath, ['-e', `
          const store = require('./lib/settingsStore');
          if (store.secrets().aiApiKey) throw Error('restarted process exposed a key belonging to another provider');
        `], { cwd: path.join(__dirname, '..'), env: process.env });
      }
    }
  } finally {
    await settings.save({ ...settings.snapshot(), metadata: initialMetadata, credentials: { clearAiApiKey: true } });
  }
});

test('H12 account updates and resets publish credentials after the write completes', { timeout: 8000 }, async t => {
  await settings.initialize();
  const rename = fsp.rename.bind(fsp);
  const file = path.join(process.env.DATA_DIR, 'config', 'secrets.json');
  const original = settings.secrets();
  async function observeAccountWrite(operation) {
    const before = settings.secrets().account, written = Promise.withResolvers(), release = Promise.withResolvers();
    const hook = t.mock.method(fsp, 'rename', async (from, to) => {
      await rename(from, to);
      if (to === file) { written.resolve(); await release.promise; }
    });
    const saving = operation();
    try {
      await written.promise;
      assert.deepEqual(settings.secrets().account, before);
    } finally {
      release.resolve();
      await saving;
      hook.mock.restore();
    }
    assert.equal(settings.secrets().account.version, before.version + 1);
    assert.equal(settings.secrets().signingKey, original.signingKey);
  }
  await observeAccountWrite(() => settings.updateAccount({
    currentPassword: 'test-password', username: 'changed-admin', password: 'updated-password',
  }));
  assert.equal(settings.secrets().account.username, 'changed-admin');
  await observeAccountWrite(() => settings.resetAccount());
  assert.equal(settings.secrets().account.mustChangePassword, true);
  await settings.updateAccount({ currentPassword: 'admin', username: original.account.username, password: 'test-password' });
});

test('H12 failed settings saves unlock and wake the queue; manual batch requests run again', async t => {
  await fsp.writeFile(path.join(library, '排队作品 01.cbz'), 'fixture');
  const ai = require('../lib/aiProvider');
  const { promise: validating, resolve: entered } = Promise.withResolvers();
  const { promise: validation, reject: failValidation } = Promise.withResolvers();
  t.mock.method(ai, 'validateSelection', () => { entered(); return validation; });

  const { promise: scrapeGate, resolve: releaseScrape } = Promise.withResolvers();
  const { promise: scraping, resolve: startScrape } = Promise.withResolvers();
  t.mock.method(archive, 'scrapeSeries', async seriesId => {
    if (seriesId === 'missing-detail') throw Object.assign(Error('subject detail unavailable'), { code: 'BANGUMI_SUBJECT_UNAVAILABLE' });
    startScrape();
    await scrapeGate;
    return { series: { seriesId }, resources: [{ originalTitle: 'large resource' }], reused: true };
  });
  const fallback = t.mock.method(archive, 'fallbackBangumiToLocalMode', async () => {
    throw Error('unexpected fallback for missing subject details');
  });
  const queue = require('../lib/taskQueue');
  const reasons = [];
  const off = settings.onChanged(event => reasons.push(event.reason));
  t.after(off);
  const settled = [];
  t.after(settings.onApplySettled(() => settled.push(settings.isApplying())));
  await assert.rejects(settings.save({ revision: -1 }), { status: 409 });
  assert.deepEqual(settled, [false]);
  const draft = settings.snapshot();
  draft.credentials = { aiApiKey: 'fixture-only' };
  const failed = assert.rejects(settings.save(draft), /provider unavailable/);
  await validating;
  assert.equal(settings.isApplying(), true);
  const pending = await queue.enqueueTask('scanLibrary', { fastScan: true });
  await nextTurn();
  assert.equal(pending.status, 'queued');
  failValidation(Error('provider unavailable'));
  await failed;
  assert.equal(settings.isApplying(), false);
  const result = await queue.waitForTask(pending, { timeoutMs: 4000 });
  assert.ok(result.seriesCount > 0 && result.resourceCount > 0);
  assert.equal(result.seriesList, undefined);
  assert.equal(result.resourceList, undefined);
  assert.ok(!reasons.includes('settings_saved'));

  const secretsFile = path.join(process.env.DATA_DIR, 'config', 'secrets.json');
  const read = fs.readFileSync;
  const ioFault = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === secretsFile) throw Object.assign(Error('fixture I/O failure'), { code: 'EIO' });
    return read(file, ...args);
  });
  const autoScan = { automatic: true, fastScan: true };
  const automatic = await queue.enqueueTask('scanLibrary', autoScan);
  await assert.rejects(settings.save(settings.snapshot()), /EIO/);
  assert.equal(settings.isApplying(), false, 'reading the previous credentials must be inside the finally guard');
  await nextTurn();
  assert.equal(automatic.status, 'queued', 'background work waits while credentials remain unreadable');
  assert.ok(!reasons.includes('settings_saved'));
  ioFault.mock.restore();
  // No settings change occurs on repair. The new event merges into the parked task.
  assert.equal((await queue.enqueueTask('scanLibrary', autoScan)).id, automatic.id);
  await queue.waitForTask(automatic, { timeoutMs: 4000 });

  const missing = await queue.enqueueTask('scrapeSeries', { seriesId: 'missing-detail' });
  await assert.rejects(queue.waitForTask(missing), /subject detail unavailable/);
  assert.equal(fallback.mock.callCount(), 0);

  const batch = await queue.enqueueTask('scanAndScrape', { fastScan: true, reason: 'manual' });
  try {
    await scraping;
    assert.equal(batch.progress.scanDone, true);
    const repeat = await queue.enqueueTask('scanAndScrape', { fastScan: true, reason: 'manual' });
    assert.equal(repeat.id, batch.id);
    assert.ok(batch.rerunPayload);
  } finally { releaseScrape(); }
  const summary = await queue.waitForTask(batch, { timeoutMs: 4000 });
  assert.equal(summary.completed, batch.progress.completed);
  assert.ok(!Array.isArray(summary));
  await until(() => queue.snapshot().some(row => row.type === 'scanAndScrape' &&
    row.id > batch.id && row.status === 'success'), 'manual scan did not run again');
});

test('H13 retries watcher creation and runtime errors and bounds each change batch', async t => {
  const { FSWatcher } = await import('chokidar');
  const instances = [];
  t.mock.method(FSWatcher.prototype, 'add', function () {
    instances.push(this);
    if (instances.length === 1) throw Object.assign(Error('watch failed'), { code: 'EIO' });
    return this;
  });
  let recover, flush;
  t.mock.method(global, 'setInterval', (fn, ms) => {
    assert.equal(ms, 30000);
    recover = fn;
    return { unref() {} };
  });
  const setTimer = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 2000) return setTimer(fn, ms, ...args);
    flush = fn;
    return { unref() {} };
  });
  const batches = [];
  let fault;
  const secrets = settings.secrets, snapshot = settings.snapshot;
  const ioError = () => Object.assign(Error('watcher fixture I/O error'), { code: 'EIO' });
  t.mock.method(settings, 'secrets', () => {
    if (fault === 'credentials') throw ioError();
    return secrets();
  });
  t.mock.method(settings, 'snapshot', () => {
    if (fault === 'settings') throw ioError();
    return snapshot();
  });
  const watcher = require('../lib/libraryWatcher').createLibraryWatcher({
    enqueueTask: async (type, payload) => {
      if (fault === 'enqueue') throw ioError();
      batches.push(payload);
    }, invalidate() {},
  });
  const flushBatch = async () => {
    assert.equal(typeof flush, 'function');
    const callback = flush;
    flush = undefined;
    await callback();
  };
  const roots = new Set([library, otherLibrary]);
  try {
    await watcher.rebuild();
    assert.deepEqual(watcher.status().paths, []);
    assert.equal(watcher.status().error, 'EIO');
    await recover();
    await until(() => instances.length === 2 && !watcher.status().error, 'initial watcher was not retried');
    instances[1].emit('error', Object.assign(Error('watch failed again'), { code: 'EIO' }));
    assert.ok(watcher.status().error);
    await recover();
    await until(() => instances.length === 3 && !watcher.status().error, 'runtime watcher error did not recover');
    assert.ok(instances[1].closed);
    instances[1].emit('ready');
    instances[2].emit('change', path.join(library, 'during-inventory.cbz'));
    assert.equal(flush, undefined, 'wait until the replacement watcher has finished its inventory');
    instances[2].emit('ready');
    await flushBatch();
    assert.deepEqual(new Set(batches[0].changedPaths), roots);
    batches.length = 0;
    for (let n = 0; n < 2001; n++) instances[2].emit('add', path.join(library, n + '.cbz'));
    instances[2].emit('change', path.join(otherLibrary, 'last.epub'));
    await flushBatch();
    assert.equal(batches.length, 1);
    assert.deepEqual(new Set(batches[0].sourceIds), new Set(['fixture-source', 'other']));
    assert.deepEqual(new Set(batches[0].changedPaths), new Set([library, otherLibrary]));
    batches.length = 0;
    const nextBook = path.join(library, 'next.cbz');
    instances[2].emit('add', nextBook);
    await flushBatch();
    assert.deepEqual(batches[0].changedPaths, [nextBook]);

    for (const phase of ['event', 'debounce', 'poll', 'enqueue']) {
      const current = instances.at(-1);
      batches.length = 0;
      if (phase === 'poll') {
        fault = 'settings';
        await recover();
      } else {
        if (phase === 'event') fault = 'credentials';
        current.emit('change', nextBook);
        if (phase !== 'event') {
          fault = phase === 'enqueue' ? 'enqueue' : 'credentials';
          await flushBatch();
        }
      }
      assert.equal(watcher.status().error, 'EIO', phase);
      assert.equal(batches.length, 0);
      fault = undefined;
      await recover();
      assert.notEqual(instances.at(-1), current);
      assert.equal(flush, undefined, phase + ' triggered a scan before ready');
      instances.at(-1).emit('ready');
      await flushBatch();
      assert.deepEqual(new Set(batches[0].changedPaths), roots, phase);
    }
  } finally { await watcher.close(); }
});

test('H35 device startup imports current and legacy provider files', async () => {
  const runtime = path.join(root, 'device'), dataRoot = path.join(runtime, 'server-data');
  const seed = prepareSettings({ dataRoot, sources: [] });
  seed.metadata.aiBaseUrl = 'https://api.openai.com/v1';
  seed.metadata.aiModel = '';
  await fsp.writeFile(path.join(dataRoot, 'config/settings.json'), JSON.stringify(seed));
  const keyFile = path.join(runtime, 'synthetic-provider.json');
  const load = async provider => {
    await fsp.writeFile(keyFile, JSON.stringify(provider), { mode: 0o600 });
    // Run the actual entry point up to server startup, with a local model catalogue.
    const output = execFileSync(process.execPath, ['-e', `
      const server = require.resolve('./server.js');
      require.cache[server] = { id: server, filename: server, loaded: true, exports: {} };
      global.fetch = async (url, options) => {
        if (!String(url).endsWith('/models')) throw Error('unexpected provider request');
        const auth = new Headers(options.headers).get('authorization');
        const origin = new URL(url).origin;
        if (auth?.startsWith('Bearer legacy-') && origin !== 'https://api.deepseek.com') {
          throw Error('legacy DeepSeek key sent to another provider');
        }
        console.log('validation-request ' + origin);
        return Response.json({ data: [{ id: 'deepseek-chat' }, { id: 'fixture-model' }] });
      };
      import('./scripts/start-device-server.mjs').catch(error => { console.error(error); process.exitCode = 1; });
    `], { cwd: path.join(__dirname, '..'), env: { ...process.env, READDECK_DEVICE_RUNTIME: runtime,
      READDECK_DEVICE_KEY_FILE: keyFile }, timeout: 10000, encoding: 'utf8' });
    const read = async name => JSON.parse(await fsp.readFile(path.join(dataRoot, 'config', name), 'utf8'));
    return { metadata: (await read('settings.json')).metadata, credentials: await read('secrets.json'),
      validations: output.split('\n').filter(line => line.startsWith('validation-request ')) };
  };
  const legacy = await load({ deepseekApiKey: 'legacy-fixture' });
  assert.equal(legacy.metadata.aiBaseUrl, 'https://api.deepseek.com/v1');
  assert.equal(legacy.metadata.aiModel, 'deepseek-chat');
  assert.equal(legacy.credentials.aiApiKey, 'legacy-fixture');
  assert.deepEqual(legacy.validations, ['validation-request https://api.deepseek.com']);
  await load({ aiModel: 'fixture-model' });
  const rotated = await load({ deepseekApiKey: 'legacy-rotated' });
  assert.equal(rotated.metadata.aiModel, 'fixture-model');
  assert.equal(rotated.credentials.aiApiKey, 'legacy-rotated');
  assert.deepEqual(rotated.validations, ['validation-request https://api.deepseek.com']);
  const current = await load({ aiApiKey: 'new-fixture', bangumiToken: 'bangumi-fixture',
    aiBaseUrl: 'https://provider.invalid/v1', aiModel: 'fixture-model', aiReasoningEffort: 'medium' });
  assert.equal(current.metadata.aiBaseUrl, 'https://provider.invalid/v1');
  assert.equal(current.metadata.aiModel, 'fixture-model');
  assert.equal(current.metadata.aiReasoningEffort, 'medium');
  assert.equal(current.credentials.aiApiKey, 'new-fixture');
  assert.equal(current.credentials.bangumiToken, 'bangumi-fixture');
  const existing = await load({ deepseekApiKey: 'legacy-with-existing-model' });
  assert.equal(existing.metadata.aiBaseUrl, current.metadata.aiBaseUrl);
  assert.equal(existing.metadata.aiModel, current.metadata.aiModel);
  assert.equal(existing.credentials.aiApiKey, current.credentials.aiApiKey);
  assert.equal(existing.credentials.bangumiToken, current.credentials.bangumiToken);
  assert.deepEqual(existing.validations, []);
  const settingsFile = path.join(dataRoot, 'config/settings.json');
  const customDraft = JSON.parse(await fsp.readFile(settingsFile, 'utf8'));
  customDraft.metadata.aiModel = '';
  await fsp.writeFile(settingsFile, JSON.stringify(customDraft));
  const partial = await load({ deepseekApiKey: 'legacy-with-custom-base', bangumiToken: 'new-bangumi-fixture' });
  assert.deepEqual(partial.metadata, customDraft.metadata);
  assert.equal(partial.credentials.aiApiKey, current.credentials.aiApiKey);
  assert.equal(partial.credentials.bangumiToken, 'new-bangumi-fixture');
  assert.deepEqual(partial.validations, []);
});
