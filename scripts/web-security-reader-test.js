const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { app } = require('../public/app');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) { names.forEach(n => set.add(n)); },
    remove(...names) { names.forEach(n => set.delete(n)); },
    toggle(name, force) {
      if (force === true) set.add(name);
      else if (force === false) set.delete(name);
      else if (set.has(name)) set.delete(name);
      else set.add(name);
      return set.has(name);
    },
    contains(name) { return set.has(name); },
  };
}

function createElement(id = '', options = {}) {
  const listeners = new Map();
  const children = [];
  const el = {
    id,
    tagName: (options.tagName || 'DIV').toUpperCase(),
    style: { display: options.display || '', transform: '', opacity: '', direction: '', cssText: '', setProperty() {}, removeProperty() {} },
    classList: createClassList(options.classes || []),
    dataset: {},
    value: '',
    textContent: '',
    innerHTML: '',
    src: '',
    href: '',
    max: 1,
    min: 1,
    step: 1,
    disabled: false,
    hidden: false,
    children,
    isConnected: true,
    clientWidth: options.width || 800,
    clientHeight: options.height || 600,
    offsetWidth: options.width || 800,
    offsetHeight: options.height || 600,
    getBoundingClientRect() {
      return { width: this.clientWidth, height: this.clientHeight, left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight };
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(type, event = {}) {
      const list = [...(listeners.get(type) || [])];
      for (const fn of list) fn(event);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
    appendChild(child) {
      children.push(child);
      child.parentElement = this;
      child.isConnected = true;
      return child;
    },
    insertBefore(child, ref) {
      const existing = children.indexOf(child);
      if (existing >= 0) children.splice(existing, 1);
      const refIdx = children.indexOf(ref);
      if (refIdx >= 0) children.splice(refIdx, 0, child);
      else children.push(child);
      return child;
    },
    remove() {
      this.isConnected = false;
      this.removed = true;
      if (this.parentElement?.children) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
    },
    removeAttribute(name) { if (name === 'id') this.id = ''; },
    setAttribute(name, val) { this[name] = String(val); },
    querySelector(sel) {
      if (sel === '#epub-viewer') return children.find(c => c.id === 'epub-viewer') || null;
      if (sel === '.image-container') return children.find(c => c.classList?.contains('image-container')) || null;
      return null;
    },
    querySelectorAll() { return []; },
    closest() { return null; },
  };
  return el;
}

function snapshotApp() {
  const descriptors = Object.getOwnPropertyDescriptors(app);
  const stateClone = { ...app.state };
  return () => {
    app.stopTaskPolling();
    app.disconnectRealtimeEvents();
    app.cancelPendingReaderProgress();
    if (app._novelResizeTimer) { clearTimeout(app._novelResizeTimer); app._novelResizeTimer = null; }
    app._cleanupActiveEpubPageMap?.();
    for (const key of Object.keys(app)) {
      if (!Object.hasOwn(descriptors, key)) delete app[key];
    }
    Object.defineProperties(app, descriptors);
    app.state = stateClone;
  };
}

function withGlobals(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: overrides[key] });
  }
  const restore = () => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete globalThis[key];
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

async function testC4AndL4XssAndAttrEscaping() {
  const restoreApp = snapshotApp();
  try {
    // 1. escapeHtml explicitly escapes &, <, >, ", '
    const payload = `<img src=x onerror="alert('1')">&`;
    const escaped = app.escapeHtml(payload);
    assert.equal(escaped, '&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;');
    assert.equal(app.escapeHtmlAttr("JoJo's \"Bizarre\""), 'JoJo&#39;s &quot;Bizarre&quot;');
    assert(!app.escapeHtmlAttr("JoJo's").includes("\\'"), 'HTML attribute escaping must not insert backslashes before apostrophes');

    // 2. safeImageUrl & safeHrefUrl reject dangerous schemes and protocol-relative URLs
    app.state.token = 'tok-123';
    assert.equal(app.safeImageUrl('/api/series/1/cover'), '/api/series/1/cover?token=tok-123');
    assert.equal(app.safeImageUrl('/static/cover.jpg'), '/static/cover.jpg');
    assert.equal(app.safeImageUrl("https://lain.bgm.tv/pic/a'b.jpg"), "https://lain.bgm.tv/pic/a'b.jpg");
    assert.equal(app.safeImageUrl('javascript:alert(1)'), '');
    assert.equal(app.safeImageUrl('  JAVASCRIPT:alert(1)'), '');
    assert.equal(app.safeImageUrl('data:image/svg+xml,<svg onload=alert(1)>'), '');
    assert.equal(app.safeImageUrl('vbscript:msgbox(1)'), '');
    assert.equal(app.safeImageUrl('//evil.example/a.png'), '');
    assert.equal(app.safeImageUrl('/\\evil.example/a.png'), '');
    assert.equal(app.safeImageUrl('https://user:pass@evil.example/a.png'), '');

    assert.equal(app.safeHrefUrl("https://bangumi.tv/subject/1?q=a'b"), 'https://bangumi.tv/subject/1?q=a%27b');
    assert.equal(app.safeHrefUrl("https://bangumi.tv/subject/a'b"), "https://bangumi.tv/subject/a'b");
    assert.equal(app.safeHrefUrl('javascript:alert(1)'), '');
    assert.equal(app.safeHrefUrl('//evil.example/x'), '');

    // 3. highlightMatch never breaks HTML entities or injects XSS
    assert.equal(app.highlightMatch('A & B <script>', 'amp'), 'A &amp; B &lt;script&gt;');
    assert.equal(app.highlightMatch('Tom & Jerry', '&'), 'Tom <mark>&amp;</mark> Jerry');

    // 4. renderMetadataSections + renderMetadataBrowserSection + renderSearchResults
    const nodes = new Map();
    const getEl = id => {
      if (!nodes.has(id)) nodes.set(id, createElement(id));
      return nodes.get(id);
    };
    await withGlobals({
      document: { getElementById: getEl, querySelectorAll: () => [] },
      window: { location: { origin: 'http://localhost' }, scrollY: 0 },
    }, () => {
      app.state.currentComic = {
        comic: {
          id: "comic'1\"<x>",
          name: "O'Reilly <Book>",
          category: 'comic',
          tags: ["Bob's \"Tag\"<script>alert(1)</script>"],
          sourceUrl: "https://example.test/book'1",
        },
        bookSections: [{
          title: `<img src=x onerror=alert('title')>O'Books`,
          items: [{
            representativeResourceId: "res'1",
            title: "JoJo's \"Vol 1\" <svg onload=alert(1)>",
            cover: 'javascript:alert(1)',
            type: 'cbz',
            pageCount: 10,
          }, {
            representativeResourceId: 'res-2',
            title: "Safe's Cover",
            cover: '/api/series/1/cover" onerror="alert(1)',
            type: 'cbz',
            pageCount: 12,
          }],
        }],
        characters: [{
          nameCn: "Character's <img src=x onerror=alert(1)>",
          image: "https://cdn.example/char'1.png",
          role: '主角',
        }],
        persons: [{
          nameCn: "Author's",
          image: 'javascript:alert(2)',
        }],
        relations: [{
          name_cn: "Rel's <script>x</script>",
          image: 'data:image/svg+xml,<svg onload=alert(1)>',
          sourceUrl: "https://example.test/rel'1",
          localSeriesId: "local'id",
        }],
      };
      app.renderMetadataSections();
      const metaHtml = getEl('metadata-sections').innerHTML;
      const entityHtml = getEl('entity-sections').innerHTML;

      assert(!metaHtml.includes('<img src=x onerror=alert'), 'section title XSS must be escaped');
      assert(!metaHtml.includes('<svg onload=alert'), 'book title XSS must be escaped');
      assert(!metaHtml.includes('<script>alert'), 'tag XSS must be escaped');
      assert(!metaHtml.includes('javascript:alert(1)'), 'dangerous book cover scheme must be blocked');
      assert(!metaHtml.includes('onerror="alert(1)"'), 'quoted attribute breakout in book cover must be escaped');
      assert(metaHtml.includes('title="JoJo&#39;s &quot;Vol 1&quot; &lt;svg onload=alert(1)&gt;"'), 'pure HTML title attribute must use HTML entities without backslash');
      assert(metaHtml.includes('href="https://example.test/book&#39;1"'), 'pure HTML href must not corrupt apostrophe with backslash');

      assert(!entityHtml.includes('data:image/svg+xml'), 'dangerous relation image scheme must be blocked');
      assert(!entityHtml.includes('javascript:alert(2)'), 'dangerous entity image scheme must be blocked');
      assert(!entityHtml.includes('<script>x</script>'), 'relation name XSS must be escaped');
      assert(entityHtml.includes('src="https://cdn.example/char&#39;1.png"'), 'pure HTML src must keep apostrophe as HTML entity');
      assert(entityHtml.includes('aria-label="查看Character&#39;s &lt;img src=x onerror=alert(1)&gt;详情"'), 'aria-label must use clean HTML entity escaping');
      assert(entityHtml.includes('data-local-series-id="local&#39;id"'), 'data-* attribute must use clean HTML entity escaping');
      assert(!entityHtml.includes("\\'"), 'pure HTML attributes must not contain escaped backslash-apostrophe');

      // renderSearchResults escapes categoryLabel() in both empty and non-empty branches
      app.state.libraryCategory = 'custom';
      app.state.libraryCategories = [{ key: 'custom', label: '<img src=x onerror=alert(1)>漫画' }];
      app.state.selectedTags = [];
      app.renderComicCards = () => {};
      app.renderSearchResults([], '<b>q</b>');
      assert(!getEl('search-status').innerHTML.includes('<img src=x'), 'empty search status must escape categoryLabel');
      assert(getEl('search-status').innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;漫画'));

      app.renderSearchResults([{ id: 'c1', category: 'custom', tags: [] }], 'q');
      assert(!getEl('search-status').innerHTML.includes('<img src=x'), 'non-empty search status must escape categoryLabel');
      assert(getEl('search-status').innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;漫画'));
    });
  } finally {
    restoreApp();
  }
}

async function testH17MidLoadExitAndLogout() {
  const restoreApp = snapshotApp();
  try {
    const nodes = new Map();
    const getEl = id => {
      if (id === 'strip-container') return null;
      if (!nodes.has(id)) nodes.set(id, createElement(id));
      return nodes.get(id);
    };
    const storage = new Map();
    const writes = [];
    let renderCalls = 0;

    await withGlobals({
      document: {
        getElementById: getEl,
        querySelectorAll: () => [],
        documentElement: createElement('html'),
        body: createElement('body'),
        createElement: tag => createElement('', { tagName: tag }),
      },
      window: { location: { origin: 'http://localhost' }, innerHeight: 800, innerWidth: 1000, removeEventListener() {} },
      localStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: k => storage.delete(k),
      },
    }, async () => {
      for (const fn of ['_exitStripMode', 'showPage', 'resetImageZoom', 'loadStripModeForComic',
        'applySettings', 'clearReaderStatus', 'preloadAdjacent', 'renderContinueReading', 'renderChapterList', 'applyOptimisticListCoverFromCurrentComic']) {
        app[fn] = () => {};
      }
      app.setReaderStatus = () => {};
      app.renderPage = () => { renderCalls++; };

      const chapter = { resourceId: 'res-comic', chapterUuid: 'ch-1', chapterTitle: '第1话', resourceType: 'cbz', groupName: '默认' };
      app.state.token = 'tok';
      app.state.currentComic = { comic: { id: 'c1', name: '作品1' }, groups: { default: [chapter] } };
      app.state.currentGroup = 'default';

      // Case 1: exitReader mid-load (comic)
      const pagesDeferred = deferred();
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { writes.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
        if (url.includes('/pages')) { await pagesDeferred.promise; return { ok: true, status: 200, json: async () => ({ pages: ['/p1', '/p2', '/p3'] }) }; }
        return { ok: true, status: 200, json: async () => ({ resources: { 'res-comic': { page: 2 } } }) };
      };

      const opening = app.openReader(chapter);
      assert.equal(app.state.readerLoaded, false);
      const tokenBeforeExit = app._readerLoadToken;
      await app.exitReader();
      assert(app._readerLoadToken > tokenBeforeExit, 'exitReader must invalidate _readerLoadToken immediately');
      assert.equal(writes.length, 0, 'mid-load exitReader must not overwrite server comic progress');

      pagesDeferred.resolve();
      await opening;
      assert.equal(renderCalls, 0, 'aborted comic load must not touch reader DOM after exit');
      assert.equal(writes.length, 0);

      // Case 2: logout mid-load (sets currentComic = null) must not throw TypeError
      const pagesDeferred2 = deferred();
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { writes.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
        await pagesDeferred2.promise;
        return { ok: true, status: 200, json: async () => ({ pages: ['/p1'] }) };
      };
      const opening2 = app.openReader(chapter);
      app.logout();
      assert.equal(app.state.currentComic, null);
      pagesDeferred2.resolve();
      await opening2;
      assert.equal(renderCalls, 0);
      assert.equal(writes.length, 0);

      // Case 3: completed comic load -> exitReader saves progress
      app.state.token = 'tok';
      app.state.currentComic = { comic: { id: 'c1', name: '作品1' }, groups: { default: [chapter] } };
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { writes.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
        if (url.includes('/pages')) return { ok: true, status: 200, json: async () => ({ pages: ['/p1', '/p2', '/p3'] }) };
        return { ok: true, status: 200, json: async () => ({ resources: { 'res-comic': { page: 2 } } }) };
      };
      await app.openReader(chapter);
      assert.equal(app.state.readerLoaded, true);
      assert.equal(app.state.currentPage, 2);
      await app.exitReader();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].body.page, 2);

      // Case 4: progress fetch failure + no user movement -> exitReader must NOT overwrite server progress (comic & EPUB)
      writes.length = 0;
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { writes.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
        if (url.includes('/pages')) return { ok: true, status: 200, json: async () => ({ pages: ['/p1', '/p2', '/p3'] }) };
        return { ok: false, status: 500, json: async () => ({ error: 'db busy' }) };
      };
      await app.openReader(chapter);
      assert.equal(app.state.readerLoaded, true);
      assert.equal(app.state.readerProgressRestored, false);
      assert.equal(app.state.readerUserMoved, false);
      assert.equal(app.canSaveReaderProgress(), false);
      await app.exitReader();
      assert.equal(writes.length, 0, 'failed progress restore without user movement must not write page 0');

      // Once user moves page, exitReader saves the new position even if initial restore failed
      await app.openReader(chapter);
      app.state.currentPage = 1;
      app.state.readerUserMoved = true;
      await app.exitReader();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].body.page, 1);

      // Case 5: weak network PUT hang must not block exitReader indefinitely (snapshot persisted locally)
      writes.length = 0;
      storage.clear();
      app.state.userId = 'reader-weak';
      app.state.token = 'tok-weak';
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') {
          const pendingKey = 'readdeck-progress-' + app.state.userId;
          storage.set(pendingKey, opts.body);
          return new Promise(() => {}); // hang forever
        }
        if (url.includes('/pages')) return { ok: true, status: 200, json: async () => ({ pages: ['/p1', '/p2'] }) };
        return { ok: true, status: 200, json: async () => ({ resources: { 'res-comic': { page: 1 } } }) };
      };
      await app.openReader(chapter);
      const t0 = Date.now();
      await app.exitReader();
      const elapsed = Date.now() - t0;
      assert(elapsed < 1200, `exitReader should not hang on slow PUT (took ${elapsed}ms)`);
      assert(storage.has('readdeck-progress-reader-weak'), 'exitReader must persist snapshot before timed wait');

      // Case 6: EPUB mid-load exitReader & failed progress restore must not overwrite server CFI progress
      writes.length = 0;
      const displayDeferred = deferred();
      let relocatedCb = null;
      const fakeEpubBook = {
        loaded: { manifest: Promise.resolve(), spine: Promise.resolve(), resources: Promise.resolve(), displayOptions: Promise.resolve() },
        locations: { generate: async () => {}, length: () => 10, locationFromCfi: () => 0 },
        spine: { get: () => ({ href: 'ch1.xhtml' }) },
        destroy() {},
        renderTo() {
          return {
            themes: { register() {}, select() {}, font() {}, fontSize() {} },
            hooks: { content: { register() {} } },
            on(ev, cb) { if (ev === 'relocated') relocatedCb = cb; },
            display: () => displayDeferred.promise,
            destroy() {},
          };
        },
      };
      globalThis.window.ePub = () => fakeEpubBook;
      globalThis.navigator = { userAgent: 'TestBrowser', platform: 'Linux' };
      app.ensureNovelContainer = () => {
        const c = createElement('novel-container');
        c.appendChild(createElement('epub-viewer'));
        return c;
      };
      app.primeNovelFont = () => Promise.resolve();
      app.scheduleEpubPageMapBuild = () => {};
      app.updateNovelIndicator = () => {};

      const epubChapter = { resourceId: 'res-epub', chapterUuid: 'epub-1', chapterTitle: '小说1', resourceType: 'epub', groupName: '单行本' };
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { writes.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
        if (url.includes('/manifest')) return { ok: true, status: 200, json: async () => ({ chapters: [{ title: '第1章', href: 'ch1.xhtml' }] }) };
        return { ok: true, status: 200, json: async () => ({ lastResourceId: 'res-epub', lastResourceType: 'epub', lastCfi: 'epubcfi(/6/8)', resources: {} }) };
      };

      const novelOpening = app.openNovelReader(epubChapter);
      // Wait microtasks until display is pending
      for (let i = 0; i < 20; i++) await Promise.resolve();
      assert.equal(app.state.readerLoaded, false);
      // Even if relocated fires prematurely during loading, no progress is written
      relocatedCb?.({ start: { cfi: 'epubcfi(/6/2)', percentage: 0, href: 'ch1.xhtml' } });
      await app.exitReader();
      assert.equal(writes.length, 0, 'mid-load EPUB exit must not overwrite server CFI progress');
      displayDeferred.resolve();
      await novelOpening;
      assert.equal(app.state.readerLoaded, false);
      assert.equal(writes.length, 0);

      // EPUB progress fetch failure + no user movement -> exitReader must NOT overwrite server CFI
      const epubBookImmediate = {
        ...fakeEpubBook,
        renderTo() {
          return {
            themes: { register() {}, select() {}, font() {}, fontSize() {} },
            hooks: { content: { register() {} } },
            on(ev, cb) { if (ev === 'relocated') relocatedCb = cb; },
            display: async () => { relocatedCb?.({ start: { cfi: 'epubcfi(/6/2)', percentage: 0, href: 'ch1.xhtml' } }); },
            destroy() {},
          };
        },
      };
      globalThis.window.ePub = () => epubBookImmediate;
      app.authFetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { writes.push({ url, body: JSON.parse(opts.body) }); return { ok: true, status: 200, json: async () => ({}) }; }
        if (url.includes('/manifest')) return { ok: true, status: 200, json: async () => ({ chapters: [{ title: '第1章', href: 'ch1.xhtml' }] }) };
        throw new Error('progress network failure');
      };
      await app.openNovelReader(epubChapter);
      assert.equal(app.state.readerLoaded, true);
      assert.equal(app.state.readerProgressRestored, false);
      assert.equal(app.state.readerUserMoved, false);
      await app.exitReader();
      assert.equal(writes.length, 0, 'EPUB failed progress restore without movement must not overwrite server CFI');
    });
  } finally {
    restoreApp();
  }
}

async function testH18SessionReset401PollingAndSseReconnect() {
  const restoreApp = snapshotApp();
  try {
    const nodes = new Map();
    const getEl = id => {
      if (!nodes.has(id)) nodes.set(id, createElement(id));
      return nodes.get(id);
    };
    getEl('edit-modal').style.display = 'flex';
    getEl('confirm-modal').style.display = 'flex';
    getEl('image-lightbox').style.display = 'flex';
    getEl('login-pass').value = 'secret-pass';
    getEl('comic-grid').innerHTML = '<div class="comic-card"><img src="/api/cover?token=old"></div>';
    getEl('metadata-sections').innerHTML = '<section>old metadata</section>';
    getEl('comic-title').textContent = 'Old Account Comic';
    getEl('comic-cover').src = '/api/series/old/cover?token=old';
    getEl('chapter-list').innerHTML = '<div>old chapter</div>';
    const slideContainer = createElement('', { classes: ['image-container'] });
    slideContainer.innerHTML = '<img src="/api/page?token=old">';
    const storage = new Map([['token', 'active-token']]);
    let settingsResetCount = 0;
    let prefsResetCount = 0;
    let fetchCount = 0;
    let verifyStatus = 200;

    const scheduledTimeouts = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;

    class MockEventSource {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.closed = false;
        this.listeners = new Map();
        MockEventSource.instances.push(this);
      }
      addEventListener(name, cb) { this.listeners.set(name, cb); }
      close() { this.closed = true; this.readyState = 2; }
      emit(name, ev = {}) { this.listeners.get(name)?.(ev); }
    }
    MockEventSource.CLOSED = 2;
    MockEventSource.instances = [];

    await withGlobals({
      document: {
        getElementById: getEl,
        querySelectorAll: sel => sel === '.slide-page .image-container' ? [slideContainer] : [],
        documentElement: createElement('html'),
        body: createElement('body'),
      },
      window: { location: { origin: 'http://localhost' }, removeEventListener() {} },
      localStorage: {
        getItem: k => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: k => storage.delete(k),
      },
      EventSource: MockEventSource,
      systemSettings: { reset() { settingsResetCount++; } },
      detailPreferences: { reset() { prefsResetCount++; }, load() {} },
      fetch: async (url) => {
        if (url === '/api/verify') return { status: verifyStatus, ok: verifyStatus === 200, json: async () => ({}) };
        fetchCount++;
        return { status: 401, ok: false, json: async () => ({ error: 'expired' }) };
      },
    }, async () => {
      app.state.token = 'active-token';
      app.state.role = 'admin';
      app.connectRealtimeEvents();
      const firstSse = MockEventSource.instances[0];
      app.startTaskPolling({ activeOnly: true });
      assert(app.state.taskPollTimer !== null, 'polling timer should be active before 401');

      // Wait for initial poll 401 to settle
      for (let i = 0; i < 15; i++) await Promise.resolve();
      assert.equal(fetchCount, 1, 'initial poll should hit 401 once and stop');
      assert.equal(app.state.taskPollTimer, null, '401 must immediately stop task polling');
      assert.equal(app.state.token, null, '401 must clear token');
      assert.equal(storage.has('token'), false, '401 must clear localStorage token');
      assert.equal(firstSse.closed, true, '401 must close SSE');
      assert.equal(getEl('edit-modal').style.display, 'none', '401 must close edit modal');
      assert.equal(getEl('confirm-modal').style.display, 'none', '401 must close confirm modal');
      assert.equal(getEl('image-lightbox').style.display, 'none', '401 must close image lightbox');
      assert.equal(getEl('login-pass').value, '', 'resetSessionState must clear login password input');
      assert.equal(getEl('comic-grid').innerHTML, '', 'resetSessionState must clear previous account comic grid DOM');
      assert.equal(getEl('metadata-sections').innerHTML, '', 'resetSessionState must clear previous account detail DOM');
      assert.equal(getEl('comic-cover').src, '', 'resetSessionState must clear previous account cover src');
      assert.equal(slideContainer.innerHTML, '', 'resetSessionState must clear reader slide image DOM');
      assert.equal(settingsResetCount, 1, '401 must reset systemSettings');
      assert.equal(prefsResetCount, 1, '401 must reset detailPreferences');

      // Late async library response from previous session must be discarded
      const staleLibraryDeferred = deferred();
      app.state.token = 'account-a-token';
      app.state.userId = 'user-a';
      app.renderTagFilter = () => {};
      app.renderComicList = () => { getEl('comic-grid').innerHTML = 'should-not-render'; };
      const origAuthFetch = app.authFetch;
      app.authFetch = async () => {
        await staleLibraryDeferred.promise;
        return { ok: true, status: 200, json: async () => [{ id: 'secret-a', name: 'A' }] };
      };
      const staleLoad = app.loadComics();
      app.resetSessionState();
      staleLibraryDeferred.resolve();
      await staleLoad;
      assert.equal(app.state.comics.length, 0, 'stale loadComics from old session must not repopulate state');
      assert.equal(getEl('comic-grid').innerHTML, '', 'stale loadComics from old session must not repopulate DOM');
      app.authFetch = origAuthFetch;

      // Offline pending progress flush must never replay old user's queue onto a switched account
      const key1 = JSON.stringify(['/api/progress/c1', 'r1', 'ch1']);
      const key2 = JSON.stringify(['/api/progress/c2', 'r2', 'ch2']);
      const userAQueue = {
        [key1]: { url: '/api/progress/c1', body: { chapterUuid: 'ch1', resourceId: 'r1', page: 5, readAt: '2026-01-01T00:00:00.000Z', deviceId: 'dev', sequence: 1 } },
        [key2]: { url: '/api/progress/c2', body: { chapterUuid: 'ch2', resourceId: 'r2', page: 9, readAt: '2026-01-01T00:00:01.000Z', deviceId: 'dev', sequence: 2 } },
      };
      storage.set('readdeck-progress-user-a', JSON.stringify(userAQueue));
      app.state.token = 'tok-a';
      app.state.userId = 'user-a';
      app.state.sessionEpoch = 10;
      const firstPut = deferred();
      const sentAuthHeaders = [];
      globalThis.fetch = async (url, opts = {}) => {
        if (url === '/api/verify') return { status: verifyStatus, ok: verifyStatus === 200, json: async () => ({}) };
        sentAuthHeaders.push({ url, auth: opts.headers?.Authorization });
        if (sentAuthHeaders.length === 1) await firstPut.promise;
        return { status: 200, ok: true, json: async () => ({}) };
      };
      const flushPromise = app.flushPendingProgress();
      // Switch to user-b while first PUT is in flight
      app.state.sessionEpoch = 11;
      app.state.token = 'tok-b';
      app.state.userId = 'user-b';
      firstPut.resolve();
      await flushPromise;
      assert.equal(sentAuthHeaders.length, 1, 'switched account must abort remaining old-account pending writes');
      assert.equal(sentAuthHeaders[0].auth, 'Bearer tok-a');
      const remainingQueueA = JSON.parse(storage.get('readdeck-progress-user-a'));
      assert.equal(Object.keys(remainingQueueA).length, 2, 'account switch must not delete entries from old user queue');
      assert.equal(storage.has('readdeck-progress-user-b'), false, 'old user queue must never spill into new user queue');

      // Reader receiving sanitized server library_changed event triggers library refresh
      let readerRefreshes = 0;
      app.state.role = 'reader';
      const origSchedule = app.scheduleRealtimeLibraryRefresh;
      app.scheduleRealtimeLibraryRefresh = () => { readerRefreshes++; };
      app.handleRealtimeLibraryEvent({ version: 2, reason: 'library_changed' });
      assert.equal(readerRefreshes, 1, 'reader library_changed SSE event must trigger library refresh');
      app.scheduleRealtimeLibraryRefresh = origSchedule;

      // SSE CLOSED exponential backoff reconnect with /api/verify check: 2000 -> 4000 -> 8000 -> 16000 -> 30000 -> 30000
      MockEventSource.instances = [];
      verifyStatus = 200;
      app.state.token = 'tok-reconnect';
      app.state.role = 'reader';
      app.startTaskPolling = () => {}; // isolate SSE reconnect test
      globalThis.setTimeout = (fn, delay) => {
        const id = { fn, delay, cleared: false };
        scheduledTimeouts.push(id);
        return id;
      };
      globalThis.clearTimeout = (id) => { if (id && typeof id === 'object') id.cleared = true; };
      try {
        app.connectRealtimeEvents();
        const expectedDelays = [2000, 4000, 8000, 16000, 30000, 30000];
        for (let i = 0; i < expectedDelays.length; i++) {
          const current = MockEventSource.instances.at(-1);
          current.readyState = MockEventSource.CLOSED;
          current.emit('error');
          assert.equal(current.closed, true);
          const scheduled = scheduledTimeouts.at(-1);
          assert.equal(scheduled.delay, expectedDelays[i], `attempt ${i} should wait ${expectedDelays[i]}ms`);
          scheduled.fn();
          for (let j = 0; j < 8; j++) await Promise.resolve();
        }
        // On open, backoff resets back to 2000ms
        const latest = MockEventSource.instances.at(-1);
        latest.emit('open');
        assert.equal(app.state.realtimeReconnectAttempts, 0);

        // If /api/verify returns 401 (revoked reader session), stop reconnecting and reset session
        verifyStatus = 401;
        const countBeforeRevoke = MockEventSource.instances.length;
        latest.readyState = MockEventSource.CLOSED;
        latest.emit('error');
        const revokeScheduled = scheduledTimeouts.at(-1);
        assert.equal(revokeScheduled.delay, 2000, 'backoff must reset after successful open');
        revokeScheduled.fn();
        for (let j = 0; j < 8; j++) await Promise.resolve();
        assert.equal(app.state.token, null, 'revoked SSE reconnect must reset session on 401 verify');
        assert.equal(MockEventSource.instances.length, countBeforeRevoke, 'revoked session must not open new EventSource');
      } finally {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
      }
    });
  } finally {
    restoreApp();
  }
}

async function testSessionTokenUpgradeAndLogout() {
  const restoreApp = snapshotApp();
  const storage = new Map([['token', 'legacy']]);
  const requests = [];
  const connected = [];
  let json = async () => ({ token: 'upgraded' });
  try {
    await withGlobals({
      localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) },
      window: { addEventListener() {}, removeEventListener() {} },
      systemSettings: { bind() {}, id: () => 'web-device', afterLogin: () => connected.push(app.state.token) },
      detailPreferences: { bind() {} },
      fetch: (url, options) => {
        requests.push([url, options.method || 'GET', options.headers.Authorization]);
        if (url === '/api/logout') throw new TypeError('offline');
        return Promise.resolve({ ok: true, json });
      },
    }, async () => {
      for (const name of ['loadSettings', 'bindEvents', '_setupViewportHeight', 'updateLibraryViewUI']) app[name] = () => {};
      app.connectRealtimeEvents = () => connected.push(app.state.token);
      await app.init();
      assert.deepEqual(requests.pop(), ['/api/verify', 'GET', 'Bearer legacy']);
      assert.equal(storage.get('token'), 'upgraded');
      assert.deepEqual(connected, ['upgraded']);

      storage.set('token', 'other-legacy');
      app.state.token = 'other-legacy';
      json = async () => ({ token: 'reconnected' });
      await app.verifyAndReconnectRealtime('other-legacy', app.state.sessionEpoch);
      assert.deepEqual(requests.pop(), ['/api/verify', 'GET', 'Bearer other-legacy']);
      assert.equal(storage.get('token'), 'reconnected');
      assert.deepEqual(connected, ['upgraded', 'reconnected']);

      const readStarted = deferred(), body = deferred(), progress = deferred();
      json = () => { readStarted.resolve(); return body.promise; };
      const pending = app.verifyAndReconnectRealtime('reconnected', app.state.sessionEpoch);
      await readStarted.promise;
      app.canSaveReaderProgress = () => true;
      app.flushReaderProgress = () => progress.promise;
      assert.equal(app.logout(), undefined);
      assert.equal(app.state.token, null);
      assert.equal(storage.has('token'), false);
      app.state.token = 'next-account';
      storage.set('token', 'next-account');
      body.resolve({ token: 'stale' });
      await pending;
      assert.equal(storage.get('token'), 'next-account');
      assert.equal(app.state.token, 'next-account');
      assert.deepEqual(connected, ['upgraded', 'reconnected']);
      assert.deepEqual(requests, [['/api/verify', 'GET', 'Bearer reconnected']]);
      progress.reject(new Error('progress offline'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(requests.at(-1), ['/api/logout', 'POST', 'Bearer reconnected']);
    });
  } finally { restoreApp(); }
}

async function testM12StripClickDeduplication() {
  const restoreApp = snapshotApp();
  try {
    const viewport = createElement('reader-viewport');
    const slideTrack = createElement('slide-track');
    const touchLayer = createElement('reader-touch-layer');
    const indicator = createElement('page-indicator');
    const slider = createElement('page-slider');
    let stripContainer = null;

    const getEl = id => {
      if (id === 'reader-viewport') return viewport;
      if (id === 'slide-track') return slideTrack;
      if (id === 'reader-touch-layer') return touchLayer;
      if (id === 'page-indicator') return indicator;
      if (id === 'page-slider') return slider;
      if (id === 'strip-container') return stripContainer;
      return null;
    };

    await withGlobals({
      document: {
        getElementById: getEl,
        createElement(tag) {
          const el = createElement('', { tagName: tag });
          Object.defineProperty(el, 'id', {
            get() { return this._id || ''; },
            set(v) { this._id = v; if (v === 'strip-container') stripContainer = el; },
          });
          return el;
        },
      },
      window: { innerHeight: 900, location: { origin: 'http://localhost' } },
    }, () => {
      let toggleCount = 0;
      app.toggleUI = () => { toggleCount++; };
      app.saveProgress = () => {};
      app._restoreStripScrollPosition = () => {};
      app.createReaderImage = (i, cls) => {
        const img = createElement('', { tagName: 'img' });
        img.className = cls;
        return img;
      };
      app.state.stripMode = true;
      app.state.currentImages = ['/p1.jpg', '/p2.jpg'];
      app.state.currentPage = 0;
      app.state.allChapters = [{ chapterTitle: '第1章' }, { chapterTitle: '第2章' }];
      app.state.currentChapterIndex = 1;

      // Render twice reusing #strip-container (as switchChapter(..., 'last') does)
      app._renderStripMode();
      app._renderStripMode();
      assert(stripContainer, 'strip container should be created');
      assert.equal(stripContainer.listenerCount('click'), 1, 'reusing #strip-container must keep exactly 1 click listener');

      stripContainer.dispatchEvent('click', { clientY: 450, target: { closest: () => null } });
      assert.equal(toggleCount, 1, 'center tap in strip mode must toggle UI exactly once');
    });
  } finally {
    restoreApp();
  }
}

async function testM13FinishSwipeTimerAndTargetGuard() {
  const restoreApp = snapshotApp();
  try {
    const track = createElement('slide-track');
    const makeSlot = id => {
      const slot = createElement(id);
      slot.appendChild(createElement('', { classes: ['image-container'] }));
      return slot;
    };
    track.appendChild(makeSlot('slide-prev'));
    track.appendChild(makeSlot('slide-current'));
    track.appendChild(makeSlot('slide-next'));

    const getEl = id => {
      if (id === 'slide-track') return track;
      return track.children.find(c => c.id === id) || null;
    };

    const timers = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const savedPages = [];

    await withGlobals({
      document: { getElementById: getEl },
      setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
      clearTimeout: t => { if (t && typeof t === 'object') t.cleared = true; },
    }, () => {
      app._swipe = { animating: false };
      app.isImageZoomed = () => false;
      app.isImageZoomInteractionActive = () => false;
      app._renderSlot = () => {};
      app._updateIndicator = () => {};
      app.preloadAdjacent = () => {};
      app.saveProgress = page => savedPages.push(page);
      app.state.novelMode = false;
      app.state.doublePageMode = false;
      app.state.readingDirection = 'ltr';
      app.state.currentImages = ['/0', '/1', '/2'];
      app.state.currentPage = 0;

      // Swipe 1: child transitionend must be ignored; real track transitionend clears fallback timer
      app._finishSwipe('next');
      const fallback1 = timers.at(-1);
      const childImg = createElement('child-img');
      track.dispatchEvent('transitionend', { target: childImg });
      assert.equal(app.state.currentPage, 0, 'bubbled child transitionend must be ignored');
      assert.equal(app._swipe.animating, true);

      track.dispatchEvent('transitionend', { target: track });
      assert.equal(app.state.currentPage, 1);
      assert.equal(app._swipe.animating, false);
      assert.equal(fallback1.cleared, true, 'onEnd must clear 400ms fallback timer');

      // Start swipe 2 within 400ms; firing stale fallback1 must do nothing
      app._finishSwipe('next');
      assert.equal(app._swipe.animating, true);
      if (!fallback1.cleared) fallback1.fn();
      assert.equal(app.state.currentPage, 1, 'stale timer must not double-turn page');

      // Complete swipe 2 to last page (page 2)
      track.dispatchEvent('transitionend', { target: track });
      assert.equal(app.state.currentPage, 2);
      assert.deepEqual(savedPages, [1, 2]);

      // Attempt swipe past last page: must snap back and never reset progress to null/0
      app._finishSwipe('next');
      assert.equal(app.state.currentPage, 2);
      assert.deepEqual(savedPages, [1, 2], 'last page swipe must not overwrite progress with 0');
    });
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  } finally {
    restoreApp();
  }
}

async function testM14AdminForcedPasswordAndDetailPreferences() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        textContent: '', innerHTML: '', hidden: false, disabled: false,
        classList: createClassList(), focus() {}, querySelector: () => null,
      });
    }
    return nodes.get(id);
  };
  const storage = new Map();
  let prefSaves = 0;
  let prefLoads = 0;
  const serverInfo = { instanceId: 'inst-42', serverTime: new Date().toISOString(), capabilities: ['user-preferences'] };

  const context = {
    console, setTimeout, clearTimeout, AbortController, structuredClone,
    crypto: require('node:crypto').webcrypto,
    FormData: class { constructor(entries) { this._entries = entries; } [Symbol.iterator]() { return this._entries[Symbol.iterator](); } },
    window: { matchMedia: () => ({ matches: false }), scrollY: 0 },
    document: { body: node('body'), getElementById: node, querySelector: () => node('q') },
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    confirm: () => true,
    fetch: async () => ({ ok: true, status: 200, json: async () => serverInfo }),
    app: {
      state: { token: 'init-tok', role: 'admin', username: 'admin', userId: 'admin' },
      showPage() {},
      enterLibrary() {},
      loadCategories() {},
      disconnectRealtimeEvents() {},
      connectRealtimeEvents() {},
      stopTaskPolling() {},
      setPageScrollTop() {},
      async authFetch(url, opts = {}) {
        if (url === '/api/me/preferences' && opts.method === 'PUT') {
          prefSaves++;
          const body = JSON.parse(opts.body);
          return { ok: true, status: 200, json: async () => ({ ...body, revision: 1 }) };
        }
        if (url === '/api/me/preferences') {
          prefLoads++;
          return { ok: true, status: 200, json: async () => ({
            revision: 0,
            detailSections: [
              { id: 'characters', visible: true },
              { id: 'persons', visible: true },
              { id: 'relations', visible: true },
            ],
          }) };
        }
        if (url === '/api/account') {
          return { ok: true, status: 200, json: async () => ({ id: 'admin', username: 'admin', role: 'admin', token: 'new-admin-tok' }) };
        }
        if (url === '/api/settings') {
          return {
            ok: true, status: 200, json: async () => ({
              sources: [], categories: [], metadata: {}, cache: {}, scanning: {},
              sourceStatus: [], credentials: {}, discoveryRoot: '/lib', revision: 1, libraryConfirmed: true,
            }),
          };
        }
        throw new Error('Unexpected url: ' + url);
      },
    },
  };
  vm.createContext(context);
  const detailPreferences = vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../public/detail-preferences.js'), 'utf8') + '\ndetailPreferences',
    context
  );
  const systemSettings = vm.runInContext(
    fs.readFileSync(path.join(__dirname, '../public/system-settings.js'), 'utf8') + '\nsystemSettings',
    context
  );

  // 1. Admin first login with forced password change leaves detailPreferences uninitialized
  await systemSettings.afterLogin({ id: 'admin', username: 'admin', role: 'admin', mustChangePassword: true });
  assert.equal(systemSettings.forcedPassword, true);
  assert.equal(detailPreferences.key, '');

  // 2. detailPreferences.save() must reject empty key and never touch localStorage['']
  detailPreferences.acceptDraft();
  await detailPreferences.save();
  assert.equal(prefSaves, 0, 'save() with empty key must not send request');
  assert.equal(storage.has(''), false, 'save() with empty key must never write localStorage empty key');

  // 3. Admin completes forced password change -> detailPreferences must be initialized
  const fakeForm = [
    ['username', 'admin'],
    ['currentPassword', 'old-pass'],
    ['password', 'new-password-123'],
    ['confirmation', 'new-password-123'],
  ];
  await systemSettings.accountSubmit(fakeForm);
  assert.equal(detailPreferences.key, 'readdeck-preferences:inst-42:admin', 'admin forced password change must initialize detailPreferences');
  assert.equal(prefLoads, 1);

  // 4. Now save() works and stores under scoped key
  detailPreferences.acceptDraft();
  detailPreferences.draft.detailSections[0].visible = false;
  await detailPreferences.save();
  assert.equal(prefSaves, 1);
  assert(storage.has('readdeck-preferences:inst-42:admin'));

  // 5. systemSettings.reset() & detailPreferences.reset() clear state & abort in-flight AI
  let aborted = false;
  systemSettings.aiController = { abort() { aborted = true; } };
  systemSettings.users = [{ id: 'u1' }];
  systemSettings.reset();
  detailPreferences.reset();
  assert.equal(aborted, true, 'systemSettings.reset must abort active AI controller');
  assert.equal(systemSettings.draft, null);
  assert.equal(systemSettings.users, null);
  assert.equal(detailPreferences.key, '');
  assert.equal(detailPreferences.draft, null);
}

async function testM15ServiceWorkerStrategy() {
  const listeners = new Map();
  const cacheStore = new Map();
  const cacheMap = new Map([['readdeck-v2-detail-3', new Map()]]);
  let matchCalls = [];
  let deletedCaches = [];

  const getBucket = name => {
    if (!cacheMap.has(name)) cacheMap.set(name, new Map());
    return cacheMap.get(name);
  };

  class MockResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.type = init.type ?? 'basic';
      const hdrs = new Map();
      for (const [k, v] of Object.entries(init.headers || {})) hdrs.set(k.toLowerCase(), v);
      this.headers = { get: k => hdrs.get(String(k).toLowerCase()) ?? null };
    }
    clone() {
      return new MockResponse(this.body, { status: this.status, type: this.type, headers: { 'content-type': this.headers.get('content-type') || '' } });
    }
  }

  let fetchImpl = async () => new MockResponse('ok', { status: 200 });
  const context = {
    URL,
    Response: MockResponse,
    fetch: (...args) => fetchImpl(...args),
    caches: {
      async open(name) {
        const bucket = getBucket(name);
        return {
          async addAll(list) {
            list.forEach(item => {
              const res = new MockResponse('precached:' + item);
              bucket.set(item, res);
              cacheStore.set(item, res);
            });
          },
          async put(req, res) {
            const raw = typeof req === 'string' ? req : req.url;
            const parsed = new URL(raw, 'https://readdeck.local');
            const fullKey = parsed.pathname + parsed.search;
            bucket.set(fullKey, res);
            cacheStore.set(fullKey, res);
          },
        };
      },
      async keys() { return Array.from(cacheMap.keys()); },
      async delete(name) { deletedCaches.push(name); return cacheMap.delete(name); },
      async match(req, opts) {
        const raw = typeof req === 'string' ? req : req.url;
        const parsed = new URL(raw, 'https://readdeck.local');
        matchCalls.push({ url: parsed.pathname + parsed.search, ignoreSearch: Boolean(opts?.ignoreSearch) });
        if (opts?.ignoreSearch) {
          if (cacheStore.has(parsed.pathname)) return cacheStore.get(parsed.pathname);
          for (const [k, v] of cacheStore.entries()) {
            if (k.split('?')[0] === parsed.pathname) return v;
          }
          return undefined;
        }
        return cacheStore.get(parsed.pathname + parsed.search);
      },
    },
    self: {
      location: { origin: 'https://readdeck.local' },
      addEventListener(name, fn) { listeners.set(name, fn); },
      skipWaiting() {},
      clients: { claim() {} },
    },
  };
  vm.createContext(context);
  const swSource = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
  vm.runInContext(swSource, context);

  // Activate cleans old cache name 'readdeck-v2-detail-3'
  assert.match(swSource, /const CACHE_NAME = 'readdeck-v2-detail-5';/);
  let activateWait;
  listeners.get('activate')({ waitUntil(p) { activateWait = p; } });
  await activateWait;
  assert(deletedCaches.includes('readdeck-v2-detail-3'), 'activate must delete previous cache version');

  const dispatchFetch = req => {
    let responded = false;
    let responsePromise = null;
    listeners.get('fetch')({
      request: req,
      respondWith(p) { responded = true; responsePromise = Promise.resolve(p); },
    });
    return { responded, responsePromise };
  };

  // 1. Cross-origin request is skipped entirely
  const cross = dispatchFetch({ method: 'GET', url: 'https://fonts.googleapis.com/css2?family=Noto', mode: 'no-cors' });
  assert.equal(cross.responded, false, 'cross-origin requests must be ignored by SW');

  // 2. /api/, /API/ (case-insensitive), /API, /health, and non-whitelist paths must NEVER be cached
  let directHits = 0;
  fetchImpl = async req => { directHits++; return new MockResponse(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } }); };
  for (const url of [
    'https://readdeck.local/api/comics',
    'https://readdeck.local/API/comics?token=secret',
    'https://readdeck.local/API?token=secret',
    'https://readdeck.local/health',
    'https://readdeck.local/unknown-dynamic-endpoint?token=secret',
  ]) {
    const res = dispatchFetch({ method: 'GET', url, mode: 'cors' });
    assert.equal(res.responded, true);
    await res.responsePromise;
    await Promise.resolve();
  }
  assert.equal(directHits, 5);
  assert.equal(cacheStore.size, 0, 'API (any case), /health and unknown paths must never enter SW cache');

  // 3. Navigate only caches text/html 200 responses
  fetchImpl = async () => new MockResponse('{"error":"bad proxy"}', { status: 200, headers: { 'content-type': 'application/json' } });
  const navJson = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/', mode: 'navigate' });
  await navJson.responsePromise;
  assert.equal(cacheStore.has('/index.html'), false, 'non-HTML navigate response must not overwrite /index.html cache');

  // Offline navigate with empty cache returns explicit 503 Response (never undefined)
  fetchImpl = async () => { throw new Error('offline'); };
  const navOffline = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/', mode: 'navigate' });
  const navOfflineRes = await navOffline.responsePromise;
  assert(navOfflineRes instanceof MockResponse, 'offline navigate must return a Response');
  assert.equal(navOfflineRes.status, 503);

  // Navigate with 200 text/html caches /index.html
  fetchImpl = async () => new MockResponse('<html>ok</html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const navHtml = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/', mode: 'navigate' });
  await navHtml.responsePromise;
  await Promise.resolve();
  assert.equal(cacheStore.has('/index.html'), true, '200 text/html navigate response should populate /index.html cache');

  // 4. Online versioned script (?v=new) must NOT serve stale unversioned precache; must fetch exact version and cache under full key
  cacheStore.set('/app.js', new MockResponse('old-precached-app-js', { status: 200 }));
  fetchImpl = async () => new MockResponse('fresh-app-js-v2', { status: 200 });
  matchCalls = [];
  const onlineVersioned = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/app.js?v=2.1.8.4', mode: 'no-cors' });
  const onlineRes = await onlineVersioned.responsePromise;
  await Promise.resolve();
  assert.equal(onlineRes.body, 'fresh-app-js-v2', 'online versioned script must fetch fresh version instead of old precache');
  assert.equal(matchCalls[0].ignoreSearch, false, 'first cache lookup must preserve full query string');
  assert.equal(cacheStore.get('/app.js?v=2.1.8.4')?.body, 'fresh-app-js-v2', 'cache.put must store under full versioned URL');

  // Repeat request for same ?v= hits exact versioned cache immediately
  fetchImpl = async () => { throw new Error('offline'); };
  const exactHit = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/app.js?v=2.1.8.4', mode: 'no-cors' });
  assert.equal((await exactHit.responsePromise).body, 'fresh-app-js-v2');

  // 5. Offline request for unseen ?v= falls back to ignoreSearch precache
  matchCalls = [];
  const offlineFallback = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/app.js?v=offline-only', mode: 'no-cors' });
  const offlineFallbackRes = await offlineFallback.responsePromise;
  assert.equal(offlineFallbackRes.body, 'old-precached-app-js', 'offline miss on exact version should fall back to precached asset');
  assert.equal(matchCalls.at(-1).ignoreSearch, true);

  // 6. Uncached non-whitelist path while offline returns 503 Response, never undefined
  const missingOffline = dispatchFetch({ method: 'GET', url: 'https://readdeck.local/missing.js', mode: 'no-cors' });
  const missingRes = await missingOffline.responsePromise;
  assert(missingRes instanceof MockResponse, 'offline uncached asset must return a Response');
  assert.equal(missingRes.status, 503);
}

async function testM17DetailRacesResOkResizeDebounceAndEpubPageMap() {
  const restoreApp = snapshotApp();
  const origConsoleError = console.error;
  try {
    const nodes = new Map();
    const getEl = id => {
      if (!nodes.has(id)) nodes.set(id, createElement(id));
      return nodes.get(id);
    };
    console.error = () => {};

    await withGlobals({
      document: {
        getElementById: getEl,
        querySelectorAll: () => [],
        documentElement: createElement('html'),
        body: createElement('body'),
        createElement: tag => createElement('', { tagName: tag }),
      },
      window: {
        location: { origin: 'http://localhost' },
        scrollY: 0,
        scrollTo() {},
        innerWidth: 1000,
        innerHeight: 800,
      },
    }, async () => {
      app.renderMetadataSections = () => {};
      app.renderContinueReading = () => {};
      app.renderGroupTabs = () => {};
      app.renderChapterList = () => {};
      let shownPages = [];
      app.showPage = id => { shownPages.push(id); };
      app.renderVolumeVersions = () => {};
      app.renderBookInformation = () => {};

      // 1. showComicDetail sequence race + res.ok check + backgroundRefresh guard
      const dA = deferred(), dB = deferred();
      app.authFetch = async url => {
        if (url.includes('/api/comics/a')) { await dA.promise; return { ok: true, status: 200, json: async () => ({ comic: { id: 'a', name: 'Comic A', author: [], brief: '' }, groups: {} }) }; }
        if (url.includes('/api/comics/b')) { await dB.promise; return { ok: true, status: 200, json: async () => ({ comic: { id: 'b', name: 'Comic B', author: [], brief: '' }, groups: {} }) }; }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      const reqA = app.showComicDetail('a');
      const reqB = app.showComicDetail('b');
      dB.resolve();
      await reqB;
      assert.equal(app.state.currentComic.comic.id, 'b');
      assert.equal(getEl('comic-title').textContent, 'Comic B');
      dA.resolve();
      await reqA;
      assert.equal(app.state.currentComic.comic.id, 'b', 'stale showComicDetail response must not overwrite newer comic');
      assert.equal(getEl('comic-title').textContent, 'Comic B');

      // Background refresh must NOT yank user out of reader back to detail page
      shownPages = [];
      const bgDeferred = deferred();
      getEl('comic-detail-page').classList.add('active');
      app.authFetch = async url => {
        if (url.includes('/api/comics/b')) { await bgDeferred.promise; return { ok: true, status: 200, json: async () => ({ comic: { id: 'b', name: 'Comic B Updated', author: [], brief: '' }, groups: {} }) }; }
        return { ok: true, status: 200, json: async () => ({}) };
      };
      const bgRefresh = app.showComicDetail('b', { skipPreferredVersion: true, backgroundRefresh: true });
      // User enters reader before background refresh finishes
      getEl('comic-detail-page').classList.remove('active');
      bgDeferred.resolve();
      await bgRefresh;
      assert.deepEqual(shownPages, [], 'background refresh must never navigate away from reader');
      assert.equal(getEl('comic-title').textContent, 'Comic B', 'background refresh must abort when detail page is inactive');

      // HTTP 500 must not overwrite currentComic
      app.authFetch = async () => ({ ok: false, status: 500, json: async () => ({ error: 'server error' }) });
      await app.showComicDetail('broken');
      assert.equal(app.state.currentComic.comic.id, 'b', 'non-ok showComicDetail must not overwrite currentComic');

      // 2. showVolumeDetail sequence race + res.ok check
      const v1 = deferred(), v2 = deferred();
      app.authFetch = async url => {
        if (url.includes('/v1')) { await v1.promise; return { ok: true, status: 200, json: async () => ({ resourceId: 'v1', title: 'Vol 1', type: 'cbz', versions: [] }) }; }
        if (url.includes('/v2')) { await v2.promise; return { ok: true, status: 200, json: async () => ({ resourceId: 'v2', title: 'Vol 2', type: 'cbz', versions: [] }) }; }
        return { ok: false, status: 404, json: async () => ({ error: 'not found' }) };
      };
      const volReq1 = app.showVolumeDetail('b', 'v1');
      const volReq2 = app.showVolumeDetail('b', 'v2');
      v1.resolve();
      await volReq1;
      assert.equal(getEl('volume-detail-loading').style.display, 'flex', 'stale volume completion must not hide active loading spinner');
      v2.resolve();
      await volReq2;
      assert.equal(app.state.currentVolume.resourceId, 'v2');
      assert.equal(getEl('volume-detail-title').textContent, 'Vol 2');
      assert.equal(getEl('volume-detail-loading').style.display, 'none');

      await app.showVolumeDetail('b', 'v-404');
      assert.equal(getEl('volume-detail-title').textContent, 'not found');

      // 3. buildEpubBookPageMap destroys superseded measureBook & enforces timeout
      const viewer = getEl('epub-viewer');
      viewer.clientWidth = 800;
      viewer.clientHeight = 600;
      app.state.novelMode = true;
      app._epubBookUrl = '/api/resources/epub-1/epub/file';
      app._epubResourceId = 'epub-1';
      app._readerLoadToken = 9;
      app.state.currentNovel = { manifest: { chapters: [{ href: 'ch1.xhtml' }] } };
      app.updateNovelIndicator = () => {};

      const created = [];
      const firstReady = deferred();
      const secondReady = deferred();
      let instanceIndex = 0;
      globalThis.window.ePub = () => {
        const idx = instanceIndex++;
        const state = { bookDestroyed: false, renditionDestroyed: false };
        created.push(state);
        return {
          ready: idx === 0 ? firstReady.promise : secondReady.promise,
          spine: { spineItems: [{ href: 'ch1.xhtml' }], get: () => ({ href: 'ch1.xhtml' }) },
          destroy() { state.bookDestroyed = true; },
          renderTo() {
            return {
              themes: { register() {}, select() {}, font() {}, fontSize() {} },
              hooks: { content: { register() {} } },
              display: async () => {},
              currentLocation: () => ({ start: { displayed: { total: 5 }, href: 'ch1.xhtml' } }),
              destroy() { state.renditionDestroyed = true; },
            };
          },
        };
      };

      const build1 = app.buildEpubBookPageMap({ readyTimeoutMs: 5000, stepTimeoutMs: 5000, totalTimeoutMs: 5000 });
      const build2 = app.buildEpubBookPageMap({ readyTimeoutMs: 5000, stepTimeoutMs: 5000, totalTimeoutMs: 5000 });
      assert.equal(created[0].bookDestroyed, true, 'starting a newer page map must destroy superseded measureBook immediately');
      assert.equal(created[0].renditionDestroyed, true, 'starting a newer page map must destroy superseded measureRendition immediately');
      secondReady.resolve();
      await build2;
      firstReady.resolve();
      await build1;
      assert.equal(app._epubBookPageMap?.totalPages, 5);
      assert.equal(created[1].bookDestroyed, true);
      assert.equal(globalThis.document.body.children.length, 0, 'offscreen measureHost elements must be cleaned up');

      // Timeout protection destroys hung measureBook
      app.invalidateEpubPageMap();
      let hungDestroyed = false;
      globalThis.window.ePub = () => ({
        ready: new Promise(() => {}),
        destroy() { hungDestroyed = true; },
        renderTo() {
          return {
            themes: { register() {}, select() {}, font() {}, fontSize() {} },
            hooks: { content: { register() {} } },
            destroy() {},
          };
        },
      });
      await assert.rejects(
        () => app.buildEpubBookPageMap({ readyTimeoutMs: 30, stepTimeoutMs: 30, totalTimeoutMs: 60 }),
        /超时/
      );
      assert.equal(hungDestroyed, true, 'timed-out page map must destroy measureBook');

      // Stalled double-rAF (background tab) is governed by the same timeout and cancelAnimationFrame
      app.invalidateEpubPageMap();
      let rafDestroyed = false;
      let cancelledRafIds = [];
      const origRaf = globalThis.requestAnimationFrame;
      const origCancelRaf = globalThis.cancelAnimationFrame;
      let nextRafId = 100;
      globalThis.requestAnimationFrame = () => ++nextRafId; // never invokes callback
      globalThis.cancelAnimationFrame = id => cancelledRafIds.push(id);
      globalThis.window.ePub = () => ({
        ready: Promise.resolve(),
        spine: { spineItems: [{ href: 'ch1.xhtml' }], get: () => ({ href: 'ch1.xhtml' }) },
        destroy() { rafDestroyed = true; },
        renderTo() {
          return {
            themes: { register() {}, select() {}, font() {}, fontSize() {} },
            hooks: { content: { register() {} } },
            display: async () => {},
            currentLocation: () => ({ start: { displayed: { total: 5 }, href: 'ch1.xhtml' } }),
            destroy() {},
          };
        },
      });
      try {
        await assert.rejects(
          () => app.buildEpubBookPageMap({ readyTimeoutMs: 200, stepTimeoutMs: 40, totalTimeoutMs: 60 }),
          /超时/
        );
        assert.equal(rafDestroyed, true, 'stalled double-rAF must time out and destroy measureBook');
        assert(cancelledRafIds.length > 0, 'timed-out double-rAF must cancel pending animation frame');
      } finally {
        if (origRaf === undefined) delete globalThis.requestAnimationFrame;
        else globalThis.requestAnimationFrame = origRaf;
        if (origCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
        else globalThis.cancelAnimationFrame = origCancelRaf;
      }
    });
  } finally {
    console.error = origConsoleError;
    restoreApp();
  }
}

async function testL4LoginNoDoubleSubmitAndResizeDebounce() {
  const restoreApp = snapshotApp();
  try {
    const nodes = new Map();
    const getEl = id => {
      if (!nodes.has(id)) nodes.set(id, createElement(id));
      return nodes.get(id);
    };
    const windowListeners = new Map();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realRaf = globalThis.requestAnimationFrame;

    let loginRequests = 0;
    const loginPending = deferred();

    await withGlobals({
      document: {
        getElementById: getEl,
        querySelectorAll: () => [],
        addEventListener() {},
        documentElement: createElement('html'),
        body: createElement('body'),
      },
      window: {
        location: { origin: 'http://localhost' },
        addEventListener(type, fn) {
          if (!windowListeners.has(type)) windowListeners.set(type, []);
          windowListeners.get(type).push(fn);
        },
        removeEventListener() {},
      },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      requestAnimationFrame: fn => { fn(); return 1; },
      fetch: async () => {
        loginRequests++;
        await loginPending.promise;
        return { ok: true, status: 200, json: async () => ({ token: 'tok', username: 'u', role: 'reader', id: 'u1' }) };
      },
      systemSettings: { afterLogin: async () => {} },
    }, async () => {
      app.bindImageZoomEvents = () => {};
      app.scheduleCategoryTabsLayout = () => {};
      app.bindEvents();

      // Login form uses submit listener only (no keydown or login-btn click duplicate)
      assert.equal(getEl('login-form').listenerCount('submit'), 1);
      assert.equal(getEl('login-form').listenerCount('keydown'), 0);
      assert.equal(getEl('login-btn').listenerCount('click'), 0);

      getEl('login-user').value = 'alice';
      getEl('login-pass').value = 'secret123';
      let prevented = 0;
      const ev = { preventDefault() { prevented++; } };
      // Simulate rapid double submit
      getEl('login-form').dispatchEvent('submit', ev);
      getEl('login-form').dispatchEvent('submit', ev);
      assert.equal(prevented, 2);
      assert.equal(loginRequests, 1, 'concurrent login submits must be coalesced by in-flight lock');
      assert.equal(getEl('login-btn').disabled, true);
      loginPending.resolve();
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assert.equal(getEl('login-btn').disabled, false);
      assert.equal(getEl('login-pass').value, '', 'successful login must clear password input');

      // window.resize debounce (200ms) for novel layout recalculation
      let layoutCalls = 0;
      app.state.novelMode = true;
      app.applyNovelLayout = () => { layoutCalls++; };
      const resizeHandlers = windowListeners.get('resize') || [];
      assert(resizeHandlers.length > 0);
      for (let i = 0; i < 5; i++) resizeHandlers.forEach(fn => fn());
      assert.equal(layoutCalls, 0, 'novel resize layout must be debounced');
      await new Promise(resolve => realSetTimeout(resolve, 260));
      assert.equal(layoutCalls, 1, 'burst of resize events must trigger applyNovelLayout only once');
    });
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    if (realRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = realRaf;
  } finally {
    restoreApp();
  }
}

async function main() {
  await testC4AndL4XssAndAttrEscaping();
  await testH17MidLoadExitAndLogout();
  await testH18SessionReset401PollingAndSseReconnect();
  await testSessionTokenUpgradeAndLogout();
  await testM12StripClickDeduplication();
  await testM13FinishSwipeTimerAndTargetGuard();
  await testM14AdminForcedPasswordAndDetailPreferences();
  await testM15ServiceWorkerStrategy();
  await testM17DetailRacesResOkResizeDebounceAndEpubPageMap();
  await testL4LoginNoDoubleSubmitAndResizeDebounce();
  console.log('web security and reader state tests passed (C4/L4/H17/H18/M12/M13/M14/M15/M17)');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
