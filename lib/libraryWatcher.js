const path = require('path');
const store = require('./settingsStore');
const { isIgnoredLibraryPath } = require('./libraryIgnore');
const MAX_PENDING_PATHS = 2000;

function createLibraryWatcher({ enqueueTask, invalidate, notify = () => {} }) {
  let watcher;
  let timer;
  let chain = Promise.resolve();
  let generation = 0;
  let closed = false;
  let watchedPaths = [];
  let watchSignature = '';
  let lastError = '';
  let reconcileOnCreate = false;

  function ready(settings = store.snapshot()) {
    return settings.libraryConfirmed && !settings.scanRequired && !store.secrets().account?.mustChangePassword;
  }
  function recordError(error, fallback) {
    // An event or batch may be missing. Reconcile the active roots once monitoring resumes.
    reconcileOnCreate = true;
    const message = error?.code || fallback;
    if (lastError === message) return;
    lastError = message;
    try { Promise.resolve(notify()).catch(() => {}); } catch { /* Settings can be unavailable here too. */ }
  }

  function listen(instance, sources, reconcile) {
    const active = () => !closed && watcher === instance && !lastError;
    const pending = new Map();
    let rootsOnly = false;
    let inventoried = false;

    function remember(source, target) {
      pending.set(rootsOnly ? source.path : target, source.id);
      if (rootsOnly || pending.size <= MAX_PENDING_PATHS) return;
      const ids = new Set(pending.values());
      pending.clear();
      for (const source of sources) if (ids.has(source.id)) pending.set(source.path, source.id);
      rootsOnly = true;
    }
    async function flush() {
      if (!active()) return;
      timer = null;
      try {
        const settings = store.snapshot();
        const available = settings.sources.filter(s => s.enabled && s.watch);
        const changedPaths = [];
        const ids = new Set();
        if (ready(settings)) {
          for (const [target, id] of pending) {
            if (!available.some(s => s.id === id && store.contains(s.path, target))) continue;
            changedPaths.push(target);
            ids.add(id);
          }
        }
        pending.clear();
        rootsOnly = false;
        if (!ids.size) return;
        invalidate();
        const scrape = available.some(s => ids.has(s.id) && s.autoScrape);
        await enqueueTask(scrape ? 'scanAndScrape' : 'scanLibrary', {
          reason: 'watcher', automatic: true, sourceIds: [...ids], changedPaths, fastScan: true, force: false,
        });
      } catch (error) {
        if (active()) recordError(error, '监听变更入队失败');
      }
    }
    function schedule() {
      if (timer || !inventoried || !pending.size) return;
      // Flush at a bounded interval, even while a large copy keeps producing events.
      timer = setTimeout(flush, 2000);
      timer.unref();
    }
    function event(type, target) {
      if (!active()) return;
      try {
        if (type !== 'addDir' && type !== 'unlinkDir' &&
            !/\.(zip|cbz|rar|pdf|epub|avif|bmp|jpe?g|png|gif|webp)$/i.test(target) &&
            path.basename(target) !== '元数据.json') return;
        const source = sources.find(s => store.contains(s.path, target));
        if (!source || isIgnoredLibraryPath(path.relative(source.path, target)) || !ready()) return;
        remember(source, path.resolve(target));
        schedule();
      } catch (error) {
        recordError(error, '读取监听配置失败');
      }
    }
    for (const type of ['addDir', 'unlinkDir', 'add', 'change', 'unlink']) {
      instance.on(type, target => event(type, target));
    }
    instance.on('error', error => { if (active()) recordError(error, '监听器不可用'); });
    instance.once('ready', () => {
      if (!active()) return;
      inventoried = true;
      // ignoreInitial skips changes made throughout a disconnect and the new initial inventory.
      if (reconcile) {
        pending.clear();
        rootsOnly = true;
        for (const source of sources) remember(source, source.path);
      }
      schedule();
    });
  }

  async function stopWatching() {
    clearTimeout(timer);
    timer = null;
    const previous = watcher;
    watcher = null;
    watchedPaths = [];
    watchSignature = '';
    if (previous) {
      const closing = previous.close();
      // Chokidar drops all listeners on close. Late filesystem errors belong to the retired instance.
      previous.on('error', () => {});
      await closing;
    }
  }
  function rebuild() {
    const requested = ++generation;
    const stale = () => closed || requested !== generation;
    chain = chain.then(async () => {
      if (stale()) return;
      const settings = store.snapshot();
      const candidates = ready(settings) ? settings.sources.filter(s => s.enabled && s.watch) : [];
      const states = await Promise.all(candidates.map(store.sourceStatus));
      if (stale()) return;
      const available = candidates.filter((s, i) => states[i].available);
      const paths = available.map(s => s.path);
      const signature = JSON.stringify([available.map(s => [s.id, s.path]), settings.scanning.usePolling, settings.scanning.intervalMs]);
      if (watcher && signature === watchSignature && !lastError) return;
      await stopWatching();
      if (stale()) return;
      if (!paths.length) {
        // Even a cold start with every configured source offline needs a scan on reconnection.
        reconcileOnCreate ||= candidates.length > 0;
        lastError = '';
        return;
      }
      const { watch } = await import('chokidar');
      if (stale()) return;
      watcher = watch(paths, {
        ignoreInitial: true, followSymlinks: false,
        awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 200 },
        ignorePermissionErrors: true, usePolling: settings.scanning.usePolling,
        interval: settings.scanning.intervalMs,
        ignored: target => paths.some(root => store.contains(root, target) &&
          isIgnoredLibraryPath(path.relative(root, target))),
      });
      watchedPaths = paths;
      watchSignature = signature;
      lastError = '';
      listen(watcher, available, reconcileOnCreate);
      reconcileOnCreate = true;
    }).catch(error => {
      // Startup awaits this operation. The recovery poll retries failures from configuration through creation.
      if (!stale()) recordError(error, '监听器重建失败');
    });
    return chain;
  }
  let polling = false;
  const recovery = setInterval(async () => {
    if (closed || polling) return;
    polling = true;
    try { await rebuild(); } finally { polling = false; }
  }, 30000);
  recovery.unref();
  return {
    rebuild,
    status() {
      let paused = true;
      try { paused = !ready(); } catch (error) { recordError(error, '读取监听配置失败'); }
      return { paths: [...watchedPaths], error: lastError, paused };
    },
    async close() {
      closed = true;
      clearInterval(recovery);
      await chain;
      await stopWatching();
    },
  };
}
module.exports = { createLibraryWatcher, MAX_PENDING_PATHS };
