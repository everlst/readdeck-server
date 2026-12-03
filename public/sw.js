const CACHE_NAME = 'readdeck-v2-detail-5';
const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/system-settings.js',
  '/system-settings.css',
  '/detail-preferences.js',
  '/detail-presentation.css',
  '/vendor/epub.min.js',
  '/vendor/jszip.min.js',
  '/fonts/reader-plus-kai-punctuation.ttf',
  '/manifest.json',
  '/icon-192.svg'
];
const STATIC_ASSET_SET = new Set(STATIC_ASSETS);

// 安装：缓存静态资源
self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS))
  );
  self.skipWaiting();
});

// 激活：清理旧缓存
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys
        .filter(k => k !== CACHE_NAME)
        .map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// 请求策略：
// - API 普通请求：网络直连（不缓存）
// - API 图片同样重新验证权限，不在 Service Worker 中保存
// - 页面导航：网络优先，离线回退 index.html
// - 其他静态资源：stale-while-revalidate（先读缓存，再后台更新）
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;

  const url = new URL(e.request.url);

  // 非同源请求直接交回浏览器默认处理（不拦截、不缓存外部资源）
  if (url.origin !== self.location.origin) return;

  // API（含大小写变形）与健康检查请求始终走网络（保持鉴权与实时探活，绝不落盘缓存）
  const lowerPath = url.pathname.toLowerCase();
  if (lowerPath === '/api' || lowerPath.startsWith('/api/') || lowerPath === '/health') {
    e.respondWith(fetch(e.request));
    return;
  }

  const offlineResponse = () => new Response('Offline', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });

  // 页面导航：优先拿最新 HTML，失败再读缓存
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).then(response => {
        const contentType = response?.headers?.get('content-type') || '';
        if (response && response.status === 200 && contentType.includes('text/html')) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put('/index.html', clone));
        }
        return response;
      }).catch(async () => {
        const cached = await caches.match('/index.html', { ignoreSearch: true });
        return cached || offlineResponse();
      })
    );
    return;
  }

  // 非显式白名单路径一律直连网络且绝不写入缓存，防止未知路径或含凭据响应跨会话残留
  if (!STATIC_ASSET_SET.has(url.pathname)) {
    e.respondWith(fetch(e.request).catch(() => offlineResponse()));
    return;
  }

  // 白名单静态资源：先精确匹配完整 URL（保留 ?v= 版本参数），仅在离线且精确缺失时回退 ignoreSearch 预缓存
  e.respondWith(
    caches.match(e.request).then(exactCached => {
      const networkFetch = fetch(e.request).then(response => {
        if (response && response.status === 200 && response.type !== 'opaque' && response.type !== 'error') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(e.request, clone));
        }
        return response;
      }).catch(async () => {
        if (exactCached) return exactCached;
        const fallbackCached = await caches.match(e.request, { ignoreSearch: true });
        return fallbackCached || offlineResponse();
      });

      return exactCached || networkFetch;
    })
  );
});
