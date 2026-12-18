const CACHE = "tnhan-pdf-v9";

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
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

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

  event.respondWith(cacheFirstAsset(request, event));
});
