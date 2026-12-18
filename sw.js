/* AI 炼丹房 · Service Worker
 * 策略：
 *   - 页面导航：网络优先，离线回退缓存（保证内容更新能被看到）
 *   - 站内静态资源（css/js/png/webmanifest）：陈旧优先 + 后台更新
 *     —— 所以改了 JS/CSS 后必须同时做两件事：index.html 里资源 URL 的 ?v= 换新值，
 *        以及把下面的 VERSION bump 一位（仅清理本项目的旧缓存）
 *   - 本地 JSON 数据：安装时预缓存，访问时网络优先、离线回退
 *   - 云数据接口与跨域请求：不拦截
 */
const VERSION = 'v8';
const SHELL_CACHE = 'alchemy-shell-' + VERSION;
const ASSET_CACHE = 'alchemy-assets-' + VERSION;
const CACHE_PREFIXES = ['alchemy-shell-', 'alchemy-assets-'];

const SHELL = ['./', './index.html', './manifest.webmanifest'];
const ASSETS = [
  './assets/vendor/hljs-github.min.css?v=20261212-auth',
  './assets/vendor/hljs-github-dark.min.css?v=20261212-auth',
  './assets/css/style.css?v=20261212-auth',
  './assets/vendor/waline.css?v=20261212-auth',
  './assets/vendor/marked.min.js?v=20261212-auth',
  './assets/vendor/purify.min.js?v=20261212-auth',
  './assets/vendor/highlight.min.js?v=20261212-auth',
  './assets/js/config.js?v=20261212-auth',
  './assets/js/data-local.js?v=20261212-auth',
  './assets/js/util.js?v=20261212-auth',
  './assets/js/markdown.js?v=20261212-auth',
  './assets/js/api.js?v=20261212-auth',
  './assets/js/theme.js?v=20261212-auth',
  './assets/js/views.js?v=20261212-auth',
  './assets/js/ask-widget.js?v=20261212-auth',
  './assets/js/auth.js?v=20261212-auth',
  './assets/js/admin.js?v=20261212-auth',
  './assets/js/app.js?v=20261212-auth',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
];
const DATA = [
  './assets/data/articles.json',
  './assets/data/series.json',
  './assets/data/site.json',
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then(function (cache) { return cache.addAll(SHELL); }),
      caches.open(ASSET_CACHE).then(function (cache) { return cache.addAll(ASSETS.concat(DATA)); }),
    ])
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        const isOwnedCache = CACHE_PREFIXES.some(function (prefix) {
          return k.indexOf(prefix) === 0;
        });
        if (isOwnedCache && k !== SHELL_CACHE && k !== ASSET_CACHE) return caches.delete(k);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isAsset(url) {
  return /\.(css|js|png|jpg|jpeg|svg|woff2?|webmanifest)$/i.test(url.pathname);
}

function isData(url) {
  return /\/assets\/data\/(articles|series|site)\.json$/i.test(url.pathname);
}

self.addEventListener('fetch', function (event) {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;      // 跨域（含云数据接口）不拦
  if (url.pathname.indexOf('/api/') === 0) return;

  // 页面导航：网络优先
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then(function (res) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then(function (c) { c.put(req, copy); });
          return res;
        })
        .catch(function () {
          return caches.match(req).then(function (hit) {
            return hit || caches.match('./index.html');
          });
        })
    );
    return;
  }

  // 本地数据：网络优先，离线使用安装时预缓存的副本
  if (isData(url)) {
    event.respondWith(
      fetch(req)
        .then(function (res) {
          if (res && res.ok) {
            return caches.open(ASSET_CACHE)
              .then(function (c) { return c.put(req, res.clone()); })
              .then(function () { return res; });
          }
          return res;
        })
        .catch(function () {
          return caches.open(ASSET_CACHE).then(function (c) {
            return c.match(req).then(function (hit) {
              return hit || new Response('离线且本地数据未缓存：' + url.pathname, {
                status: 503,
                statusText: 'Offline',
              });
            });
          });
        })
    );
    return;
  }

  if (!isAsset(url)) return;

  // 静态资源：陈旧优先 + 后台更新
  event.respondWith(
    caches.open(ASSET_CACHE).then(function (cache) {
      return cache.match(req);
    }).then(function (hit) {
      const network = fetch(req).then(function (res) {
        if (res && res.status === 200) {
          const copy = res.clone();
          caches.open(ASSET_CACHE).then(function (c) { c.put(req, copy); });
        }
        return res;
      }).catch(function () { return hit; });
      return hit || network;
    })
  );
});
