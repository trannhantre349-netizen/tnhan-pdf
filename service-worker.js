const CACHE = "tnhan-pdf-v21";

// Cache riêng cho bộ xử lý mã hóa PDF (qpdf.wasm + glue). KHÔNG precache:
// chỉ tải & lưu khi người dùng thực sự mở công cụ Mật khẩu (lazy-load).
const CRYPTO_CACHE = "tnhan-pdf-crypto-v1";
const CRYPTO_ASSETS = ["./vendor/qpdf.js", "./vendor/qpdf.wasm"];

// Các cache PHẢI giữ lại qua mỗi lần nâng cấp phiên bản (không xóa nhầm).
const KEEP_CACHES = [CACHE, CRYPTO_CACHE];

// File chia sẻ (share_target) được lưu tạm trong IndexedDB để giữ nguyên tên
// file tiếng Việt có dấu, rồi xóa ngay sau khi trang đọc xong.
const SHARE_DB = "tnhan-pdf-share";
const SHARE_STORE = "files";
const SHARE_KEY = "latest";

const ASSETS = [
  "./index.html",
  "./css/style.css",
  "./js/theme-init.js",
  "./js/app.js",
  "./js/pdf-core.js",
  "./js/pdf-tools.js",
  "./js/pdf-security.js",
  "./js/pdf-audit.js",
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
        keys.filter((key) => !KEEP_CACHES.includes(key)).map((key) => caches.delete(key))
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

/* --------------------------- Nhận file chia sẻ --------------------------- */

// Đường dẫn share-target, tính theo scope để chạy đúng ở cả "/" và "/tnhan-pdf/".
function shareTargetPath() {
  try {
    return new URL("./share-target", self.registration.scope).pathname;
  } catch (error) {
    return "/share-target";
  }
}

function openShareDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(SHARE_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(SHARE_STORE)) db.createObjectStore(SHARE_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveSharedFile(record) {
  const db = await openShareDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE, "readwrite");
      tx.objectStore(SHARE_STORE).put(record, SHARE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function isPdfBuffer(buffer) {
  const head = new Uint8Array(buffer.slice(0, 5));
  // "%PDF-" (0x25 0x50 0x44 0x46 0x2D)
  return head.length >= 5 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 && head[4] === 0x2d;
}

function shareRedirect(query) {
  // Dùng Response thủ công để gắn Cache-Control: no-store — nếu không, Chrome có thể
  // lưu lại phản hồi 303 do service worker sinh và trả nhầm đích cho các POST sau.
  return new Response(null, {
    status: 303,
    headers: {
      Location: new URL(`./?shared=${query}`, self.registration.scope).href,
      "Cache-Control": "no-store, no-cache, must-revalidate",
    },
  });
}

async function handleShareTarget(request) {
  try {
    const formData = await request.formData();
    const file = formData.get("pdf");
    if (!file || typeof file !== "object" || typeof file.arrayBuffer !== "function") {
      return shareRedirect("error");
    }
    const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
    if (!isPdf) return shareRedirect("error");
    const buffer = await file.arrayBuffer();
    if (!isPdfBuffer(buffer)) return shareRedirect("error");
    await saveSharedFile({
      name: file.name || "chia-se.pdf",
      type: file.type || "application/pdf",
      lastModified: file.lastModified || Date.now(),
      size: buffer.byteLength,
      blob: new Blob([buffer], { type: file.type || "application/pdf" }),
    });
    return shareRedirect("1");
  } catch (error) {
    return shareRedirect("error");
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;

  // Bỏ qua sớm các URL không phải http(s) (chrome-extension://, moz-extension://,
  // data:, blob:…) để tránh gọi nhầm vào Cache API.
  if (!request.url.startsWith("http")) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.method === "POST" && url.pathname === shareTargetPath()) {
    event.respondWith(handleShareTarget(request));
    return;
  }

  if (request.method !== "GET") return;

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
