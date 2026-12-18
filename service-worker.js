const CACHE = "tnhan-pdf-v10";

// Cache riêng cho bộ xử lý mã hóa PDF (qpdf.wasm + glue). KHÔNG precache:
// chỉ tải & lưu khi người dùng thực sự mở công cụ Mật khẩu (lazy-load).
const CRYPTO_CACHE = "tnhan-pdf-crypto-v1";
const CRYPTO_ASSETS = ["./vendor/qpdf.js", "./vendor/qpdf.wasm"];

const ASSETS = [
  "./index.html",
  "./css/style.css",
  "./js/theme-init.js",
  "./js/app.js",
  "./js/pdf-core.js",
  "./js/pdf-tools.js",
  "./js/pdf-extra.js",
  "./manifest.webmanifest",
  "./icons/favicon.svg",
  "./icons/logo.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/tools/merge.webp",
  "./icons/tools/split.webp",
  "./icons/tools/img-to-pdf.webp",
  "./icons/tools/pdf-to-img.webp",
  "./icons/tools/compress.webp",
  "./icons/tools/stamp.webp",
  "./icons/tools/redact.webp",
  "./icons/tools/metadata.webp",
  "./icons/tools/mix.webp",
  "./icons/tools/crop.webp",
  "./icons/tools/nup.webp",
  "./icons/tools/extract.webp",
  "./icons/tools/compare.webp",
  "./vendor/pdf-lib.min.js",
  "./vendor/jszip.min.js",
  "./vendor/pdf.min.mjs",
  "./vendor/pdf.worker.min.mjs",
];

const OFFLINE_HTML = "./index.html";

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(ASSETS.map((url) => new Request(url, { cache: "reload" })));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      // Giữ lại CACHE chính + cache mã hóa; dọn các phiên bản cũ khác.
      await Promise.all(
        keys.filter((key) => key !== CACHE && key !== CRYPTO_CACHE).map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

function isCryptoAsset(pathname) {
  return CRYPTO_ASSETS.some((asset) => pathname.endsWith(asset.replace("./", "/")));
}

// Tài nguyên mã hóa chỉ tải khi cần: cache-first trong CRYPTO_CACHE, lưu lại sau lần tải đầu.
async function cacheFirstCrypto(request) {
  const cache = await caches.open(CRYPTO_CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    return new Response("Ngoại tuyến và chưa có bản lưu của bộ xử lý mã hóa PDF.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

async function networkFirstPage(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      await cache.put(OFFLINE_HTML, response.clone());
    }
    return response;
  } catch (error) {
    const cached = (await cache.match(OFFLINE_HTML)) || (await cache.match(request, { ignoreSearch: true }));
    if (cached) return cached;
    return new Response("Ngoại tuyến và chưa có bản lưu của trang.", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

async function cacheFirstAsset(request, event) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });

  const network = fetch(request)
    .then(async (response) => {
      if (response && response.ok && response.type === "basic") {
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    event.waitUntil(network);
    return cached;
  }

  const response = await network;
  if (response) return response;

  return new Response("Ngoại tuyến và chưa có bản lưu của tài nguyên.", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirstPage(request));
    return;
  }

  if (isCryptoAsset(url.pathname)) {
    event.respondWith(cacheFirstCrypto(request));
    return;
  }

  event.respondWith(cacheFirstAsset(request, event));
});
