/* ============================================================
 * 家庭菜谱 · sw.js（Service Worker）
 * ------------------------------------------------------------
 * 作用：把页面必需的静态文件预缓存到浏览器里，之后所有同源 GET
 * 请求都先查缓存，命中就直接返回；这样断网时页面也能打开。
 *
 * 注意：这里是「缓存优先」策略。以后修改了 index.html / app.js /
 * style.css / manifest.json 并重新部署时，请把下面的 CACHE_NAME
 * 版本号加一（例如改成 family-menu-v2），否则用户可能继续看到
 * 旧缓存里的文件。
 * ============================================================ */

const CACHE_NAME = 'family-menu-v3';

// 预缓存清单。路径都使用相对路径，部署在子目录下也能正常工作。
const PRECACHE_URLS = [
  './index.html',
  './app.js',
  './style.css',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './vendor/family-menu-libs.js',
];

// 离线打开根路径（./）时，回退到缓存里的首页。
const INDEX_URL = new URL('./index.html', self.location.href).href;

// 安装：先把需要的文件全部放进缓存，再跳过等待直接激活。
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

// 激活：删除旧版本缓存，并接管当前页面。
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter((cacheName) => cacheName !== CACHE_NAME)
            .map((cacheName) => caches.delete(cacheName))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // 只处理同源的 GET 请求；其他请求交给浏览器默认行为。
  if (request.method !== 'GET') return;
  const requestUrl = new URL(request.url);
  if (requestUrl.origin !== self.location.origin) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);

      // 第一步永远先查缓存（忽略查询参数，避免带 ?utm=... 时缓存失效）。
      const cachedResponse = await cache.match(request, { ignoreSearch: true });
      if (cachedResponse) return cachedResponse;

      // 缓存里没有的页面导航请求：回退到已缓存的首页。
      // 这样从主屏幕启动、访问 ./ 或带参数的链接时，离线也能打开。
      if (request.mode === 'navigate') {
        const fallbackPage = await cache.match(INDEX_URL);
        if (fallbackPage) return fallbackPage;
      }

      // 缓存和回退都没有时，才走网络。
      return fetch(request);
    })()
  );
});
