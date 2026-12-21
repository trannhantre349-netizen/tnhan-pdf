import * as core from "./pdf-core.js";
import * as advancedTools from "./pdf-tools.js";
import * as extraTools from "./pdf-extra.js";
import * as cryptoTools from "./pdf-crypto.js";
import * as auditTools from "./pdf-audit.js";

const THEME_KEY = "tnhan-pdf-theme";
const TOOLS = [
  "merge",
  "organize",
  "images",
  "pdf2img",
  "compress",
  "watermark",
  "redact",
  "meta",
  "mix",
  "crop",
  "nup",
  "extract",
  "compare",
  "crypto",
  "audit",
  "blank",
  "resize",
];
const MB = 1024 * 1024;
const SVG_NS = "http://www.w3.org/2000/svg";
const RANGE_DEFAULT_HINT = "Tính theo thứ tự trang hiện tại sau khi xoay / xóa / sắp xếp. Mỗi dải thành một PDF riêng.";
const TOAST_ICONS = {
  success: "check-circle",
  error: "alert",
  warn: "alert",
  info: "shield",
};

/* Các công cụ có thể xuất ra một file PDF trong bộ nhớ RAM để chuyền tiếp. */
const CHAIN_SOURCE_TOOLS = ["merge", "organize", "images", "compress", "watermark", "redact", "meta", "mix", "crop", "nup", "blank", "resize"];

/* Các công cụ nhận PDF đầu vào, dùng cho cụm nút “Chuyển sang…”. */
const CHAIN_TARGETS = [
  { tool: "compress", label: "Nén" },
  { tool: "crop", label: "Cắt lề" },
  { tool: "watermark", label: "Đóng dấu" },
  { tool: "redact", label: "Che thông tin" },
  { tool: "organize", label: "Tách/Sắp xếp" },
  { tool: "mix", label: "Trộn/Đảo" },
  { tool: "nup", label: "Ghép N-up" },
  { tool: "meta", label: "Metadata" },
  { tool: "crypto", label: "Mật khẩu" },
  { tool: "blank", label: "Lọc trang trắng" },
  { tool: "resize", label: "Chuẩn khổ" },
];

/* Các công cụ có thể mở trực tiếp file PDF vừa nhận từ hệ thống / chia sẻ. */
const RECEIVED_TOOLS = [
  { tool: "organize", label: "Sắp xếp & Tách" },
  { tool: "compress", label: "Nén" },
  { tool: "watermark", label: "Dấu & Chữ ký" },
  { tool: "crop", label: "Cắt lề" },
  { tool: "meta", label: "Metadata" },
  { tool: "extract", label: "Trích xuất" },
  { tool: "crypto", label: "Mật khẩu PDF" },
  { tool: "blank", label: "Lọc trang trắng" },
  { tool: "resize", label: "Chuẩn khổ in" },
];

/* Bộ lưu tạm file chia sẻ (share_target) — trùng tên với phía service-worker.js. */
const SHARE_DB = "tnhan-pdf-share";
const SHARE_STORE = "files";
const SHARE_KEY = "latest";

const LIMITS = (() => {
  const mobile = core.isLikelyMobile();
  return {
    mobile,
    pdfFile: (mobile ? 80 : 200) * MB,
    pdfTotal: (mobile ? 160 : 500) * MB,
    imageFile: (mobile ? 20 : 50) * MB,
    imageTotal: (mobile ? 120 : 300) * MB,
    warnFile: (mobile ? 20 : 50) * MB,
    warnTotal: (mobile ? 60 : 150) * MB,
  };
})();

const state = {
  activeTool: "merge",
  busy: false,
  job: null,
  jobId: 0,
  urls: new Set(),
  results: {},
  received: null,
  merge: { items: [], nextId: 1 },
  organize: {
    file: null,
    bytes: null,
    handle: null,
    token: 0,
    pages: [],
    cards: new Map(),
    observer: null,
    nextPageId: 1,
    blankScan: {
      running: false,
      sensitivity: 50,
      ratios: new Map(),
      flagged: new Set(),
      selected: new Set(),
      scanned: false,
    },
  },
  images: { items: [], nextId: 1, selectedId: null },
  pdf2img: { file: null, bytes: null, handle: null, token: 0, info: null, numPages: 0 },
};

// Cấu hình bộ lọc nền scan đang chỉnh trên form (chưa áp dụng vào ảnh).
const imagesFilterDraft = { mode: "color", level: 35, brightness: 0 };
let filterPreviewToken = 0;

// Hàm kích hoạt tab, được gán trong initTabs để dùng cho tính năng chuyền file.
let activateTool = null;

/* ------------------------------ Helpers ------------------------------ */

function $(selector, root = document) {
  return root.querySelector(selector);
}

function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function createIcon(name) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function createButton(options = {}) {
  const button = document.createElement("button");
  button.type = options.type || "button";
  if (options.className) button.className = options.className;
  if (options.title) button.title = options.title;
  if (options.label) button.setAttribute("aria-label", options.label);
  if (options.dataset) {
    Object.keys(options.dataset).forEach((key) => {
      const value = options.dataset[key];
      if (value !== undefined && value !== null) button.dataset[key] = String(value);
    });
  }
  if (options.icon) button.appendChild(createIcon(options.icon));
  if (options.text) button.appendChild(document.createTextNode(options.text));
  return button;
}

function iconButton({ icon, label, title, className = "", dataset, disabled = false }) {
  const button = createButton({
    className: `icon-btn ${className}`.trim(),
    icon,
    label,
    title: title || label,
    dataset,
  });
  button.disabled = disabled;
  return button;
}

function getRadio(name) {
  const checked = document.querySelector(`input[name="${name}"]:checked`);
  return checked ? checked.value : "";
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  let text = value.toFixed(digits).replace(".", ",");
  if (text.includes(",")) text = text.replace(/0+$/, "").replace(/,$/, "");
  return `${text} ${units[unitIndex]}`;
}

function removeExtension(name) {
  return String(name || "").replace(/\.[^.]+$/, "");
}

function isPdfFile(file) {
  return Boolean(file) && ((file.type || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(file.name || ""));
}

function fileFingerprint(file) {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

async function hasPdfHeader(file) {
  try {
    const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
    for (let index = 0; index <= head.length - 5; index += 1) {
      if (
        head[index] === 0x25 &&
        head[index + 1] === 0x50 &&
        head[index + 2] === 0x44 &&
        head[index + 3] === 0x46 &&
        head[index + 4] === 0x2d
      ) {
        return true;
      }
    }
    return false;
  } catch (error) {
    return false;
  }
}

function trackUrl(url) {
  state.urls.add(url);
  return url;
}

function revokeUrl(url) {
  if (!url) return;
  state.urls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch (error) {
    // Ignore already-revoked URLs.
  }
}

function ensureIdle() {
  if (!state.busy) return true;
  showToast("Đang xử lý. Vui lòng đợi hoặc bấm “Xóa file / Làm mới” để hủy.", "info");
  return false;
}

function makeAbortError() {
  const error = new Error("Đã hủy xử lý.");
  error.name = "AbortError";
  return error;
}

/* ------------------------------- Theme ------------------------------- */

function applyThemeLabel() {
  const root = document.documentElement;
  const button = $("#theme-toggle");
  const meta = $("#meta-theme-color");
  const isDark = root.dataset.theme === "dark";
  const label = isDark ? "Chuyển sang giao diện sáng" : "Chuyển sang giao diện tối";
  if (button) {
    button.setAttribute("aria-label", label);
    button.title = label;
  }
  if (meta) meta.setAttribute("content", isDark ? "#07141c" : "#f4f7fb");
}

function initTheme() {
  const button = $("#theme-toggle");
  if (button) {
    button.addEventListener("click", () => {
      const root = document.documentElement;
      const next = root.dataset.theme === "dark" ? "light" : "dark";
      root.dataset.theme = next;
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch (error) {
        // Theme still applies for this session when storage is unavailable.
      }
      applyThemeLabel();
    });
  }
  applyThemeLabel();

  const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  if (media && typeof media.addEventListener === "function") {
    media.addEventListener("change", (event) => {
      let stored = null;
      try {
        stored = window.localStorage.getItem(THEME_KEY);
      } catch (error) {
        stored = null;
      }
      if (stored !== "light" && stored !== "dark") {
        document.documentElement.dataset.theme = event.matches ? "dark" : "light";
        applyThemeLabel();
      }
    });
  }
}

/* ------------------------------- Toasts ------------------------------- */

function showToast(message, kind = "info", timeout) {
  const region = $("#toasts");
  if (!region) return;
  const type = ["success", "error", "warn", "info"].includes(kind) ? kind : "info";
  const node = createEl("div", `toast toast-${type}`);
  node.setAttribute("role", type === "error" ? "alert" : "status");

  const iconWrap = createEl("span", "toast-icon");
  iconWrap.appendChild(createIcon(TOAST_ICONS[type]));
  const text = createEl("span", "toast-message", String(message));
  const close = createButton({ className: "toast-close", icon: "x", label: "Đóng thông báo" });

  let dismissed = false;
  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    node.classList.add("is-leaving");
    window.setTimeout(() => node.remove(), 190);
  };

  close.addEventListener("click", dismiss);
  node.append(iconWrap, text, close);
  region.appendChild(node);
  while (region.children.length > 3) {
    region.firstElementChild.remove();
  }

  const duration = timeout || (type === "error" ? 6500 : type === "warn" ? 7000 : 4200);
  window.setTimeout(dismiss, duration);
}

/* --------------------------- Errors & progress --------------------------- */

function setError(key, message) {
  $$(`[data-error="${key}"]`).forEach((node) => {
    node.textContent = message || "";
    node.hidden = !message;
  });
}

function clearError(key) {
  setError(key, "");
}

function showProgress(tool, update = {}) {
  const box = $(`[data-progress="${tool}"]`);
  if (!box) return;
  box.hidden = false;
  const bar = box.querySelector("progress");
  if (bar) bar.value = Number.isFinite(update.percent) ? update.percent : 0;
  const label = box.querySelector('[data-role="progress-label"]');
  if (label) label.textContent = update.label || "Đang xử lý…";
}

function hideProgress(tool) {
  const box = $(`[data-progress="${tool}"]`);
  if (box) box.hidden = true;
}

/* ------------------------------ Results ------------------------------ */

function revokeResultUrl(tool) {
  const entry = state.results[tool];
  if (entry && entry.url) {
    revokeUrl(entry.url);
    entry.url = null;
  }
}

function clearResult(tool) {
  revokeResultUrl(tool);
  state.results[tool] = null;
  const container = $(`[data-result="${tool}"]`);
  if (container) {
    container.replaceChildren();
    container.hidden = true;
  }
}

function chainTargetsFor(tool, blob, filename) {
  if (!CHAIN_SOURCE_TOOLS.includes(tool)) return [];
  const isPdf = Boolean(blob) && (blob.type === "application/pdf" || /\.pdf$/i.test(String(filename || "")));
  if (!isPdf) return [];
  return CHAIN_TARGETS.filter((target) => target.tool !== tool);
}

function setResult(tool, result) {
  revokeResultUrl(tool);
  state.results[tool] = { blob: result.blob, filename: result.filename, url: null };
  const container = $(`[data-result="${tool}"]`);
  if (!container) return;

  const card = createEl("div", "result-card");
  const info = createEl("div", "result-info");
  const iconWrap = createEl("span", "result-icon");
  iconWrap.appendChild(createIcon("check-circle"));
  const copy = createEl("div", "result-copy");
  copy.append(
    createEl("span", "result-eyebrow", "Sẵn sàng để tải"),
    createEl("strong", "result-name", result.filename),
    createEl("span", "result-meta", result.meta || "")
  );
  info.append(iconWrap, copy);

  const actions = createEl("div", "result-actions");
  const button = createButton({
    className: "btn btn-primary",
    icon: "download",
    text: "Tải xuống",
    dataset: { action: "download", tool },
  });
  button.addEventListener("click", () => downloadResult(tool));
  actions.appendChild(button);

  // Cụm nút “Chuyển sang…” để đưa file PDF vừa tạo sang công cụ khác mà không cần tải về.
  const targets = chainTargetsFor(tool, result.blob, result.filename);
  if (targets.length) {
    const chain = createEl("div", "chain-actions");
    chain.appendChild(createEl("span", "chain-label", "Chuyển sang…"));
    const row = createEl("div", "chain-buttons");
    targets.forEach((target) => {
      const chainButton = createButton({
        className: "chain-btn",
        text: target.label,
        label: `Chuyển file vừa tạo sang ${target.label}`,
        dataset: { action: "chain", tool, target: target.tool },
      });
      chainButton.addEventListener("click", () => transferResult(tool, target.tool));
      row.appendChild(chainButton);
    });
    chain.appendChild(row);
    actions.appendChild(chain);
  }

  card.append(info, actions);
  container.replaceChildren(card);
  container.hidden = false;
}

/* Chuyền file: lấy PDF đang giữ trong RAM, nạp thẳng vào công cụ đích rồi mở tab đó. */
async function feedFileToTool(tool, file) {
  switch (tool) {
    case "organize":
      await handleOrganizeFile(file);
      return true;
    case "compress":
    case "watermark":
    case "redact":
    case "meta":
      return advancedTools.loadResultFile(tool, file);
    case "mix":
    case "crop":
    case "nup":
    case "extract":
      return extraTools.loadResultFile(tool, file);
    case "crypto":
      return cryptoTools.loadResultFile(tool, file);
    default:
      return false;
  }
}

async function transferResult(sourceTool, targetTool) {
  if (!ensureIdle()) return;
  const entry = state.results[sourceTool];
  if (!entry || !entry.blob) {
    showToast("Không còn dữ liệu trong bộ nhớ để chuyển. Hãy xuất lại file rồi thử lại.", "error");
    return;
  }
  const target = CHAIN_TARGETS.find((item) => item.tool === targetTool);
  if (!target) return;

  const filename = /\.pdf$/i.test(entry.filename || "")
    ? entry.filename
    : `${removeExtension(entry.filename || "tai-lieu")}.pdf`;
  let file;
  try {
    file = new File([entry.blob], filename, { type: "application/pdf", lastModified: Date.now() });
  } catch (error) {
    showToast("Không tạo được file tạm từ bộ nhớ.", "error");
    return;
  }

  if (activateTool) activateTool(targetTool);
  showToast(`Đang chuyển “${filename}” sang ${target.label}…`, "info");

  try {
    const ok = await feedFileToTool(targetTool, file);
    if (!ok) showToast(`Không thể nạp file vào công cụ ${target.label}.`, "error");
  } catch (error) {
    showToast(core.toFriendlyError(error).message, "error");
  }
}

/* ------------------- Nhận file (file_handlers / share_target) ------------------- */

// Mở IndexedDB lưu tạm file chia sẻ (giữ nguyên tên file tiếng Việt có dấu).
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

// Đọc bản lưu tạm rồi xóa ngay để không chiếm dung lượng lâu dài.
function readAndClearSharedFile() {
  return openShareDb().then(
    (db) =>
      new Promise((resolve) => {
        let record = null;
        let tx;
        try {
          tx = db.transaction(SHARE_STORE, "readwrite");
        } catch (error) {
          db.close();
          resolve(null);
          return;
        }
        const store = tx.objectStore(SHARE_STORE);
        const request = store.get(SHARE_KEY);
        request.onsuccess = () => {
          record = request.result || null;
          try {
            store.delete(SHARE_KEY);
          } catch (error) {
            // Xóa bản tạm là thao tác tốt nhất có thể, bỏ qua lỗi.
          }
        };
        request.onerror = () => {
          record = null;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(record);
        };
        tx.onerror = () => {
          db.close();
          resolve(null);
        };
        tx.onabort = () => {
          db.close();
          resolve(null);
        };
      })
  );
}

function renderReceivedTools() {
  const container = $("#file-received-tools");
  if (!container) return;
  container.replaceChildren();
  RECEIVED_TOOLS.forEach((item) => {
    const button = createButton({
      className: "btn btn-ghost btn-sm",
      text: item.label,
      label: `Mở file vừa nhận bằng công cụ ${item.label}`,
      dataset: { receivedTool: item.tool },
    });
    button.addEventListener("click", () => openReceivedInTool(item.tool));
    container.appendChild(button);
  });
}

// Hiện thanh thông báo file PDF vừa nhận kèm nút mở nhanh bằng công cụ.
function showReceivedFile(file) {
  if (!file) return;
  state.received = file;
  const section = $("#file-received");
  const name = $("#file-received-name");
  const meta = $("#file-received-meta");
  if (name) name.textContent = file.name || "chia-se.pdf";
  if (meta) meta.textContent = `${formatBytes(file.size)} · PDF · sẵn sàng trong bộ nhớ`;
  renderReceivedTools();
  if (section) section.hidden = false;
}

async function openReceivedInTool(tool) {
  const file = state.received;
  if (!file) {
    showToast("Không còn file vừa nhận trong bộ nhớ.", "error");
    return;
  }
  if (!ensureIdle()) return;
  const target = RECEIVED_TOOLS.find((item) => item.tool === tool);
  const label = target ? target.label : tool;
  if (activateTool) activateTool(tool);
  try {
    const ok = await feedFileToTool(tool, file);
    if (ok) showToast(`Đã mở “${file.name}” trong công cụ ${label}.`, "success");
    else showToast(`Không thể nạp file vào công cụ ${label}.`, "error");
  } catch (error) {
    showToast(core.toFriendlyError(error).message, "error");
  }
}

function initReceivedBar() {
  const close = $("#file-received-close");
  if (close) {
    close.addEventListener("click", () => {
      const section = $("#file-received");
      if (section) section.hidden = true;
    });
  }
}

// Xử lý tham số ?shared=1 (thành công) / ?shared=error khi trang được mở sau chia sẻ.
function handleSharedQuery() {
  let params;
  try {
    params = new URLSearchParams(window.location.search);
  } catch (error) {
    return;
  }
  if (!params.has("shared")) return;
  const value = params.get("shared");
  try {
    window.history.replaceState(null, "", window.location.pathname + window.location.hash);
  } catch (error) {
    // Việc xóa query là tùy chọn.
  }
  if (value === "error") {
    showToast("Không nhận được file PDF hợp lệ từ chia sẻ.", "error");
    return;
  }
  if (value !== "1") return;
  readAndClearSharedFile()
    .then((record) => {
      if (!record || !record.blob) {
        showToast("Không tìm thấy file vừa chia sẻ. Hãy thử chia sẻ lại.", "error");
        return;
      }
      const file = new File([record.blob], record.name || "chia-se.pdf", {
        type: record.type || "application/pdf",
        lastModified: record.lastModified || Date.now(),
      });
      showReceivedFile(file);
      showToast(`Đã nhận “${file.name}” từ chia sẻ.`, "success");
    })
    .catch(() => {
      showToast("Không đọc được file vừa chia sẻ.", "error");
    });
}

// file_handlers (khai báo trong manifest) — desktop Chromium khi cài PWA.
function initLaunchQueue() {
  if (!("launchQueue" in window) || typeof window.launchQueue.setConsumer !== "function") return;
  window.launchQueue.setConsumer((launchParams) => {
    (async () => {
      try {
        const handles = launchParams && Array.isArray(launchParams.files) ? launchParams.files : [];
        if (!handles.length) return;
        const handle = handles[0];
        if (!handle || typeof handle.getFile !== "function") {
          showToast("Không đọc được file vừa mở bằng ứng dụng.", "error");
          return;
        }
        const file = await handle.getFile();
        if (!isPdfFile(file)) {
          showToast("Ứng dụng chỉ nhận file PDF.", "error");
          return;
        }
        showReceivedFile(file);
        showToast(`Đã nhận “${file.name}” từ hệ thống.`, "success");
      } catch (error) {
        showToast("Không đọc được file vừa mở bằng ứng dụng.", "error");
      }
    })();
  });
}

function downloadResult(tool) {
  const entry = state.results[tool];
  if (!entry) return;
  try {
    if (!entry.url) entry.url = trackUrl(URL.createObjectURL(entry.blob));
    const anchor = document.createElement("a");
    anchor.href = entry.url;
    anchor.download = entry.filename;
    anchor.rel = "noopener";
    anchor.className = "sr-only";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    showToast(`Đang tải xuống “${entry.filename}”.`, "success");
  } catch (error) {
    showToast(core.toFriendlyError(error).message, "error");
  }
}

/* ----------------------------- Job runner ----------------------------- */

function canGenerate(tool) {
  switch (tool) {
    case "merge":
      return state.merge.items.length > 0;
    case "organize":
      return Boolean(state.organize.bytes) && state.organize.pages.some((page) => !page.deleted);
    case "images":
      return state.images.items.length > 0;
    case "pdf2img":
      return Boolean(state.pdf2img.bytes);
    case "compress":
    case "watermark":
    case "redact":
    case "meta":
      return advancedTools.canGenerate(tool);
    case "mix":
    case "crop":
    case "nup":
    case "extract":
    case "blank":
    case "resize":
      return extraTools.canGenerate(tool);
    case "crypto":
      return cryptoTools.canGenerate(tool);
    case "audit":
      return auditTools.canGenerate(tool);
    default:
      return false;
  }
}

function refreshGenerateButtons() {
  TOOLS.forEach((tool) => {
    $$(`[data-action="generate"][data-tool="${tool}"]`).forEach((button) => {
      button.disabled = state.busy || !canGenerate(tool);
    });
  });
  refreshOrganizeAuxButtons();
}

async function runJob(tool, work) {
  if (state.busy) {
    showToast("Đang có tác vụ xử lý. Vui lòng đợi hoặc bấm “Xóa file / Làm mới” để hủy.", "info");
    return;
  }
  state.busy = true;
  const controller = new AbortController();
  const jobId = state.jobId + 1;
  state.jobId = jobId;
  state.job = controller;

  clearError(tool);
  clearResult(tool);
  showProgress(tool, { percent: 0, label: "Đang chuẩn bị…" });
  refreshGenerateButtons();

  const onProgress = (update) => {
    if (state.jobId === jobId) showProgress(tool, update || {});
  };

  try {
    const result = await work({ signal: controller.signal, onProgress, jobId });
    if (controller.signal.aborted || state.jobId !== jobId) return;
    hideProgress(tool);
    setResult(tool, result);
    showToast(result.toast || "Hoàn tất! File đã sẵn sàng để tải.", "success");
  } catch (error) {
    if ((error && error.name === "AbortError") || controller.signal.aborted || state.jobId !== jobId) return;
    const friendly = core.toFriendlyError(error);
    hideProgress(tool);
    setError(tool, friendly.message);
    showToast(friendly.message, "error");
  } finally {
    if (state.jobId === jobId) {
      state.busy = false;
      state.job = null;
      refreshGenerateButtons();
    }
  }
}

/* ------------------------------- Tabs ------------------------------- */

function initTabs() {
  const tabs = $$(".tool-tab");

  $$(".tab-sticker").forEach((img) => {
    const iconBox = img.closest(".tab-icon");
    if (!iconBox) return;
    const showFallback = () => iconBox.classList.add("no-sticker");
    img.addEventListener("error", showFallback);
    if (img.complete && img.naturalWidth === 0) showFallback();
  });

  const activate = (tool, options = {}) => {
    if (!TOOLS.includes(tool)) return;
    state.activeTool = tool;
    tabs.forEach((tab) => {
      const selected = tab.dataset.tool === tool;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && options.focus) tab.focus();
    });
    TOOLS.forEach((name) => {
      const panel = document.getElementById(`panel-${name}`);
      if (panel) panel.hidden = name !== tool;
    });
    if (options.updateHash !== false) {
      try {
        const suffix = tool === "merge" ? window.location.pathname + window.location.search : `#${tool}`;
        window.history.replaceState(null, "", suffix);
      } catch (error) {
        // Hash sync is optional (for example on file://).
      }
    }
  };
  activateTool = activate;

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activate(tab.dataset.tool));
    tab.addEventListener("keydown", (event) => {
      let target = null;
      if (event.key === "ArrowRight" || event.key === "ArrowDown") target = tabs[(index + 1) % tabs.length];
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") target = tabs[(index - 1 + tabs.length) % tabs.length];
      else if (event.key === "Home") target = tabs[0];
      else if (event.key === "End") target = tabs[tabs.length - 1];
      if (target) {
        event.preventDefault();
        activate(target.dataset.tool, { focus: true });
      }
    });
  });

  window.addEventListener("hashchange", () => {
    const tool = window.location.hash.replace(/^#/, "");
    if (TOOLS.includes(tool)) activate(tool, { updateHash: false });
  });

  const initial = window.location.hash.replace(/^#/, "");
  activate(TOOLS.includes(initial) ? initial : "merge", { updateHash: false });
}

/* ----------------------------- Dropzones ----------------------------- */

function bindDropzone(tool, input, onFiles, zoneKey) {
  const panel = document.getElementById(`panel-${tool}`);
  if (!panel) return;
  const zone = $(`[data-dropzone="${zoneKey || tool}"]`, panel);
  if (!zone) return;

  zone.addEventListener("click", () => {
    if (!ensureIdle()) return;
    input.click();
  });

  input.addEventListener("change", () => {
    const files = Array.from(input.files || []);
    input.value = "";
    if (!files.length) return;
    if (!ensureIdle()) return;
    onFiles(files);
  });

  const stop = (event) => {
    event.preventDefault();
    event.stopPropagation();
  };

  zone.addEventListener("dragenter", (event) => {
    stop(event);
    if (!state.busy) zone.classList.add("is-dragging");
  });

  zone.addEventListener("dragover", (event) => {
    stop(event);
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!state.busy) zone.classList.add("is-dragging");
  });

  zone.addEventListener("dragleave", (event) => {
    event.preventDefault();
    if (!event.relatedTarget || !zone.contains(event.relatedTarget)) {
      zone.classList.remove("is-dragging");
    }
  });

  zone.addEventListener("drop", (event) => {
    stop(event);
    zone.classList.remove("is-dragging");
    if (!ensureIdle()) return;
    const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
    if (files.length) onFiles(files);
  });
}

function fillLimitHints() {
  const pdfHint = `PDF · tối đa ${formatBytes(LIMITS.pdfFile)}/file · tổng ${formatBytes(LIMITS.pdfTotal)} khi gộp`;
  const imageHint = `JPG, PNG, WebP · tối đa ${formatBytes(LIMITS.imageFile)}/ảnh · tổng ${formatBytes(LIMITS.imageTotal)}`;
  $$('[data-limit-hint="pdf"]').forEach((node) => {
    node.textContent = pdfHint;
  });
  $$('[data-limit-hint="image"]').forEach((node) => {
    node.textContent = imageHint;
  });
}

function warnIfLarge(totalBytes, hasSingleLargeFile) {
  if (hasSingleLargeFile || totalBytes >= LIMITS.warnTotal) {
    showToast(
      `Dữ liệu khá lớn (${formatBytes(totalBytes)}). Trên iPhone nên đóng bớt tab khác và xử lý từng phần để tránh hết bộ nhớ.`,
      "warn"
    );
  }
}

/* ------------------------------- 1. MERGE ------------------------------- */

function renderMergeList() {
  const list = $("#merge-list");
  const empty = $('[data-role="merge-empty"]');
  const items = state.merge.items;
  if (!list) return;
  list.replaceChildren();
  if (empty) empty.hidden = items.length > 0;

  items.forEach((item, index) => {
    const row = createEl("li", "file-row");
    row.appendChild(createEl("span", "file-index", String(index + 1)));

    const info = createEl("div", "file-info");
    info.append(createEl("span", "file-name", item.name), createEl("span", "file-meta", formatBytes(item.size)));

    const actions = createEl("div", "file-actions");
    actions.append(
      iconButton({
        icon: "arrow-up",
        label: `Đưa “${item.name}” lên trước`,
        title: "Lên trước",
        dataset: { action: "merge-up", id: item.id },
        disabled: index === 0,
      }),
      iconButton({
        icon: "arrow-down",
        label: `Đưa “${item.name}” xuống sau`,
        title: "Xuống sau",
        dataset: { action: "merge-down", id: item.id },
        disabled: index === items.length - 1,
      }),
      iconButton({
        icon: "x",
        label: `Xóa “${item.name}” khỏi danh sách`,
        title: "Xóa khỏi danh sách",
        className: "danger",
        dataset: { action: "merge-remove", id: item.id },
      })
    );

    row.append(info, actions);
    list.appendChild(row);
  });

  updateMergeSummary();
}

function updateMergeSummary() {
  const items = state.merge.items;
  const total = items.reduce((sum, item) => sum + item.size, 0);
  const countEl = $('[data-role="merge-count"]');
  const summaryEl = $('[data-role="merge-summary"]');
  if (countEl) countEl.textContent = items.length ? `${items.length} file · ${formatBytes(total)}` : "Chưa có file nào";
  if (summaryEl) {
    summaryEl.textContent = items.length
      ? `${items.length} file sẽ được gộp theo thứ tự trên · tổng ${formatBytes(total)}.`
      : "Chưa có file nào được chọn.";
  }
  refreshGenerateButtons();
}

function initMerge() {
  const input = $("#merge-input");
  const list = $("#merge-list");
  const addButton = $('[data-action="merge-add"]');

  bindDropzone("merge", input, addMergeFiles);

  if (addButton) {
    addButton.addEventListener("click", () => {
      if (ensureIdle()) input.click();
    });
  }

  if (list) {
    list.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button || !ensureIdle()) return;
      const id = Number(button.dataset.id);
      const items = state.merge.items;
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return;
      const action = button.dataset.action;

      if (action === "merge-up" && index > 0) {
        [items[index - 1], items[index]] = [items[index], items[index - 1]];
      } else if (action === "merge-down" && index < items.length - 1) {
        [items[index + 1], items[index]] = [items[index], items[index + 1]];
      } else if (action === "merge-remove") {
        items.splice(index, 1);
      } else {
        return;
      }
      renderMergeList();
    });
  }

  const generateButton = $('[data-action="generate"][data-tool="merge"]');
  if (generateButton) generateButton.addEventListener("click", generateMerge);
  renderMergeList();
}

async function addMergeFiles(fileList) {
  const items = state.merge.items;
  const existing = new Set(items.map((item) => fileFingerprint(item.file)));
  let total = items.reduce((sum, item) => sum + item.size, 0);
  let added = 0;
  let duplicates = 0;
  let badType = 0;
  let badHeader = 0;
  let tooLarge = 0;
  let hasLargeFile = false;

  for (const file of fileList) {
    if (!isPdfFile(file)) {
      badType += 1;
      continue;
    }
    const fingerprint = fileFingerprint(file);
    if (existing.has(fingerprint)) {
      duplicates += 1;
      continue;
    }
    if (file.size > LIMITS.pdfFile || total + file.size > LIMITS.pdfTotal) {
      tooLarge += 1;
      continue;
    }
    const validHeader = await hasPdfHeader(file);
    if (!validHeader) {
      badHeader += 1;
      continue;
    }
    existing.add(fingerprint);
    items.push({ id: state.merge.nextId++, file, name: file.name || "tai-lieu.pdf", size: file.size });
    total += file.size;
    added += 1;
    if (file.size >= LIMITS.warnFile) hasLargeFile = true;
  }

  if (badType) showToast(`${badType} file bị bỏ qua vì không phải PDF.`, "warn");
  if (badHeader) showToast(`${badHeader} file bị bỏ qua vì không đúng định dạng PDF.`, "error");
  if (tooLarge) {
    showToast(
      `${tooLarge} file bị bỏ qua vì vượt giới hạn (tối đa ${formatBytes(LIMITS.pdfFile)}/file, tổng ${formatBytes(LIMITS.pdfTotal)}).`,
      "error"
    );
  }
  if (duplicates) showToast(`${duplicates} file trùng đã có trong danh sách được bỏ qua.`, "info");
  if (added) {
    renderMergeList();
    warnIfLarge(total, hasLargeFile);
  }
}

async function generateMerge() {
  if (!ensureIdle()) return;
  if (!state.merge.items.length) {
    showToast("Hãy chọn ít nhất một file PDF để gộp.", "info");
    return;
  }
  const nameInput = $("#merge-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-ghep");
  nameInput.value = base;
  const items = state.merge.items.slice();

  await runJob("merge", async ({ signal, onProgress }) => {
    const files = [];
    for (let index = 0; index < items.length; index += 1) {
      if (signal.aborted) throw makeAbortError();
      onProgress({ percent: Math.round((index / items.length) * 14), label: `Đang đọc file ${index + 1}/${items.length}…` });
      let buffer;
      try {
        buffer = await items[index].file.arrayBuffer();
      } catch (error) {
        throw new Error(`Không đọc được “${items[index].name}”.`);
      }
      files.push({ name: items[index].name, bytes: new Uint8Array(buffer) });
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    }

    const merged = await core.mergePdfs(files, {
      signal,
      onProgress: (update) => onProgress({ percent: 14 + (update.percent || 0) * 0.86, label: update.label }),
    });
    const blob = new Blob([merged.bytes], { type: "application/pdf" });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${merged.pageCount} trang · ${items.length} file · ${formatBytes(blob.size)}`,
      toast: "Đã gộp PDF xong!",
    };
  });
}

/* -------------------------- 2. ORGANIZE & SPLIT -------------------------- */

function disposeOrganizeHandle() {
  const org = state.organize;
  if (org.observer) {
    org.observer.disconnect();
    org.observer = null;
  }
  const oldHandle = org.handle;
  org.handle = null;
  org.file = null;
  org.bytes = null;
  org.pages = [];
  org.cards.clear();
  resetBlankScan();
  if (oldHandle) core.destroyPdfDocument(oldHandle);
  const grid = $("#organize-grid");
  if (grid) grid.replaceChildren();
}

function resetOrganizeSettings() {
  const single = document.querySelector('input[name="organize-mode"][value="single"]');
  if (single) single.checked = true;
  const rangeInput = $("#organize-ranges");
  if (rangeInput) {
    rangeInput.value = "";
    rangeInput.removeAttribute("aria-invalid");
  }
  const feedback = $("#organize-ranges-feedback");
  if (feedback) {
    feedback.textContent = RANGE_DEFAULT_HINT;
    feedback.classList.remove("is-error", "is-valid");
  }
  const rangeField = $("#organize-range-field");
  if (rangeField) rangeField.hidden = true;
  const nameInput = $("#organize-name");
  if (nameInput) nameInput.value = "tai-lieu";
  const label = $('#panel-organize [data-role="organize-action-label"]');
  if (label) label.textContent = "Tạo PDF mới";
  const summary = $('#panel-organize [data-role="organize-summary"]');
  if (summary) summary.textContent = "";
  const chunkInput = $("#organize-chunk");
  if (chunkInput) {
    chunkInput.value = "2";
    chunkInput.removeAttribute("aria-invalid");
  }
  const sensitivityInput = $("#organize-blank-sensitivity");
  if (sensitivityInput) {
    sensitivityInput.value = "50";
    sensitivityInput.disabled = false;
  }
  const sensitivityValue = $("#organize-blank-sensitivity-value");
  if (sensitivityValue) sensitivityValue.textContent = "50%";
  const sensitivityField = $("#organize-blank-sensitivity-field");
  if (sensitivityField) sensitivityField.hidden = true;
  updateOrganizeChunkPreview();
}

function validateOrganizeRanges(requireValue) {
  const input = $("#organize-ranges");
  const feedback = $("#organize-ranges-feedback");
  const kept = state.organize.pages.filter((page) => !page.deleted).length;

  if (!input || !feedback) return { ranges: null, error: null };
  feedback.classList.remove("is-error", "is-valid");
  input.removeAttribute("aria-invalid");

  const value = input.value.trim();
  const emptyMessage = "Nhập dải trang cần tách, ví dụ: 1-3, 5, 7-9.";
  if (!value) {
    if (requireValue) {
      feedback.textContent = emptyMessage;
      feedback.classList.add("is-error");
      input.setAttribute("aria-invalid", "true");
      return { ranges: null, error: emptyMessage };
    }
    feedback.textContent = RANGE_DEFAULT_HINT;
    return { ranges: null, error: null };
  }

  if (kept === 0) {
    const message = "Không còn trang nào để tách. Hãy giữ lại ít nhất 1 trang.";
    feedback.textContent = message;
    feedback.classList.add("is-error");
    input.setAttribute("aria-invalid", "true");
    return { ranges: null, error: message };
  }

  try {
    const ranges = core.parsePageRanges(value, kept);
    feedback.textContent = `Hợp lệ: ${ranges.length} PDF sẽ được tạo trong 1 file .zip (tính trên ${kept} trang đang giữ).`;
    feedback.classList.add("is-valid");
    return { ranges, error: null };
  } catch (error) {
    feedback.textContent = error.message;
    feedback.classList.add("is-error");
    input.setAttribute("aria-invalid", "true");
    return { ranges: null, error: error.message };
  }
}

function refreshOrganizeExportUI() {
  const mode = getRadio("organize-mode") || "single";
  const rangeField = $("#organize-range-field");
  if (rangeField) rangeField.hidden = mode !== "ranges";
  const label = $('#panel-organize [data-role="organize-action-label"]');
  if (label) {
    label.textContent =
      mode === "single" ? "Tạo PDF mới" : mode === "ranges" ? "Tách theo dải (.zip)" : "Tách lẻ từng trang (.zip)";
  }
  validateOrganizeRanges(false);
}

function updateOrganizeActionState() {
  const org = state.organize;
  const total = org.pages.length;
  const deleted = org.pages.filter((page) => page.deleted).length;
  const kept = total - deleted;
  const summaryEl = $('#panel-organize [data-role="organize-summary"]');
  if (summaryEl) {
    if (!total) summaryEl.textContent = "";
    else if (kept === 0) summaryEl.textContent = `Đã xóa cả ${total} trang · giữ lại ít nhất 1 trang để xuất`;
    else summaryEl.textContent = `${total} trang · giữ ${kept} · xóa ${deleted}`;
  }
  refreshOrganizeExportUI();
  updateOrganizeChunkPreview();
  renderBlankScanResult();
  refreshGenerateButtons();
}

function createPageCard(spec) {
  const card = createEl("article", "page-card");
  card.dataset.pageId = String(spec.id);

  const top = createEl("div", "page-card-top");
  const number = createEl("span", "page-number");
  const origin = createEl("span", "page-origin");
  const rotation = createEl("span", "rotation-badge");
  rotation.hidden = true;
  top.append(number, origin, rotation);

  const thumb = createEl("div", "page-thumb");
  thumb.appendChild(createEl("span", "thumb-placeholder", "Đang tải…"));

  const actions = createEl("div", "page-actions");
  const rotateBtn = createButton({
    className: "page-action",
    icon: "rotate-cw",
    text: "Xoay",
    dataset: { action: "page-rotate", id: spec.id },
  });
  const duplicateBtn = createButton({
    className: "page-action",
    icon: "copy",
    text: "Nhân bản",
    dataset: { action: "page-duplicate", id: spec.id },
  });
  const blankBtn = createButton({
    className: "page-action",
    icon: "blank",
    text: "Trắng",
    dataset: { action: "page-blank", id: spec.id },
  });
  const deleteBtn = createButton({
    className: "page-action is-danger",
    icon: "trash",
    text: "Xóa",
    dataset: { action: "page-delete", id: spec.id },
  });
  const prevBtn = createButton({
    className: "page-action",
    icon: "arrow-left",
    text: "Trước",
    dataset: { action: "page-prev", id: spec.id },
  });
  const nextBtn = createButton({
    className: "page-action",
    icon: "arrow-right",
    text: "Sau",
    dataset: { action: "page-next", id: spec.id },
  });
  actions.append(rotateBtn, duplicateBtn, blankBtn, deleteBtn, prevBtn, nextBtn);
  card.append(top, thumb, actions);

  return {
    spec,
    el: card,
    thumbEl: thumb,
    numberEl: number,
    originEl: origin,
    rotationEl: rotation,
    rotateBtn,
    duplicateBtn,
    blankBtn,
    deleteBtn,
    prevBtn,
    nextBtn,
    rendered: false,
    seq: 0,
  };
}

function refreshPageCard(entry, index) {
  const org = state.organize;
  const total = org.pages.length;
  const spec = entry.spec;
  const isBlank = Boolean(spec.blank);

  entry.numberEl.textContent = `Trang ${index + 1}`;
  entry.originEl.textContent = isBlank ? "trang trắng" : `gốc ${spec.sourceIndex + 1}`;
  const rotation = isBlank ? 0 : spec.rotation % 360;
  if (!rotation) {
    entry.rotationEl.hidden = true;
    entry.rotationEl.textContent = "";
  } else {
    entry.rotationEl.hidden = false;
    entry.rotationEl.textContent = `+${rotation}°`;
  }

  entry.el.classList.toggle("is-deleted", spec.deleted);
  entry.el.classList.toggle("is-blank", isBlank);

  const rotateLabel = `Xoay trang ${index + 1} thêm 90 độ`;
  entry.rotateBtn.setAttribute("aria-label", rotateLabel);
  entry.rotateBtn.title = isBlank ? "Trang trắng không cần xoay" : rotateLabel;
  entry.rotateBtn.disabled = spec.deleted || isBlank;

  const duplicateLabel = `Nhân bản trang ${index + 1} ra ngay sau`;
  entry.duplicateBtn.setAttribute("aria-label", duplicateLabel);
  entry.duplicateBtn.title = duplicateLabel;
  entry.duplicateBtn.disabled = spec.deleted;

  const blankLabel = `Chèn trang trắng ngay sau trang ${index + 1}`;
  entry.blankBtn.setAttribute("aria-label", blankLabel);
  entry.blankBtn.title = blankLabel;
  entry.blankBtn.disabled = spec.deleted;

  const deleteLabel = spec.deleted ? `Giữ lại trang ${index + 1}` : `Đánh dấu xóa trang ${index + 1}`;
  entry.deleteBtn.setAttribute("aria-label", deleteLabel);
  entry.deleteBtn.title = deleteLabel;
  entry.deleteBtn.classList.toggle("is-active", spec.deleted);
  entry.deleteBtn.replaceChildren(
    createIcon(spec.deleted ? "restore" : "trash"),
    document.createTextNode(spec.deleted ? "Giữ" : "Xóa")
  );

  entry.prevBtn.disabled = index === 0;
  entry.nextBtn.disabled = index === total - 1;
  const prevLabel = `Đưa trang ${index + 1} lên trước`;
  const nextLabel = `Đưa trang ${index + 1} ra sau`;
  entry.prevBtn.setAttribute("aria-label", prevLabel);
  entry.prevBtn.title = prevLabel;
  entry.nextBtn.setAttribute("aria-label", nextLabel);
  entry.nextBtn.title = nextLabel;
}

function refreshAllPageCards() {
  const org = state.organize;
  org.pages.forEach((spec, index) => {
    const entry = org.cards.get(spec.id);
    if (entry) refreshPageCard(entry, index);
  });
}

async function renderCardThumb(entry) {
  const org = state.organize;
  const token = org.token;
  const handle = org.handle;
  if (!handle) return;

  const seq = entry.seq + 1;
  entry.seq = seq;
  const { spec, thumbEl } = entry;

  if (spec.blank) {
    thumbEl.replaceChildren(createEl("div", "blank-page-thumb", "Trang trắng"));
    entry.rendered = true;
    return;
  }

  if (!entry.rendered) {
    thumbEl.replaceChildren(createEl("span", "thumb-placeholder", "Đang tải…"));
  }

  try {
    const canvas = await core.renderPdfPageToCanvas(handle.doc, spec.sourceIndex + 1, {
      rotationDelta: spec.rotation,
      maxWidth: 176,
      maxHeight: 204,
      scaleCap: 1,
    });
    if (state.organize.token !== token || seq !== entry.seq) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    canvas.className = "page-canvas";
    const oldCanvas = thumbEl.querySelector("canvas");
    if (oldCanvas) {
      oldCanvas.width = 0;
      oldCanvas.height = 0;
    }
    thumbEl.replaceChildren(canvas);
    entry.rendered = true;
  } catch (error) {
    if (state.organize.token !== token || seq !== entry.seq) return;
    if (error && error.name === "AbortError") return;
    if (!entry.rendered) {
      thumbEl.replaceChildren(createEl("span", "thumb-placeholder", "Không xem trước được trang này"));
    }
  }
}

function setupOrganizeObserver() {
  const org = state.organize;
  if (org.observer) {
    org.observer.disconnect();
    org.observer = null;
  }

  if (typeof IntersectionObserver === "function") {
    org.observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((observed) => {
          if (!observed.isIntersecting) return;
          const card = observed.target.closest(".page-card");
          if (!card) return;
          const entry = org.cards.get(Number(card.dataset.pageId));
          if (!entry) return;
          org.observer.unobserve(observed.target);
          if (!entry.rendered) renderCardThumb(entry);
        });
      },
      { root: null, rootMargin: "320px 0px", threshold: 0.01 }
    );
    org.cards.forEach((entry) => org.observer.observe(entry.thumbEl));
  } else {
    org.cards.forEach((entry) => renderCardThumb(entry));
  }
}

function buildOrganizeGrid() {
  const org = state.organize;
  const grid = $("#organize-grid");
  if (!grid) return;
  grid.replaceChildren();
  org.cards.clear();
  const fragment = document.createDocumentFragment();
  org.pages.forEach((spec) => {
    const entry = createPageCard(spec);
    org.cards.set(spec.id, entry);
    fragment.appendChild(entry.el);
  });
  grid.appendChild(fragment);
  setupOrganizeObserver();
  refreshAllPageCards();
  updateOrganizeActionState();
}

function moveOrganizePage(from, to) {
  const org = state.organize;
  if (to < 0 || to >= org.pages.length) return;
  const grid = $("#organize-grid");
  const movedSpec = org.pages[from];
  const movedEntry = org.cards.get(movedSpec.id);
  if (!movedEntry || !grid) return;

  org.pages.splice(from, 1);
  org.pages.splice(to, 0, movedSpec);

  if (to < from) {
    const nextEntry = to + 1 < org.pages.length ? org.cards.get(org.pages[to + 1].id) : null;
    if (nextEntry) grid.insertBefore(movedEntry.el, nextEntry.el);
    else grid.appendChild(movedEntry.el);
  } else {
    const prevEntry = org.cards.get(org.pages[to - 1].id);
    if (prevEntry) grid.insertBefore(movedEntry.el, prevEntry.el.nextSibling);
    else grid.appendChild(movedEntry.el);
  }

  refreshAllPageCards();
  updateOrganizeActionState();
}

async function rerenderRenderedCards(token) {
  const entries = Array.from(state.organize.cards.values()).filter((entry) => entry.rendered);
  for (const entry of entries) {
    if (state.organize.token !== token) return;
    await renderCardThumb(entry);
  }
}

async function rotateAllOrganize() {
  if (!ensureIdle()) return;
  const org = state.organize;
  if (!org.pages.length) return;
  org.pages.forEach((spec) => {
    if (spec.blank) return;
    spec.rotation = (spec.rotation + 90) % 360;
  });
  refreshAllPageCards();
  await rerenderRenderedCards(org.token);
}

async function restoreOrganize() {
  if (!ensureIdle()) return;
  const org = state.organize;
  if (!org.pages.length) return;
  const seen = new Set();
  const restored = [];
  org.pages.forEach((spec) => {
    if (spec.blank || seen.has(spec.sourceIndex)) {
      const entry = org.cards.get(spec.id);
      if (entry) {
        entry.el.remove();
        org.cards.delete(spec.id);
      }
      return;
    }
    seen.add(spec.sourceIndex);
    spec.rotation = 0;
    spec.deleted = false;
    restored.push(spec);
  });
  restored.sort((a, b) => a.sourceIndex - b.sourceIndex);
  org.pages = restored;
  const grid = $("#organize-grid");
  if (grid) {
    org.pages.forEach((spec) => {
      const entry = org.cards.get(spec.id);
      if (entry) grid.appendChild(entry.el);
    });
  }
  refreshAllPageCards();
  updateOrganizeActionState();
  await rerenderRenderedCards(org.token);
}

function mountOrganizeEntry(entry, insertIndex) {
  const org = state.organize;
  org.pages.splice(insertIndex, 0, entry.spec);
  org.cards.set(entry.spec.id, entry);
  const grid = $("#organize-grid");
  if (grid) {
    const after = org.pages[insertIndex + 1];
    const refEntry = after ? org.cards.get(after.id) : null;
    if (refEntry && refEntry.el.parentNode === grid) grid.insertBefore(entry.el, refEntry.el);
    else grid.appendChild(entry.el);
  }
  refreshAllPageCards();
  updateOrganizeActionState();
  renderCardThumb(entry);
  return entry;
}

function duplicateOrganizePage(index) {
  const org = state.organize;
  const source = org.pages[index];
  if (!source) return;
  const spec = source.blank
    ? { id: org.nextPageId++, blank: true, width: source.width, height: source.height, deleted: false }
    : { id: org.nextPageId++, sourceIndex: source.sourceIndex, rotation: source.rotation || 0, deleted: false };
  mountOrganizeEntry(createPageCard(spec), index + 1);
}

async function getOrganizePageSize(sourceIndex) {
  const org = state.organize;
  const fallback = { width: core.PAGE_SIZES.a4[0], height: core.PAGE_SIZES.a4[1] };
  if (!org.handle || !Number.isInteger(sourceIndex)) return fallback;
  try {
    const page = await org.handle.doc.getPage(sourceIndex + 1);
    const viewport = page.getViewport({ scale: 1 });
    if (viewport.width > 0 && viewport.height > 0) {
      return { width: viewport.width, height: viewport.height };
    }
    return fallback;
  } catch (error) {
    return fallback;
  }
}

async function insertBlankPageAt(insertIndex, anchorIndex) {
  const org = state.organize;
  if (!org.pages.length) return;
  const anchorSpec = org.pages[Math.max(0, Math.min(anchorIndex, org.pages.length - 1))];
  let size = { width: core.PAGE_SIZES.a4[0], height: core.PAGE_SIZES.a4[1] };
  if (anchorSpec && anchorSpec.blank) {
    size = { width: anchorSpec.width, height: anchorSpec.height };
  } else if (anchorSpec && Number.isInteger(anchorSpec.sourceIndex)) {
    size = await getOrganizePageSize(anchorSpec.sourceIndex);
  }
  const spec = {
    id: org.nextPageId++,
    blank: true,
    width: size.width,
    height: size.height,
    deleted: false,
  };
  mountOrganizeEntry(createPageCard(spec), insertIndex);
}

/* ---------- 2b. Quét trang trắng & tách mỗi N trang (trong organize) ---------- */

function blankScanThreshold(sensitivity) {
  const value = Math.min(100, Math.max(1, Number(sensitivity) || 50));
  return 0.001 + ((value - 1) / 99) * 0.014;
}

function evaluateBlankFlags() {
  const org = state.organize;
  const scan = org.blankScan;
  const threshold = blankScanThreshold(scan.sensitivity);
  const flagged = new Set();
  org.pages.forEach((spec) => {
    const ratio = scan.ratios.get(spec.id);
    if (typeof ratio === "number" && ratio <= threshold) flagged.add(spec.id);
  });
  scan.flagged = flagged;
  return threshold;
}

function updateBlankDeleteState() {
  const org = state.organize;
  const deleteButton = $('[data-action="organize-delete-blank"]');
  if (deleteButton) {
    deleteButton.disabled = state.busy || org.blankScan.running || org.blankScan.selected.size === 0;
  }
}

function refreshOrganizeAuxButtons() {
  const org = state.organize;
  const scanButton = $('[data-action="organize-scan-blank"]');
  if (scanButton) scanButton.disabled = state.busy || !org.bytes || org.blankScan.running;
  const chunkButton = $('[data-action="organize-split-chunk"]');
  if (chunkButton) chunkButton.disabled = state.busy || !canGenerate("organize");
  updateBlankDeleteState();
}

function renderBlankScanResult() {
  const org = state.organize;
  const scan = org.blankScan;
  const container = $('#panel-organize [data-role="organize-blank-result"]');
  if (!container) return;

  if (!scan.scanned || !scan.ratios.size) {
    container.replaceChildren();
    container.hidden = true;
    updateBlankDeleteState();
    return;
  }

  const threshold = blankScanThreshold(scan.sensitivity);
  const suspected = [];
  let measured = 0;
  org.pages.forEach((spec, index) => {
    const ratio = scan.ratios.get(spec.id);
    if (typeof ratio === "number") measured += 1;
    if (spec.deleted) return;
    if (typeof ratio === "number" && ratio <= threshold) suspected.push({ spec, index, ratio });
  });

  const summary = createEl("p", "blank-scan-summary");
  const thresholdText = (threshold * 100).toFixed(2);
  if (suspected.length) {
    summary.textContent = `Nghi trống ${suspected.length}/${measured} trang (ngưỡng mực ≤ ${thresholdText}%). Bỏ chọn trang bạn muốn giữ.`;
  } else {
    summary.textContent = `Không có trang nào nghi trống ở độ nhạy hiện tại (ngưỡng mực ≤ ${thresholdText}%).`;
  }

  const list = createEl("div", "blank-scan-list");
  suspected.forEach(({ spec, index, ratio }) => {
    const row = createEl("label", "check-row blank-scan-item");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = scan.selected.has(spec.id);
    checkbox.dataset.blankId = String(spec.id);
    const text = createEl("span", "blank-scan-item-text");
    text.append(
      createEl("strong", null, `Trang ${index + 1}`),
      createEl("span", "blank-scan-meta", `gốc ${spec.sourceIndex + 1} · mực ${(ratio * 100).toFixed(2)}%`)
    );
    row.append(checkbox, text);
    list.appendChild(row);
  });

  container.replaceChildren(summary);
  if (suspected.length) container.appendChild(list);
  container.hidden = false;
  updateBlankDeleteState();
}

function setBlankScanRunning(running) {
  const org = state.organize;
  org.blankScan.running = running;
  const scanButton = $('[data-action="organize-scan-blank"]');
  if (scanButton) scanButton.hidden = running;
  const cancelButton = $('[data-action="organize-scan-cancel"]');
  if (cancelButton) cancelButton.hidden = !running;
  const sensitivityInput = $("#organize-blank-sensitivity");
  if (sensitivityInput) sensitivityInput.disabled = running;
  const sensitivityField = $("#organize-blank-sensitivity-field");
  if (sensitivityField) sensitivityField.hidden = !(running || org.blankScan.scanned);
  refreshOrganizeAuxButtons();
}

function resetBlankScan() {
  const scan = state.organize.blankScan;
  scan.running = false;
  scan.ratios = new Map();
  scan.flagged = new Set();
  scan.selected = new Set();
  scan.scanned = false;
  scan.sensitivity = 50;
  const container = $('#panel-organize [data-role="organize-blank-result"]');
  if (container) {
    container.replaceChildren();
    container.hidden = true;
  }
  const sensitivityField = $("#organize-blank-sensitivity-field");
  if (sensitivityField) sensitivityField.hidden = true;
  const scanButton = $('[data-action="organize-scan-blank"]');
  if (scanButton) scanButton.hidden = false;
  const cancelButton = $('[data-action="organize-scan-cancel"]');
  if (cancelButton) cancelButton.hidden = true;
  hideProgress("organize-scan");
  clearError("organize-scan");
  refreshOrganizeAuxButtons();
}

function applyBlankSensitivity(value) {
  const org = state.organize;
  const sensitivity = Math.min(100, Math.max(1, Math.round(Number(value) || 50)));
  org.blankScan.sensitivity = sensitivity;
  const output = $("#organize-blank-sensitivity-value");
  if (output) output.textContent = `${sensitivity}%`;
  const slider = $("#organize-blank-sensitivity");
  if (slider && String(slider.value) !== String(sensitivity)) slider.value = String(sensitivity);
  if (org.blankScan.scanned) {
    evaluateBlankFlags();
    org.blankScan.selected = new Set(org.blankScan.flagged);
    renderBlankScanResult();
  }
}

async function scanOrganizeBlankPages() {
  if (state.busy) {
    showToast("Đang có tác vụ xử lý. Vui lòng đợi hoặc bấm “Xóa file / Làm mới” để hủy.", "info");
    return;
  }
  const org = state.organize;
  const handle = org.handle;
  if (!handle || !org.pages.length) {
    showToast("Hãy chọn một PDF trước khi quét trang trắng.", "info");
    return;
  }
  const candidates = org.pages.filter((spec) => !spec.blank && Number.isInteger(spec.sourceIndex));
  if (!candidates.length) {
    showToast("Không có trang nào để quét trang trắng.", "info");
    return;
  }

  state.busy = true;
  const controller = new AbortController();
  const jobId = state.jobId + 1;
  state.jobId = jobId;
  state.job = controller;
  const token = org.token;

  org.blankScan.ratios = new Map();
  org.blankScan.flagged = new Set();
  org.blankScan.selected = new Set();
  org.blankScan.scanned = false;
  clearError("organize-scan");
  setBlankScanRunning(true);
  showProgress("organize-scan", { percent: 0, label: "Đang chuẩn bị quét…" });
  renderBlankScanResult();

  const aborted = () => controller.signal.aborted || state.jobId !== jobId || org.token !== token;
  let failed = 0;

  try {
    for (let index = 0; index < candidates.length; index += 1) {
      if (aborted()) return;
      const spec = candidates[index];
      showProgress("organize-scan", {
        percent: Math.round((index / candidates.length) * 100),
        label: `Đang quét trang ${index + 1}/${candidates.length}…`,
      });
      let canvas = null;
      try {
        canvas = await core.renderPdfPageToCanvas(handle.doc, spec.sourceIndex + 1, {
          rotationDelta: spec.rotation,
          maxWidth: 140,
          maxHeight: 190,
          scaleCap: 1,
        });
        if (aborted()) return;
        const info = core.computeCanvasInkRatio(canvas, { edgeSkip: 0.04, darkness: 200 });
        org.blankScan.ratios.set(spec.id, info.ratio);
      } catch (error) {
        if (error && error.name === "AbortError") return;
        failed += 1;
        org.blankScan.ratios.set(spec.id, null);
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    if (aborted()) return;
    org.blankScan.scanned = true;
    evaluateBlankFlags();
    org.blankScan.selected = new Set(org.blankScan.flagged);
    showProgress("organize-scan", { percent: 100, label: "Đã quét xong" });
    renderBlankScanResult();
    const flagged = org.blankScan.flagged.size;
    if (flagged) {
      showToast(
        `Đã quét ${candidates.length} trang: nghi trống ${flagged} trang. Xem lại rồi bấm “Xóa trang trắng đã chọn”.`,
        "warn"
      );
    } else {
      showToast(`Đã quét ${candidates.length} trang: không thấy trang nào nghi trống.`, "success");
    }
    if (failed) showToast(`${failed} trang không phân tích được, đã bỏ qua.`, "warn");
  } catch (error) {
    if (!(error && error.name === "AbortError") && state.jobId === jobId) {
      const friendly = core.toFriendlyError(error);
      setError("organize-scan", friendly.message);
      showToast(friendly.message, "error");
    }
  } finally {
    if (state.jobId === jobId) {
      state.busy = false;
      state.job = null;
    }
    setBlankScanRunning(false);
    hideProgress("organize-scan");
    refreshGenerateButtons();
  }
}

function deleteOrganizeBlankPages() {
  if (!ensureIdle()) return;
  const org = state.organize;
  const ids = org.blankScan.selected;
  if (!ids.size) {
    showToast("Chưa chọn trang trắng nào để xóa.", "info");
    return;
  }
  let count = 0;
  org.pages.forEach((spec) => {
    if (ids.has(spec.id) && !spec.deleted) {
      spec.deleted = true;
      count += 1;
    }
  });
  org.blankScan.selected = new Set();
  refreshAllPageCards();
  updateOrganizeActionState();
  if (count) {
    showToast(`Đã đánh dấu xóa ${count} trang trắng. Bấm “Khôi phục” nếu lỡ chọn nhầm.`, "success");
  } else {
    showToast("Các trang đã chọn vốn đã ở trạng thái xóa.", "info");
  }
}

function chunkLabelsFor(count, size) {
  const labels = [];
  for (let start = 1; start <= count; start += size) {
    const end = Math.min(count, start + size - 1);
    labels.push(start === end ? String(start) : `${start}-${end}`);
  }
  return labels;
}

function updateOrganizeChunkPreview() {
  const input = $("#organize-chunk");
  const feedback = $("#organize-chunk-preview");
  if (!input || !feedback) return;
  const kept = state.organize.pages.filter((page) => !page.deleted).length;
  const raw = String(input.value || "").trim();
  const size = Number(raw);
  feedback.classList.remove("is-error", "is-valid");
  input.removeAttribute("aria-invalid");

  if (!kept) {
    feedback.textContent = "Chưa có trang nào để tách.";
    return;
  }
  if (!raw || !Number.isInteger(size) || size < 1) {
    feedback.textContent = "Nhập số trang mỗi file là số nguyên từ 1 trở lên.";
    feedback.classList.add("is-error");
    input.setAttribute("aria-invalid", "true");
    return;
  }
  const labels = chunkLabelsFor(kept, size);
  const shown = labels.slice(0, 10).join(", ");
  feedback.textContent = `Dự kiến ${labels.length} file: ${shown}${labels.length > 10 ? ", …" : ""}.`;
  feedback.classList.add("is-valid");
}

async function splitOrganizeByChunk() {
  if (!ensureIdle()) return;
  const org = state.organize;
  if (!org.bytes) return;

  const specs = org.pages
    .filter((page) => !page.deleted)
    .map((page) =>
      page.blank
        ? { blank: true, width: page.width, height: page.height }
        : { sourceIndex: page.sourceIndex, rotation: page.rotation || 0 }
    );
  if (!specs.length) {
    showToast("Cần giữ lại ít nhất một trang để tách.", "info");
    return;
  }

  const input = $("#organize-chunk");
  const size = Number(String(input.value || "").trim());
  if (!Number.isInteger(size) || size < 1) {
    showToast("Số trang mỗi file phải là số nguyên từ 1 trở lên.", "error");
    updateOrganizeChunkPreview();
    input.focus();
    return;
  }

  const nameInput = $("#organize-name");
  const fallback = core.sanitizeBaseName(removeExtension(org.file ? org.file.name : "tai-lieu"), "tai-lieu");
  const base = core.sanitizeBaseName(nameInput.value, fallback);
  nameInput.value = base;
  const bytes = org.bytes;

  await runJob("organize", async ({ signal, onProgress }) => {
    const output = await core.splitPdfEveryNPages(bytes, specs, size, { baseName: base, signal, onProgress });
    return {
      blob: output.blob,
      filename: output.filename,
      meta: `${output.fileCount} file PDF (mỗi ${size} trang) trong 1 ZIP · ${formatBytes(output.blob.size)}`,
      toast: `Đã tách mỗi ${size} trang và đóng gói ZIP!`,
    };
  });
}

function initOrganize() {
  const input = $("#organize-input");
  const replaceButton = $('[data-action="organize-replace"]');
  const grid = $("#organize-grid");
  const rotateAllButton = $('[data-action="organize-rotate-all"]');
  const restoreButton = $('[data-action="organize-restore"]');
  const rangeInput = $("#organize-ranges");

  bindDropzone("organize", input, (files) => handleOrganizeFile(files[0]));

  if (replaceButton) {
    replaceButton.addEventListener("click", () => {
      if (ensureIdle()) input.click();
    });
  }

  if (grid) {
    grid.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button || !ensureIdle()) return;
      const org = state.organize;
      const id = Number(button.dataset.id);
      const index = org.pages.findIndex((spec) => spec.id === id);
      const entry = org.cards.get(id);
      if (index < 0 || !entry) return;
      const action = button.dataset.action;

      if (action === "page-rotate") {
        if (entry.spec.deleted || entry.spec.blank) return;
        entry.spec.rotation = (entry.spec.rotation + 90) % 360;
        refreshPageCard(entry, index);
        renderCardThumb(entry);
      } else if (action === "page-duplicate") {
        duplicateOrganizePage(index);
      } else if (action === "page-blank") {
        insertBlankPageAt(index + 1, index);
      } else if (action === "page-delete") {
        entry.spec.deleted = !entry.spec.deleted;
        refreshAllPageCards();
        updateOrganizeActionState();
      } else if (action === "page-prev") {
        moveOrganizePage(index, index - 1);
      } else if (action === "page-next") {
        moveOrganizePage(index, index + 1);
      }
    });
  }

  const blankFirstButton = $('[data-action="organize-blank-first"]');
  const blankLastButton = $('[data-action="organize-blank-last"]');
  if (blankFirstButton) blankFirstButton.addEventListener("click", () => insertBlankPageAt(0, 0));
  if (blankLastButton) {
    blankLastButton.addEventListener("click", () => {
      const length = state.organize.pages.length;
      insertBlankPageAt(length, length - 1);
    });
  }

  if (rotateAllButton) rotateAllButton.addEventListener("click", rotateAllOrganize);
  if (restoreButton) restoreButton.addEventListener("click", restoreOrganize);

  $$('input[name="organize-mode"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      refreshOrganizeExportUI();
      refreshGenerateButtons();
    });
  });

  if (rangeInput) {
    rangeInput.addEventListener("input", () => {
      validateOrganizeRanges(false);
      refreshGenerateButtons();
    });
  }

  const scanBlankButton = $('[data-action="organize-scan-blank"]');
  if (scanBlankButton) scanBlankButton.addEventListener("click", scanOrganizeBlankPages);

  const cancelScanButton = $('[data-action="organize-scan-cancel"]');
  if (cancelScanButton) {
    cancelScanButton.addEventListener("click", () => {
      if (!state.organize.blankScan.running) return;
      try {
        if (state.job) state.job.abort();
      } catch (error) {
        // Ignore abort errors.
      }
      showToast("Đã hủy quét trang trắng.", "info");
    });
  }

  const deleteBlankButton = $('[data-action="organize-delete-blank"]');
  if (deleteBlankButton) deleteBlankButton.addEventListener("click", deleteOrganizeBlankPages);

  const sensitivityInput = $("#organize-blank-sensitivity");
  if (sensitivityInput) {
    sensitivityInput.addEventListener("input", () => applyBlankSensitivity(sensitivityInput.value));
  }

  const blankResult = $('#panel-organize [data-role="organize-blank-result"]');
  if (blankResult) {
    blankResult.addEventListener("change", (event) => {
      const checkbox = event.target.closest('input[type="checkbox"][data-blank-id]');
      if (!checkbox) return;
      const id = Number(checkbox.dataset.blankId);
      const selected = state.organize.blankScan.selected;
      if (checkbox.checked) selected.add(id);
      else selected.delete(id);
      updateBlankDeleteState();
    });
  }

  const chunkInput = $("#organize-chunk");
  if (chunkInput) {
    chunkInput.addEventListener("input", () => {
      updateOrganizeChunkPreview();
      refreshGenerateButtons();
    });
  }

  const chunkButton = $('[data-action="organize-split-chunk"]');
  if (chunkButton) chunkButton.addEventListener("click", splitOrganizeByChunk);

  const generateButton = $('[data-action="generate"][data-tool="organize"]');
  if (generateButton) generateButton.addEventListener("click", generateOrganize);
}

async function handleOrganizeFile(file) {
  if (!file) return;
  clearError("organize");
  clearError("organize-load");

  if (!isPdfFile(file)) {
    const message = "Hãy chọn một file PDF (.pdf).";
    setError("organize-load", message);
    showToast(message, "error");
    return;
  }
  if (file.size > LIMITS.pdfFile) {
    const message = `“${file.name}” quá lớn (${formatBytes(file.size)}). Giới hạn hiện tại: ${formatBytes(LIMITS.pdfFile)}/file.`;
    setError("organize-load", message);
    showToast(message, "error");
    return;
  }
  if (!(await hasPdfHeader(file))) {
    const message = "File đã chọn không đúng định dạng PDF.";
    setError("organize-load", message);
    showToast(message, "error");
    return;
  }

  const org = state.organize;
  const token = org.token + 1;
  org.token = token;

  clearResult("organize");
  hideProgress("organize");
  disposeOrganizeHandle();

  const dropWrap = $("#organize-dropzone-wrap");
  const loading = $("#organize-loading");
  const workspace = $("#organize-workspace");
  const loadingText = $('#panel-organize [data-role="organize-loading-text"]');
  if (dropWrap) dropWrap.hidden = true;
  if (workspace) workspace.hidden = true;
  if (loading) loading.hidden = false;
  if (loadingText) loadingText.textContent = `Đang đọc “${file.name}” và chuẩn bị trang thu nhỏ…`;
  refreshGenerateButtons();

  let bytes;
  let handle;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== org.token) return;
    handle = await core.loadPdfDocument(bytes);
    if (token !== org.token) {
      core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw new Error("PDF không có trang nào.");
    }
  } catch (error) {
    if (token !== org.token) return;
    if (loading) loading.hidden = true;
    if (dropWrap) dropWrap.hidden = false;
    const message = core.toFriendlyError(error).message;
    setError("organize-load", message);
    showToast(message, "error");
    refreshGenerateButtons();
    return;
  }

  org.file = file;
  org.bytes = bytes;
  org.handle = handle;
  org.pages = [];
  const pageCount = handle.doc.numPages;
  for (let index = 0; index < pageCount; index += 1) {
    org.pages.push({
      id: org.nextPageId++,
      sourceIndex: index,
      rotation: 0,
      deleted: false,
    });
  }

  resetOrganizeSettings();
  const nameInput = $("#organize-name");
  if (nameInput) nameInput.value = core.sanitizeBaseName(removeExtension(file.name), "tai-lieu");

  if (loading) loading.hidden = true;
  if (workspace) workspace.hidden = false;
  const docName = $('#panel-organize [data-role="doc-name"]');
  const docDetail = $('#panel-organize [data-role="doc-detail"]');
  if (docName) docName.textContent = file.name;
  if (docDetail) docDetail.textContent = `${pageCount} trang · ${formatBytes(file.size)}`;

  buildOrganizeGrid();
  refreshGenerateButtons();

  if (file.size >= LIMITS.warnFile) {
    showToast(
      `PDF khá lớn (${formatBytes(file.size)}). Trên iPhone nên đóng bớt tab khác để tránh hết bộ nhớ khi tạo trang thu nhỏ.`,
      "warn"
    );
  }
}

async function generateOrganize() {
  if (!ensureIdle()) return;
  const org = state.organize;
  if (!org.bytes) return;

  const specs = org.pages
    .filter((page) => !page.deleted)
    .map((page) =>
      page.blank
        ? { blank: true, width: page.width, height: page.height }
        : { sourceIndex: page.sourceIndex, rotation: page.rotation || 0 }
    );
  if (!specs.length) {
    showToast("Cần giữ lại ít nhất một trang để xuất.", "info");
    return;
  }

  const mode = getRadio("organize-mode") || "single";
  let ranges = null;
  if (mode === "ranges") {
    const validation = validateOrganizeRanges(true);
    if (!validation.ranges) {
      showToast(validation.error, "error");
      const rangeInput = $("#organize-ranges");
      if (rangeInput) rangeInput.focus();
      return;
    }
    ranges = validation.ranges;
  }

  const nameInput = $("#organize-name");
  const fallback = core.sanitizeBaseName(removeExtension(org.file ? org.file.name : "tai-lieu"), "tai-lieu");
  const base = core.sanitizeBaseName(nameInput.value, fallback);
  nameInput.value = base;
  const bytes = org.bytes;

  await runJob("organize", async ({ signal, onProgress }) => {
    if (mode === "single") {
      const output = await core.createOrganizedPdf(bytes, specs, { signal, onProgress });
      const blob = new Blob([output.bytes], { type: "application/pdf" });
      return {
        blob,
        filename: `${base}.pdf`,
        meta: `${output.pageCount} trang · ${formatBytes(blob.size)}`,
        toast: "Đã tạo PDF mới!",
      };
    }

    if (mode === "ranges") {
      const output = await core.splitPdfByRanges(bytes, specs, ranges, { baseName: base, signal, onProgress });
      return {
        blob: output.blob,
        filename: output.filename,
        meta: `${output.fileCount} file PDF trong 1 ZIP · ${formatBytes(output.blob.size)}`,
        toast: "Đã tách theo dải trang và đóng gói ZIP!",
      };
    }

    const output = await core.splitPdfEachPage(bytes, specs, { baseName: base, signal, onProgress });
    return {
      blob: output.blob,
      filename: output.filename,
      meta: `${output.fileCount} file PDF trong 1 ZIP · ${formatBytes(output.blob.size)}`,
      toast: "Đã tách lẻ từng trang và đóng gói ZIP!",
    };
  });
}

/* ---------------------------- 3. IMAGES → PDF ---------------------------- */

function inspectImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.decoding = "async";
    image.onload = () => {
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      if (!width || !height) {
        URL.revokeObjectURL(url);
        reject(new Error("invalid dimensions"));
        return;
      }
      resolve({ previewUrl: url, width, height });
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("decode failed"));
    };
    image.src = url;
  });
}

function setRoleText(role, text) {
  const node = $(`[data-role="${role}"]`);
  if (node) node.textContent = text;
}

function selectedImageItem() {
  return state.images.items.find((item) => item.id === state.images.selectedId) || null;
}

function readImagesFilterControls() {
  const mode = getRadio("images-filter");
  imagesFilterDraft.mode = mode === "gray" || mode === "doc" ? mode : "color";
  const levelInput = $("#images-filter-level");
  const levelValue = levelInput ? Number(levelInput.value) : 35;
  imagesFilterDraft.level = Number.isFinite(levelValue) ? levelValue : 35;
  const brightInput = $("#images-filter-brightness");
  const brightValue = brightInput ? Number(brightInput.value) : 0;
  imagesFilterDraft.brightness = Number.isFinite(brightValue) ? brightValue : 0;
  setRoleText("images-filter-level-value", String(Math.round(imagesFilterDraft.level)));
  setRoleText("images-filter-brightness-value", String(Math.round(imagesFilterDraft.brightness)));
  return imagesFilterDraft;
}

function clearFilterPreviewCanvas() {
  const canvas = $('[data-role="images-filter-preview"]');
  if (!canvas) return;
  const c2d = canvas.getContext("2d");
  if (c2d) c2d.clearRect(0, 0, canvas.width, canvas.height);
}

async function updateFilterPreview() {
  const canvas = $('[data-role="images-filter-preview"]');
  if (!canvas) return;
  const hint = $('[data-role="images-filter-preview-hint"]');
  const item = selectedImageItem();
  const token = ++filterPreviewToken;
  const c2d = canvas.getContext("2d");
  if (!item) {
    if (c2d) c2d.clearRect(0, 0, canvas.width, canvas.height);
    if (hint) hint.hidden = false;
    return;
  }
  if (hint) hint.hidden = true;
  const draft = readImagesFilterControls();
  let decoded;
  try {
    decoded = await core.decodeImageOriented(item.file);
  } catch (error) {
    if (c2d) c2d.clearRect(0, 0, canvas.width, canvas.height);
    if (hint) hint.hidden = false;
    return;
  }
  try {
    if (token !== filterPreviewToken) return;
    const scale = Math.min(canvas.width / decoded.width, canvas.height / decoded.height, 1);
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    if (!c2d) return;
    c2d.clearRect(0, 0, canvas.width, canvas.height);
    const offsetX = Math.round((canvas.width - width) / 2);
    const offsetY = Math.round((canvas.height - height) / 2);
    c2d.drawImage(decoded.source, offsetX, offsetY, width, height);
    if (draft.mode !== "color") {
      const frame = c2d.getImageData(offsetX, offsetY, width, height);
      core.applyScanFilter(frame, draft);
      c2d.putImageData(frame, offsetX, offsetY);
    }
  } finally {
    decoded.release();
  }
}

async function buildFilteredThumb(item) {
  if (!item.filter || item.filter.mode === "color") return null;
  let decoded;
  try {
    decoded = await core.decodeImageOriented(item.file);
  } catch (error) {
    return null;
  }
  try {
    const maxSide = 180;
    const scale = Math.min(1, maxSide / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const c2d = canvas.getContext("2d");
    if (!c2d) return null;
    c2d.drawImage(decoded.source, 0, 0, width, height);
    const frame = c2d.getImageData(0, 0, width, height);
    core.applyScanFilter(frame, item.filter);
    c2d.putImageData(frame, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    canvas.width = 0;
    canvas.height = 0;
    if (!blob) return null;
    return URL.createObjectURL(blob);
  } catch (error) {
    return null;
  } finally {
    decoded.release();
  }
}

async function refreshImageThumbs() {
  for (const item of state.images.items) {
    const nextUrl = await buildFilteredThumb(item);
    const previous = item.thumbUrl || null;
    item.thumbUrl = nextUrl ? trackUrl(nextUrl) : null;
    if (previous && previous !== nextUrl) revokeUrl(previous);
  }
  renderImagesList();
  updateFilterPreview();
}

async function applyImagesFilter(scope) {
  if (!ensureIdle()) return;
  const items = state.images.items;
  if (!items.length) {
    showToast("Hãy chọn ảnh trước khi áp dụng bộ lọc.", "info");
    return;
  }
  const draft = readImagesFilterControls();
  if (scope === "selected") {
    const item = selectedImageItem();
    if (!item) {
      showToast("Hãy chọn một ảnh trong danh sách để áp dụng bộ lọc.", "info");
      return;
    }
    item.filter = { ...draft };
  } else {
    items.forEach((item) => {
      item.filter = { ...draft };
    });
  }
  await refreshImageThumbs();
}

function resetImagesFilterControls() {
  const color = document.querySelector('input[name="images-filter"][value="color"]');
  if (color) color.checked = true;
  const levelInput = $("#images-filter-level");
  if (levelInput) levelInput.value = "35";
  const brightInput = $("#images-filter-brightness");
  if (brightInput) brightInput.value = "0";
  imagesFilterDraft.mode = "color";
  imagesFilterDraft.level = 35;
  imagesFilterDraft.brightness = 0;
  setRoleText("images-filter-level-value", "35");
  setRoleText("images-filter-brightness-value", "0");
  clearFilterPreviewCanvas();
  const hint = $('[data-role="images-filter-preview-hint"]');
  if (hint) hint.hidden = false;
}

function renderImagesList() {
  const list = $("#images-list");
  const empty = $('[data-role="images-empty"]');
  const items = state.images.items;
  if (!list) return;
  list.replaceChildren();
  if (empty) empty.hidden = items.length > 0;

  items.forEach((item, index) => {
    const row = createEl("li", "file-row");
    row.dataset.id = String(item.id);
    row.tabIndex = 0;
    if (item.id === state.images.selectedId) {
      row.classList.add("is-selected");
      row.setAttribute("aria-current", "true");
    }

    const thumbWrap = createEl("span", "row-thumb");
    const image = document.createElement("img");
    image.className = "image-thumb";
    image.src = item.thumbUrl || item.previewUrl;
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    thumbWrap.appendChild(image);

    const info = createEl("div", "file-info");
    info.append(
      createEl("span", "file-name", item.name),
      createEl("span", "file-meta", `${index + 1} · ${item.width} × ${item.height} px · ${formatBytes(item.size)}`)
    );

    const actions = createEl("div", "file-actions");
    actions.append(
      iconButton({
        icon: "arrow-up",
        label: `Đưa ảnh “${item.name}” lên trước`,
        title: "Lên trước",
        dataset: { action: "images-up", id: item.id },
        disabled: index === 0,
      }),
      iconButton({
        icon: "arrow-down",
        label: `Đưa ảnh “${item.name}” xuống sau`,
        title: "Xuống sau",
        dataset: { action: "images-down", id: item.id },
        disabled: index === items.length - 1,
      }),
      iconButton({
        icon: "x",
        label: `Xóa ảnh “${item.name}” khỏi danh sách`,
        title: "Xóa khỏi danh sách",
        className: "danger",
        dataset: { action: "images-remove", id: item.id },
      })
    );

    row.append(thumbWrap, info, actions);
    list.appendChild(row);
  });

  const applySelected = $('[data-action="images-filter-apply-selected"]');
  if (applySelected) applySelected.disabled = !selectedImageItem();
  const applyAll = $('[data-action="images-filter-apply-all"]');
  if (applyAll) applyAll.disabled = items.length === 0;

  updateImagesSummary();
}

function updateImagesSummary() {
  const items = state.images.items;
  const total = items.reduce((sum, item) => sum + item.size, 0);
  const countEl = $('[data-role="images-count"]');
  const summaryEl = $('[data-role="images-summary"]');
  if (countEl) countEl.textContent = items.length ? `${items.length} ảnh · ${formatBytes(total)}` : "Chưa có ảnh nào";
  if (summaryEl) {
    summaryEl.textContent = items.length
      ? `${items.length} ảnh sẽ tạo thành ${items.length} trang PDF · tổng ${formatBytes(total)}.`
      : "Chưa có ảnh nào được chọn.";
  }
  refreshGenerateButtons();
}

function syncImagesOptions() {
  const isFit = getRadio("images-page") === "fit";
  $$('input[name="images-orientation"]').forEach((input) => {
    input.disabled = isFit;
  });
  const hint = $('[data-role="images-fit-hint"]');
  if (hint) hint.hidden = !isFit;
}

function resetImagesControls() {
  const a4 = document.querySelector('input[name="images-page"][value="a4"]');
  const portrait = document.querySelector('input[name="images-orientation"][value="portrait"]');
  const margin = $("#images-margin");
  if (a4) a4.checked = true;
  if (portrait) portrait.checked = true;
  if (margin) margin.value = "36";
  syncImagesOptions();
}

function initImages() {
  const input = $("#images-input");
  const list = $("#images-list");
  const addButton = $('[data-action="images-add"]');

  bindDropzone("images", input, addImageFiles);

  if (addButton) {
    addButton.addEventListener("click", () => {
      if (ensureIdle()) input.click();
    });
  }

  if (list) {
    list.addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (button) {
        if (!ensureIdle()) return;
        const id = Number(button.dataset.id);
        const items = state.images.items;
        const index = items.findIndex((item) => item.id === id);
        if (index < 0) return;
        const action = button.dataset.action;

        if (action === "images-up" && index > 0) {
          [items[index - 1], items[index]] = [items[index], items[index - 1]];
        } else if (action === "images-down" && index < items.length - 1) {
          [items[index + 1], items[index]] = [items[index], items[index + 1]];
        } else if (action === "images-remove") {
          const [removed] = items.splice(index, 1);
          revokeUrl(removed.previewUrl);
          if (removed.thumbUrl) revokeUrl(removed.thumbUrl);
          if (state.images.selectedId === id) state.images.selectedId = null;
        } else {
          return;
        }
        renderImagesList();
        if (state.busy) return;
        updateFilterPreview();
        return;
      }
      const row = event.target.closest(".file-row");
      if (!row) return;
      const id = Number(row.dataset.id);
      state.images.selectedId = state.images.selectedId === id ? null : id;
      renderImagesList();
      updateFilterPreview();
    });

    list.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const row = event.target.closest(".file-row");
      if (!row) return;
      event.preventDefault();
      const id = Number(row.dataset.id);
      state.images.selectedId = state.images.selectedId === id ? null : id;
      renderImagesList();
      updateFilterPreview();
    });
  }

  const captureInput = $("#images-capture-input");
  const captureButton = $('[data-action="images-capture"]');
  if (captureButton && captureInput) {
    captureButton.addEventListener("click", () => {
      if (ensureIdle()) captureInput.click();
    });
  }
  if (captureInput) {
    captureInput.addEventListener("change", () => {
      if (captureInput.files && captureInput.files.length && ensureIdle()) addImageFiles(captureInput.files);
      captureInput.value = "";
    });
  }

  $$('input[name="images-filter"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      readImagesFilterControls();
      updateFilterPreview();
    });
  });
  const levelInput = $("#images-filter-level");
  if (levelInput) {
    levelInput.addEventListener("input", () => {
      readImagesFilterControls();
      updateFilterPreview();
    });
  }
  const brightnessInput = $("#images-filter-brightness");
  if (brightnessInput) {
    brightnessInput.addEventListener("input", () => {
      readImagesFilterControls();
      updateFilterPreview();
    });
  }
  const applySelectedButton = $('[data-action="images-filter-apply-selected"]');
  if (applySelectedButton) applySelectedButton.addEventListener("click", () => applyImagesFilter("selected"));
  const applyAllButton = $('[data-action="images-filter-apply-all"]');
  if (applyAllButton) applyAllButton.addEventListener("click", () => applyImagesFilter("all"));

  $$('input[name="images-page"]').forEach((radio) => {
    radio.addEventListener("change", syncImagesOptions);
  });

  const generateButton = $('[data-action="generate"][data-tool="images"]');
  if (generateButton) generateButton.addEventListener("click", generateImages);

  syncImagesOptions();
  readImagesFilterControls();
  renderImagesList();
  updateFilterPreview();
}

async function addImageFiles(fileList) {
  const items = state.images.items;
  const existing = new Set(items.map((item) => fileFingerprint(item.file)));
  let total = items.reduce((sum, item) => sum + item.size, 0);
  let added = 0;
  let duplicates = 0;
  let badType = 0;
  let badImage = 0;
  let tooLarge = 0;
  let hasLargeFile = false;

  for (const file of fileList) {
    if (!core.detectImageKind(file.name, file.type)) {
      badType += 1;
      continue;
    }
    const fingerprint = fileFingerprint(file);
    if (existing.has(fingerprint)) {
      duplicates += 1;
      continue;
    }
    if (file.size > LIMITS.imageFile || total + file.size > LIMITS.imageTotal) {
      tooLarge += 1;
      continue;
    }
    let inspected;
    try {
      inspected = await inspectImageFile(file);
    } catch (error) {
      badImage += 1;
      continue;
    }
    existing.add(fingerprint);
    const previewUrl = trackUrl(inspected.previewUrl);
    const id = state.images.nextId++;
    items.push({
      id,
      file,
      name: file.name || "anh",
      size: file.size,
      width: inspected.width,
      height: inspected.height,
      previewUrl,
      filter: null,
      thumbUrl: null,
    });
    if (state.images.selectedId === null) state.images.selectedId = id;
    total += file.size;
    added += 1;
    if (file.size >= LIMITS.warnFile) hasLargeFile = true;
  }

  if (badType) showToast(`${badType} file bị bỏ qua vì không phải ảnh JPG, PNG hoặc WebP.`, "warn");
  if (badImage) showToast(`${badImage} ảnh bị bỏ qua vì không đọc được. File có thể bị hỏng.`, "error");
  if (tooLarge) {
    showToast(
      `${tooLarge} ảnh bị bỏ qua vì vượt giới hạn (tối đa ${formatBytes(LIMITS.imageFile)}/ảnh, tổng ${formatBytes(LIMITS.imageTotal)}).`,
      "error"
    );
  }
  if (duplicates) showToast(`${duplicates} ảnh trùng đã có trong danh sách được bỏ qua.`, "info");
  if (added) {
    renderImagesList();
    updateFilterPreview();
    warnIfLarge(total, hasLargeFile);
  }
}

async function generateImages() {
  if (!ensureIdle()) return;
  if (!state.images.items.length) {
    showToast("Hãy chọn ít nhất một ảnh để tạo PDF.", "info");
    return;
  }

  const pageSize = getRadio("images-page") || "a4";
  const orientation = pageSize === "fit" ? "portrait" : getRadio("images-orientation") || "portrait";
  const marginValue = Number($("#images-margin").value);
  const margin = Number.isFinite(marginValue) ? marginValue : 36;
  const nameInput = $("#images-name");
  const base = core.sanitizeBaseName(nameInput.value, "anh-thanh-pdf");
  nameInput.value = base;
  const items = state.images.items.map((item) => ({ file: item.file, name: item.name, filter: item.filter || null }));

  await runJob("images", async ({ signal, onProgress }) => {
    const output = await core.imagesToPdf(items, { pageSize, orientation, margin }, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: "application/pdf" });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · ${formatBytes(blob.size)}`,
      toast: "Đã tạo PDF từ ảnh!",
    };
  });
}

/* ---------------------------- 4. PDF → IMAGES ---------------------------- */

function disposePdf2imgHandle() {
  const pdf = state.pdf2img;
  const oldHandle = pdf.handle;
  pdf.handle = null;
  pdf.file = null;
  pdf.bytes = null;
  pdf.info = null;
  pdf.numPages = 0;
  if (oldHandle) core.destroyPdfDocument(oldHandle);
  const preview = $("#pdf2img-preview");
  if (preview) preview.replaceChildren(createEl("span", "thumb-placeholder", "Đang tải…"));
}

function resetPdf2imgControls() {
  const png = document.querySelector('input[name="pdf2img-format"][value="png"]');
  const quality = document.querySelector('input[name="pdf2img-quality"][value="1.5"]');
  const nameInput = $("#pdf2img-name");
  if (png) png.checked = true;
  if (quality) quality.checked = true;
  if (nameInput) nameInput.value = "tai-lieu-anh";
}

function qualityText(quality) {
  const numeric = Number(quality);
  return numeric === 2 ? "2x" : numeric === 1 ? "1x" : "1.5x";
}

function updatePdf2imgLabels() {
  const format = getRadio("pdf2img-format") === "jpg" ? "jpg" : "png";
  const quality = Number(getRadio("pdf2img-quality") || 1.5);
  const pdf = state.pdf2img;
  const actionLabel = $('#panel-pdf2img [data-role="pdf2img-action-label"]');
  const summary = $('#panel-pdf2img [data-role="pdf2img-summary"]');
  if (actionLabel) actionLabel.textContent = `Xuất ảnh ${format.toUpperCase()} (.zip)`;
  if (summary) {
    summary.textContent = pdf.bytes
      ? `${pdf.numPages} trang → ${format.toUpperCase()} · độ nét ${qualityText(quality)} · đóng gói 1 file .zip.`
      : "Chưa có PDF nào được chọn.";
  }
  updatePdf2imgRamNote();
}

function updatePdf2imgRamNote() {
  const noteEl = $('#panel-pdf2img [data-role="pdf2img-ram-note"]');
  if (!noteEl) return;
  const pdf = state.pdf2img;
  const quality = Number(getRadio("pdf2img-quality") || 1.5);

  if (!pdf.info || !pdf.numPages) {
    noteEl.textContent = "Mức 2x cho một trang A4 cần khoảng 14 MB RAM cho canvas; nên chọn 1x hoặc 1.5x với tài liệu dài trên iPhone.";
    return;
  }

  const pixels = core.estimatePdfImagePixels(pdf.info, quality);
  const megaBytes = (pixels.width * pixels.height * 4) / (1024 * 1024);
  const mbText = megaBytes >= 10 ? String(Math.round(megaBytes)) : megaBytes.toFixed(1).replace(".", ",");
  let text = `Ước tính trang đầu ở mức ${qualityText(quality)}: ${pixels.width} × ${pixels.height} px (~${mbText} MB RAM cho canvas).`;
  if (quality === 2) {
    text += " Mức 2x tốn RAM nhất; tài liệu dài trên iPhone nên xuất ở 1x hoặc 1.5x.";
  } else if (pdf.numPages >= 30 && quality >= 1.5) {
    text += ` Tài liệu ${pdf.numPages} trang: cân nhắc mức 1x nếu máy còn ít bộ nhớ.`;
  }
  noteEl.textContent = text;
}

async function renderPdf2imgPreview(handle, token) {
  try {
    const canvas = await core.renderPdfPageToCanvas(handle.doc, 1, {
      maxWidth: 190,
      maxHeight: 250,
      scaleCap: 1,
    });
    if (token !== state.pdf2img.token || state.pdf2img.handle !== handle) {
      canvas.width = 0;
      canvas.height = 0;
      return;
    }
    const box = $("#pdf2img-preview");
    if (box) {
      const oldCanvas = box.querySelector("canvas");
      if (oldCanvas) {
        oldCanvas.width = 0;
        oldCanvas.height = 0;
      }
      box.replaceChildren(canvas);
    }
  } catch (error) {
    if (token !== state.pdf2img.token) return;
    const box = $("#pdf2img-preview");
    if (box && !box.querySelector("canvas")) {
      box.replaceChildren(createEl("span", "thumb-placeholder", "Không xem trước được trang đầu"));
    }
  } finally {
    if (state.pdf2img.handle === handle) {
      state.pdf2img.handle = null;
      core.destroyPdfDocument(handle);
    }
  }
}

function initPdf2img() {
  const input = $("#pdf2img-input");
  const replaceButton = $('[data-action="pdf2img-replace"]');

  bindDropzone("pdf2img", input, (files) => handlePdf2imgFile(files[0]));

  if (replaceButton) {
    replaceButton.addEventListener("click", () => {
      if (ensureIdle()) input.click();
    });
  }

  $$('input[name="pdf2img-format"], input[name="pdf2img-quality"]').forEach((radio) => {
    radio.addEventListener("change", updatePdf2imgLabels);
  });

  const generateButton = $('[data-action="generate"][data-tool="pdf2img"]');
  if (generateButton) generateButton.addEventListener("click", generatePdf2img);

  updatePdf2imgLabels();
}

async function handlePdf2imgFile(file) {
  if (!file) return;
  clearError("pdf2img");
  clearError("pdf2img-load");

  if (!isPdfFile(file)) {
    const message = "Hãy chọn một file PDF (.pdf).";
    setError("pdf2img-load", message);
    showToast(message, "error");
    return;
  }
  if (file.size > LIMITS.pdfFile) {
    const message = `“${file.name}” quá lớn (${formatBytes(file.size)}). Giới hạn hiện tại: ${formatBytes(LIMITS.pdfFile)}/file.`;
    setError("pdf2img-load", message);
    showToast(message, "error");
    return;
  }
  if (!(await hasPdfHeader(file))) {
    const message = "File đã chọn không đúng định dạng PDF.";
    setError("pdf2img-load", message);
    showToast(message, "error");
    return;
  }

  const pdf = state.pdf2img;
  const token = pdf.token + 1;
  pdf.token = token;

  clearResult("pdf2img");
  hideProgress("pdf2img");
  disposePdf2imgHandle();

  const dropWrap = $("#pdf2img-dropzone-wrap");
  const loading = $("#pdf2img-loading");
  const workspace = $("#pdf2img-workspace");
  const loadingText = $('#panel-pdf2img [data-role="pdf2img-loading-text"]');
  if (dropWrap) dropWrap.hidden = true;
  if (workspace) workspace.hidden = true;
  if (loading) loading.hidden = false;
  if (loadingText) loadingText.textContent = `Đang đọc “${file.name}” và chuẩn bị trang xem trước…`;
  refreshGenerateButtons();

  let bytes;
  let handle;
  let info = null;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== pdf.token) return;
    handle = await core.loadPdfDocument(bytes);
    if (token !== pdf.token) {
      core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw new Error("PDF không có trang nào.");
    }
    info = await core.getPdfPageInfo(handle.doc, 1);
    if (token !== pdf.token) {
      core.destroyPdfDocument(handle);
      return;
    }
  } catch (error) {
    if (token !== pdf.token) return;
    if (handle) core.destroyPdfDocument(handle);
    if (loading) loading.hidden = true;
    if (dropWrap) dropWrap.hidden = false;
    const message = core.toFriendlyError(error).message;
    setError("pdf2img-load", message);
    showToast(message, "error");
    refreshGenerateButtons();
    return;
  }

  const numPages = handle.doc.numPages;
  pdf.file = file;
  pdf.bytes = bytes;
  pdf.numPages = numPages;
  pdf.info = info;
  pdf.handle = handle;

  resetPdf2imgControls();
  const nameInput = $("#pdf2img-name");
  if (nameInput) nameInput.value = `${core.sanitizeBaseName(removeExtension(file.name), "tai-lieu")}-anh`;

  if (loading) loading.hidden = true;
  if (workspace) workspace.hidden = false;
  const docName = $('#panel-pdf2img [data-role="doc-name"]');
  const docDetail = $('#panel-pdf2img [data-role="doc-detail"]');
  const pagesEl = $('#panel-pdf2img [data-role="pdf2img-pages"]');
  const sizeEl = $('#panel-pdf2img [data-role="pdf2img-size"]');
  const pageSizeEl = $('#panel-pdf2img [data-role="pdf2img-page-size"]');
  if (docName) docName.textContent = file.name;
  if (docDetail) docDetail.textContent = `${numPages} trang · ${formatBytes(file.size)}`;
  if (pagesEl) pagesEl.textContent = `${numPages} trang`;
  if (sizeEl) sizeEl.textContent = formatBytes(file.size);
  if (pageSizeEl) {
    pageSizeEl.textContent = info
      ? `${Math.round((info.width * 25.4) / 72)} × ${Math.round((info.height * 25.4) / 72)} mm`
      : "—";
  }
  const previewBox = $("#pdf2img-preview");
  if (previewBox) previewBox.replaceChildren(createEl("span", "thumb-placeholder", "Đang tải…"));

  updatePdf2imgLabels();
  refreshGenerateButtons();
  renderPdf2imgPreview(handle, token);

  if (file.size >= LIMITS.warnFile) {
    showToast(
      `PDF khá lớn (${formatBytes(file.size)}). Trên iPhone nên đóng bớt tab khác và chọn độ nét 1x–1.5x để tránh hết bộ nhớ.`,
      "warn"
    );
  }
}

async function generatePdf2img() {
  if (!ensureIdle()) return;
  const pdf = state.pdf2img;
  if (!pdf.bytes) return;

  const format = getRadio("pdf2img-format") === "jpg" ? "jpg" : "png";
  const quality = Number(getRadio("pdf2img-quality") || 1.5);
  const nameInput = $("#pdf2img-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-anh");
  nameInput.value = base;
  const bytes = pdf.bytes;

  await runJob("pdf2img", async ({ signal, onProgress }) => {
    const output = await core.renderPdfToImages(bytes, { format, quality, baseName: base }, { signal, onProgress });
    let meta = `${output.pageCount} trang ${format.toUpperCase()} · ${qualityText(quality)} · ${formatBytes(output.blob.size)}`;
    if (output.clampedPages > 0) {
      meta += ` · ${output.clampedPages} trang được giới hạn độ phân giải để an toàn bộ nhớ`;
    }
    return {
      blob: output.blob,
      filename: output.filename,
      meta,
      toast: "Đã xuất ảnh và đóng gói ZIP!",
    };
  });
}

/* ------------------------------ Reset all ------------------------------ */

function resetAll() {
  advancedTools.resetAll();
  extraTools.resetAll();
  cryptoTools.resetAll();
  state.received = null;
  const receivedSection = $("#file-received");
  if (receivedSection) receivedSection.hidden = true;
  state.jobId += 1;
  if (state.job) {
    try {
      state.job.abort();
    } catch (error) {
      // Ignore abort errors.
    }
    state.job = null;
  }
  state.busy = false;

  const org = state.organize;
  org.token += 1;
  disposeOrganizeHandle();
  resetOrganizeSettings();
  const orgLoading = $("#organize-loading");
  const orgWorkspace = $("#organize-workspace");
  const orgDrop = $("#organize-dropzone-wrap");
  if (orgLoading) orgLoading.hidden = true;
  if (orgWorkspace) orgWorkspace.hidden = true;
  if (orgDrop) orgDrop.hidden = false;

  const pdf = state.pdf2img;
  pdf.token += 1;
  disposePdf2imgHandle();
  resetPdf2imgControls();
  const pdfLoading = $("#pdf2img-loading");
  const pdfWorkspace = $("#pdf2img-workspace");
  const pdfDrop = $("#pdf2img-dropzone-wrap");
  if (pdfLoading) pdfLoading.hidden = true;
  if (pdfWorkspace) pdfWorkspace.hidden = true;
  if (pdfDrop) pdfDrop.hidden = false;

  state.merge.items = [];
  const mergeName = $("#merge-name");
  if (mergeName) mergeName.value = "tai-lieu-ghep";
  renderMergeList();

  state.images.items.forEach((item) => {
    revokeUrl(item.previewUrl);
    if (item.thumbUrl) revokeUrl(item.thumbUrl);
  });
  state.images.items = [];
  state.images.selectedId = null;
  const imagesName = $("#images-name");
  if (imagesName) imagesName.value = "anh-thanh-pdf";
  resetImagesControls();
  resetImagesFilterControls();
  renderImagesList();

  TOOLS.forEach((tool) => {
    clearResult(tool);
    clearError(tool);
    hideProgress(tool);
  });
  clearError("organize-load");
  clearError("pdf2img-load");
  clearError("compress-load");
  clearError("watermark-load");
  clearError("redact-load");
  clearError("meta-load");
  clearError("crypto-load");
  clearError("blank-load");
  clearError("resize-load");

  [
    "merge-input",
    "organize-input",
    "images-input",
    "images-capture-input",
    "pdf2img-input",
    "compress-input",
    "watermark-input",
    "redact-input",
    "meta-input",
    "crypto-input",
    "blank-input",
    "resize-input",
  ].forEach((id) => {
    const input = document.getElementById(id);
    if (input) input.value = "";
  });

  state.urls.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      // Ignore already-revoked URLs.
    }
  });
  state.urls.clear();

  updatePdf2imgLabels();
  refreshGenerateButtons();

  const toasts = $("#toasts");
  if (toasts) toasts.replaceChildren();
  showToast("Đã xóa toàn bộ file khỏi bộ nhớ và làm mới các công cụ.", "success");
}

/* ------------------------------- Init ------------------------------- */

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./service-worker.js").catch(() => {
      // Offline cache is an enhancement; every tool still runs without it.
    });
  });
}

function init() {
  initTheme();
  fillLimitHints();
  initTabs();
  initMerge();
  initOrganize();
  initImages();
  initPdf2img();
  const toolsApi = {
    LIMITS,
    createEl,
    formatBytes,
    removeExtension,
    isPdfFile,
    fileFingerprint,
    hasPdfHeader,
    trackUrl,
    revokeUrl,
    ensureIdle,
    isBusy: () => state.busy,
    cancelJob: () => {
      if (state.job) state.job.abort();
    },
    makeAbortError,
    showToast,
    setError,
    clearError,
    showProgress,
    hideProgress,
    clearResult,
    setResult,
    runJob,
    bindDropzone,
    refreshGenerateButtons,
  };
  advancedTools.init(toolsApi);
  extraTools.init(toolsApi);
  cryptoTools.init(toolsApi);
  auditTools.init(toolsApi);

  const clearButton = $("#clear-all");
  if (clearButton) clearButton.addEventListener("click", resetAll);

  const guideOpen = $("#guide-open");
  const guideDialog = $("#guide-dialog");
  const guideClose = $("#guide-close");
  const closeGuide = () => {
    if (!guideDialog) return;
    if (guideDialog.open) guideDialog.close();
    else guideDialog.removeAttribute("open");
  };
  if (guideOpen && guideDialog) {
    guideOpen.addEventListener("click", () => {
      if (typeof guideDialog.showModal === "function" && !guideDialog.open) guideDialog.showModal();
      else guideDialog.setAttribute("open", "");
    });
  }
  if (guideClose && guideDialog) guideClose.addEventListener("click", closeGuide);
  if (guideDialog) {
    guideDialog.addEventListener("click", (event) => {
      if (event.target === guideDialog) {
        closeGuide();
        return;
      }
      const link = event.target && event.target.closest ? event.target.closest(".guide-link") : null;
      if (link && guideDialog.contains(link)) {
        const tool = link.getAttribute("data-goto");
        if (tool && TOOLS.includes(tool)) {
          closeGuide();
          if (activateTool) activateTool(tool);
        }
      }
    });
  }

  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => event.preventDefault());

  initReceivedBar();
  handleSharedQuery();
  initLaunchQueue();

  refreshGenerateButtons();
  registerServiceWorker();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}
