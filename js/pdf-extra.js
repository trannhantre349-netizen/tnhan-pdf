import * as core from "./pdf-core.js";
import * as security from "./pdf-security.js";
import * as pdfjsLib from "../vendor/pdf.min.mjs";

const PDF_MIME = "application/pdf";
const MM_TO_PT = 72 / 25.4;
const EXTRA_PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
  a5: [419.53, 595.28],
};
const MIN_CROP_PT = 18;
const COMPARE_WIDTH = 460;

const IMAGE_KIND = {
  GRAYSCALE_1BPP: (pdfjsLib.ImageKind && pdfjsLib.ImageKind.GRAYSCALE_1BPP) || 1,
  RGB_24BPP: (pdfjsLib.ImageKind && pdfjsLib.ImageKind.RGB_24BPP) || 2,
  RGBA_32BPP: (pdfjsLib.ImageKind && pdfjsLib.ImageKind.RGBA_32BPP) || 3,
};

let ctx = null;

const extra = {
  mix: {
    mode: "interleave",
    fileA: null,
    bytesA: null,
    numA: 0,
    fileB: null,
    bytesB: null,
    numB: 0,
    token: 0,
  },
  crop: {
    file: null,
    bytes: null,
    handle: null,
    token: 0,
    numPages: 0,
    currentPage: 1,
    baseCanvas: null,
    previewSeq: 0,
    paintRaf: 0,
  },
  nup: {
    file: null,
    bytes: null,
    token: 0,
    numPages: 0,
  },
  extract: {
    file: null,
    bytes: null,
    handle: null,
    token: 0,
    numPages: 0,
    text: "",
  },
  blank: {
    file: null,
    bytes: null,
    handle: null,
    token: 0,
    numPages: 0,
    scanned: false,
    scanning: false,
    scanController: null,
    suspects: [],
    removePages: new Set(),
    _thresholdTimer: 0,
  },
  resize: {
    file: null,
    bytes: null,
    token: 0,
    numPages: 0,
  },
  compare: {
    fileA: null,
    bytesA: null,
    handleA: null,
    fileB: null,
    bytesB: null,
    handleB: null,
    mode: "side",
    page: 1,
    maxPages: 0,
    zoom: 1,
    token: 0,
    seq: 0,
    raf: 0,
  },
};

/* ------------------------------- Helpers ------------------------------- */

function $(selector, root = document) {
  return root.querySelector(selector);
}

function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

function panelOf(tool) {
  return document.getElementById(`panel-${tool}`);
}

function scope(tool, selector) {
  const panel = panelOf(tool);
  return panel ? panel.querySelector(selector) : null;
}

function setText(selectorOrNode, text) {
  const node = typeof selectorOrNode === "string" ? document.querySelector(selectorOrNode) : selectorOrNode;
  if (node) node.textContent = String(text == null ? "" : text);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function getRadio(name) {
  const node = document.querySelector(`input[name="${name}"]:checked`);
  return node ? node.value : "";
}

function numOf(selector, fallback) {
  const node = $(selector);
  const value = Number(node ? node.value : fallback);
  return Number.isFinite(value) ? value : fallback;
}

function valOf(selector) {
  const node = $(selector);
  return node ? node.value : "";
}

function checked(selector) {
  const node = $(selector);
  return Boolean(node && node.checked);
}

function userError(message) {
  const error = new Error(message);
  error.name = "UserFacingError";
  return error;
}

function checkAbort(signal) {
  if (signal && signal.aborted) {
    const error = new Error("Đã hủy xử lý.");
    error.name = "AbortError";
    throw error;
  }
}

function report(onProgress, percent, label) {
  if (typeof onProgress !== "function") return;
  onProgress({ percent: clamp(percent, 0, 100), label });
}

function yieldToMain() {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function getPdfLib() {
  const lib = globalThis.PDFLib;
  if (!lib || typeof lib.PDFDocument !== "function") {
    throw userError("Thư viện PDF-lib chưa được tải. Hãy tải lại trang rồi thử lại.");
  }
  return lib;
}

function getJSZip() {
  const lib = globalThis.JSZip;
  if (!lib) throw userError("Thư viện JSZip chưa được tải. Hãy tải lại trang rồi thử lại.");
  return lib;
}

function toUint8(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw userError("Dữ liệu PDF không hợp lệ.");
}

function applyCreatorMetadata(doc) {
  try {
    doc.setCreator("TNhan PDF Offline");
    doc.setProducer("TNhan PDF Offline");
  } catch (error) {
    // Metadata is optional; never fail an export because of it.
  }
}

function freeCanvas(canvas) {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch (error) {
    // Ignore canvas cleanup errors.
  }
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(userError("Không tạo được ảnh từ canvas."));
        },
        type,
        quality
      );
    } catch (error) {
      reject(error);
    }
  });
}

function baseFromName(name, suffix) {
  const cleaned = core.sanitizeBaseName(ctx.removeExtension(name || ""), "tai-lieu");
  return `${cleaned}-${suffix}`;
}

function normalizeAngle(angle) {
  const value = Number(angle) || 0;
  return ((value % 360) + 360) % 360;
}

function pdfValidationMessage(file) {
  if (!file) return "Hãy chọn một file PDF (.pdf).";
  if (!ctx.isPdfFile(file)) return "Hãy chọn một file PDF (.pdf).";
  if (file.size > ctx.LIMITS.pdfFile) {
    return `“${file.name}” quá lớn (${ctx.formatBytes(file.size)}). Giới hạn hiện tại: ${ctx.formatBytes(
      ctx.LIMITS.pdfFile
    )}/file.`;
  }
  return "";
}

async function passesPdfHeader(file) {
  try {
    return await ctx.hasPdfHeader(file);
  } catch (error) {
    return false;
  }
}

function setLoadingView(tool, text) {
  const drop = document.getElementById(`${tool}-dropzone-wrap`);
  const loading = document.getElementById(`${tool}-loading`);
  const workspace = document.getElementById(`${tool}-workspace`);
  if (drop) drop.hidden = true;
  if (workspace) workspace.hidden = true;
  if (loading) loading.hidden = false;
  const loadingText = scope(tool, `[data-role="${tool}-loading-text"]`);
  if (loadingText) loadingText.textContent = text;
}

function setWorkspaceView(tool) {
  const drop = document.getElementById(`${tool}-dropzone-wrap`);
  const loading = document.getElementById(`${tool}-loading`);
  const workspace = document.getElementById(`${tool}-workspace`);
  if (drop) drop.hidden = true;
  if (loading) loading.hidden = true;
  if (workspace) workspace.hidden = false;
}

function restoreDropzoneView(tool) {
  const drop = document.getElementById(`${tool}-dropzone-wrap`);
  const loading = document.getElementById(`${tool}-loading`);
  const workspace = document.getElementById(`${tool}-workspace`);
  if (loading) loading.hidden = true;
  if (workspace) workspace.hidden = true;
  if (drop) drop.hidden = false;
}

function setDocBar(tool, file, numPages) {
  const panel = panelOf(tool);
  if (!panel) return;
  setText(panel.querySelector('[data-role="doc-name"]'), file.name || "tai-lieu.pdf");
  setText(panel.querySelector('[data-role="doc-detail"]'), `${numPages} trang · ${ctx.formatBytes(file.size)}`);
}

function showLoadError(tool, message) {
  ctx.setError(`${tool}-load`, message);
  ctx.showToast(message, "error");
}

/* -------------------------- Shared PDF-lib bits -------------------------- */

function pageTargetSize(sizeKey, orient, sourceWidth, sourceHeight) {
  const base = EXTRA_PAGE_SIZES[sizeKey] || EXTRA_PAGE_SIZES.a4;
  const long = Math.max(base[0], base[1]);
  const short = Math.min(base[0], base[1]);
  if (orient === "landscape") return [long, short];
  if (orient === "portrait") return [short, long];
  return sourceWidth > sourceHeight ? [long, short] : [short, long];
}

/* ================================ 1. MIX ================================ */

function updateMixUi() {
  const mix = extra.mix;
  const mode = mix.mode;
  const interleave = scope("mix", '[data-feature="mix-interleave"]');
  const reverse = scope("mix", '[data-feature="mix-reverse"]');
  if (interleave) interleave.hidden = mode !== "interleave";
  if (reverse) reverse.hidden = mode !== "reverse";

  setText('#panel-mix [data-role="mix-a-name"]', mix.fileA ? `${mix.fileA.name} · ${mix.numA} trang` : "Chưa chọn file");
  setText('#panel-mix [data-role="mix-b-name"]', mix.fileB ? `${mix.fileB.name} · ${mix.numB} trang` : "Chưa chọn file");

  const summary = scope("mix", '[data-role="mix-summary"]');
  if (summary) {
    if (mode === "reverse") {
      summary.textContent = mix.fileA
        ? `Sẽ đảo ngược ${mix.numA} trang của “${mix.fileA.name}” (trang cuối lên đầu).`
        : "Chọn một PDF để đảo ngược thứ tự trang.";
    } else if (mix.fileA && mix.fileB) {
      const total = mix.numA + mix.numB;
      summary.textContent = `Dự kiến ${total} trang · xen kẽ ${mix.numA} trang file A với ${mix.numB} trang file B.`;
    } else {
      summary.textContent = "Chọn PDF A và PDF B để trộn xen kẽ hai mặt.";
    }
  }
  ctx.refreshGenerateButtons();
}

async function handleMixFile(slot, file) {
  if (!file || !ctx.ensureIdle()) return;
  const mix = extra.mix;
  const message = pdfValidationMessage(file);
  if (message) {
    ctx.showToast(message, "error");
    return;
  }
  if (!(await passesPdfHeader(file))) {
    ctx.showToast("File đã chọn không đúng định dạng PDF.", "error");
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const handle = await core.loadPdfDocument(bytes);
    const numPages = handle.doc.numPages;
    await core.destroyPdfDocument(handle);
    if (!numPages) throw userError("PDF không có trang nào.");
    if (slot === "a") {
      mix.fileA = file;
      mix.bytesA = bytes;
      mix.numA = numPages;
    } else {
      mix.fileB = file;
      mix.bytesB = bytes;
      mix.numB = numPages;
    }
    updateMixUi();
    ctx.showToast(`${slot === "a" ? "PDF A" : "PDF B"}: ${numPages} trang.`, "success");
  } catch (error) {
    ctx.showToast(core.toFriendlyError(error).message, "error");
  }
}

async function buildInterleavedPdf(bytesA, bytesB, options, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 6, "Đang đọc hai file PDF…");
  let docA;
  let docB;
  try {
    docA = await lib.PDFDocument.load(toUint8(bytesA));
    docB = await lib.PDFDocument.load(toUint8(bytesB));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  checkAbort(signal);
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);

  let aOrder = Array.from({ length: docA.getPageCount() }, (_, index) => index);
  let bOrder = Array.from({ length: docB.getPageCount() }, (_, index) => index);
  if (options.reverseB) bOrder = bOrder.reverse();

  report(onProgress, 30, "Đang sao chép trang…");
  let pagesA = [];
  let pagesB = [];
  try {
    if (aOrder.length) pagesA = await out.copyPages(docA, aOrder);
    if (bOrder.length) pagesB = await out.copyPages(docB, bOrder);
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  checkAbort(signal);

  const maxLen = Math.max(pagesA.length, pagesB.length);
  const firstIsA = options.oddFirst;
  let added = 0;
  for (let index = 0; index < maxLen; index += 1) {
    checkAbort(signal);
    const pair = firstIsA ? [pagesA, pagesB] : [pagesB, pagesA];
    pair.forEach((group) => {
      if (group[index]) {
        out.addPage(group[index]);
        added += 1;
      }
    });
    if (index % 12 === 0) {
      report(onProgress, 30 + (index / Math.max(1, maxLen)) * 55, `Đang ghép trang ${added}…`);
      await yieldToMain();
    }
  }

  report(onProgress, 90, "Đang tạo file PDF…");
  let bytes;
  try {
    bytes = await out.save();
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: out.getPageCount() };
}

async function buildReversedPdf(bytes, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 6, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(bytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  checkAbort(signal);
  const count = doc.getPageCount();
  const order = Array.from({ length: count }, (_, index) => count - 1 - index);
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);
  report(onProgress, 40, "Đang đảo ngược trang…");
  const pages = await out.copyPages(doc, order);
  pages.forEach((page) => out.addPage(page));
  checkAbort(signal);
  report(onProgress, 90, "Đang tạo file PDF…");
  const bytes2 = await out.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes: bytes2, pageCount: count };
}

async function generateMix() {
  if (!ctx.ensureIdle()) return;
  const mix = extra.mix;
  const reverseMode = mix.mode === "reverse";
  if (!mix.bytesA) {
    ctx.showToast("Hãy chọn PDF A trước.", "info");
    return;
  }
  if (!reverseMode && !mix.bytesB) {
    ctx.showToast("Hãy chọn PDF B cho chế độ trộn xen kẽ.", "info");
    return;
  }
  const nameInput = $("#mix-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-tron");
  nameInput.value = base;

  if (reverseMode) {
    await ctx.runJob("mix", async ({ signal, onProgress }) => {
      const output = await buildReversedPdf(mix.bytesA, { signal, onProgress });
      const blob = new Blob([output.bytes], { type: PDF_MIME });
      return {
        blob,
        filename: `${base}.pdf`,
        meta: `${output.pageCount} trang đảo ngược · ${ctx.formatBytes(blob.size)}${security.signatureSuffix(mix.bytesA)}`,
        toast: "Đã đảo ngược thứ tự trang!",
      };
    });
    return;
  }

  const options = {
    reverseB: checked("#mix-reverse-b"),
    oddFirst: (getRadio("mix-order") || "odd-first") === "odd-first",
  };
  await ctx.runJob("mix", async ({ signal, onProgress }) => {
    const output = await buildInterleavedPdf(mix.bytesA, mix.bytesB, options, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · ${options.oddFirst ? "lẻ trước" : "chẵn trước"}${
        options.reverseB ? " · B đảo ngược" : ""
      } · ${ctx.formatBytes(blob.size)}${
        [mix.bytesA, mix.bytesB].some((b) => security.scanPdfBytes(b).signature.suspected)
          ? " · có dấu hiệu chữ ký số (bản sao có thể làm mất hiệu lực)"
          : ""
      }`,
      toast: "Đã trộn xen kẽ hai mặt!",
    };
  });
}

function resetMixControls() {
  const interleave = document.querySelector('input[name="mix-mode"][value="interleave"]');
  if (interleave) interleave.checked = true;
  const oddFirst = document.querySelector('input[name="mix-order"][value="odd-first"]');
  if (oddFirst) oddFirst.checked = true;
  const reverseB = $("#mix-reverse-b");
  if (reverseB) reverseB.checked = false;
  const nameInput = $("#mix-name");
  if (nameInput) nameInput.value = "tai-lieu-tron";
  const aInput = $("#mix-a-input");
  const bInput = $("#mix-b-input");
  if (aInput) aInput.value = "";
  if (bInput) bInput.value = "";
}

function initMix() {
  const aInput = $("#mix-a-input");
  const bInput = $("#mix-b-input");
  const pickA = scope("mix", '[data-action="mix-pick-a"]');
  const pickB = scope("mix", '[data-action="mix-pick-b"]');
  if (pickA && aInput) {
    pickA.addEventListener("click", () => {
      if (ctx.ensureIdle()) aInput.click();
    });
    aInput.addEventListener("change", () => {
      const files = Array.from(aInput.files || []);
      aInput.value = "";
      if (files.length) handleMixFile("a", files[0]);
    });
  }
  if (pickB && bInput) {
    pickB.addEventListener("click", () => {
      if (ctx.ensureIdle()) bInput.click();
    });
    bInput.addEventListener("change", () => {
      const files = Array.from(bInput.files || []);
      bInput.value = "";
      if (files.length) handleMixFile("b", files[0]);
    });
  }

  const settings = $("#mix-settings");
  if (settings) {
    const onChange = () => {
      extra.mix.mode = getRadio("mix-mode") || "interleave";
      updateMixUi();
    };
    settings.addEventListener("change", onChange);
    settings.addEventListener("input", onChange);
  }

  const generateButton = scope("mix", '[data-action="generate"][data-tool="mix"]');
  if (generateButton) generateButton.addEventListener("click", generateMix);

  resetMixControls();
  updateMixUi();
}

/* =============================== 2. CROP =============================== */

function updateCropUi() {
  const mode = getRadio("crop-mode") || "margins";
  const margins = scope("crop", '[data-feature="crop-margins"]');
  const resize = scope("crop", '[data-feature="crop-resize"]');
  if (margins) margins.hidden = mode !== "margins";
  if (resize) resize.hidden = mode !== "resize";
  const st = extra.crop;
  const summary = scope("crop", '[data-role="crop-summary"]');
  if (summary) {
    if (!st.bytes) {
      summary.textContent = "Chưa có PDF nào được chọn.";
    } else if (mode === "margins") {
      const applyLabel = { all: "tất cả trang", odd: "trang lẻ", even: "trang chẵn" };
      summary.textContent = `${st.numPages} trang · cắt lề (${applyLabel[getRadio("crop-apply")] || "tất cả trang"}) và ghi CropBox mới.`;
    } else {
      const size = (valOf("#crop-size") || "a4").toUpperCase();
      summary.textContent = `${st.numPages} trang · đồng bộ khổ ${size} (${valOf("#crop-orient") || "portrait"}).`;
    }
  }
  ctx.refreshGenerateButtons();
}

function updateCropPageNav() {
  const st = extra.crop;
  setText('#panel-crop [data-role="crop-page-label"]', `Trang ${st.currentPage} / ${Math.max(1, st.numPages)}`);
  const prev = scope("crop", '[data-action="crop-prev"]');
  const next = scope("crop", '[data-action="crop-next"]');
  if (prev) prev.disabled = !st.handle || st.currentPage <= 1;
  if (next) next.disabled = !st.handle || st.currentPage >= st.numPages;
}

function clearCropBaseCanvas() {
  const st = extra.crop;
  if (st.baseCanvas) {
    freeCanvas(st.baseCanvas);
    st.baseCanvas = null;
  }
}

function paintCropOverlay() {
  const box = $("#crop-preview");
  if (!box || !extra.crop.baseCanvas) return;
  const base = extra.crop.baseCanvas;
  const canvas = box.querySelector("canvas");
  if (!canvas) return;
  const c = canvas.getContext("2d");
  if (!c) return;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, canvas.width, canvas.height);
  c.drawImage(base, 0, 0, canvas.width, canvas.height);

  const page = extra.crop.currentPreviewInfo || { width: 595.28, height: 841.89 };
  const swap = normalizeAngle(page.rotation) === 90 || normalizeAngle(page.rotation) === 270;
  const vw = swap ? page.height : page.width;
  const vh = swap ? page.width : page.height;
  let left = numOf("#crop-left", 0);
  let right = numOf("#crop-right", 0);
  let top = numOf("#crop-top", 0);
  let bottom = numOf("#crop-bottom", 0);
  if (swap) {
    const tmpLeft = left;
    left = top;
    top = right;
    right = bottom;
    bottom = tmpLeft;
  }
  const fx = ((left || 0) + (right || 0)) / vw;
  const fy = ((top || 0) + (bottom || 0)) / vh;
  if (fx <= 0 && fy <= 0) return;
  const sx = canvas.width * (left / vw);
  const sy = canvas.height * (top / vh);
  const sw = canvas.width * (1 - (left + right) / vw);
  const sh = canvas.height * (1 - (top + bottom) / vh);
  c.save();
  c.fillStyle = "rgba(210, 60, 60, 0.16)";
  c.fillRect(0, 0, canvas.width, sy);
  c.fillRect(0, sy + sh, canvas.width, canvas.height - sy - sh);
  c.fillRect(0, sy, sx, sh);
  c.fillRect(sx + sw, sy, canvas.width - sx - sw, sh);
  c.strokeStyle = "#d23c3c";
  c.lineWidth = 2;
  c.setLineDash([8, 5]);
  c.strokeRect(sx, sy, Math.max(1, sw), Math.max(1, sh));
  c.restore();
}

async function renderCropPreview(pageNumber) {
  const st = extra.crop;
  if (!st.handle) return;
  const token = st.token;
  const seq = st.previewSeq + 1;
  st.previewSeq = seq;
  const box = $("#crop-preview");
  if (box) {
    const oldCanvas = box.querySelector("canvas");
    if (oldCanvas) freeCanvas(oldCanvas);
    box.replaceChildren(ctx.createEl("span", "thumb-placeholder", `Đang tải trang ${pageNumber}…`));
  }
  updateCropPageNav();
  try {
    const info = await core.getPdfPageInfo(st.handle.doc, pageNumber);
    const canvas = await core.renderPdfPageToCanvas(st.handle.doc, pageNumber, {
      maxWidth: 460,
      maxHeight: 620,
      scaleCap: 1.3,
    });
    if (token !== st.token || seq !== st.previewSeq || !st.handle) {
      freeCanvas(canvas);
      return;
    }
    clearCropBaseCanvas();
    st.baseCanvas = canvas;
    st.currentPreviewInfo = info;
    const currentBox = $("#crop-preview");
    if (currentBox) currentBox.replaceChildren(canvas);
    paintCropOverlay();
  } catch (error) {
    if (token === st.token && seq === st.previewSeq) {
      const currentBox = $("#crop-preview");
      if (currentBox && !currentBox.querySelector("canvas")) {
        currentBox.replaceChildren(ctx.createEl("span", "thumb-placeholder", "Không xem trước được trang này"));
      }
    }
  }
}

function scheduleCropPreview() {
  const st = extra.crop;
  if (st.paintRaf) return;
  st.paintRaf = window.requestAnimationFrame(() => {
    st.paintRaf = 0;
    paintCropOverlay();
  });
}

async function changeCropPage(delta) {
  if (!ctx.ensureIdle()) return;
  const st = extra.crop;
  if (!st.handle) return;
  const next = clamp(st.currentPage + delta, 1, st.numPages);
  if (next === st.currentPage) return;
  st.currentPage = next;
  updateCropPageNav();
  await renderCropPreview(next);
}

async function handleCropFile(file) {
  if (!file) return;
  ctx.clearError("crop");
  ctx.clearError("crop-load");
  const message = pdfValidationMessage(file);
  if (message) {
    showLoadError("crop", message);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("crop", "File đã chọn không đúng định dạng PDF.");
    return;
  }
  const st = extra.crop;
  const token = st.token + 1;
  st.token = token;
  ctx.clearResult("crop");
  ctx.hideProgress("crop");
  disposeCropPdf();
  resetCropControls();
  setLoadingView("crop", `Đang đọc “${file.name}” và chuẩn bị trang xem trước…`);
  updateCropUi();
  updateCropPageNav();
  ctx.refreshGenerateButtons();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    const handle = await core.loadPdfDocument(bytes);
    if (token !== st.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw userError("PDF không có trang nào.");
    }
    st.file = file;
    st.bytes = bytes;
    st.handle = handle;
    st.numPages = handle.doc.numPages;
    st.currentPage = 1;
    const nameInput = $("#crop-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "cat-le");
    setDocBar("crop", file, st.numPages);
    setWorkspaceView("crop");
    updateCropUi();
    updateCropPageNav();
    ctx.refreshGenerateButtons();
    await renderCropPreview(1);
  } catch (error) {
    if (token !== st.token) return;
    disposeCropPdf();
    restoreDropzoneView("crop");
    const friendly = core.toFriendlyError(error).message;
    showLoadError("crop", friendly);
    updateCropUi();
    updateCropPageNav();
    ctx.refreshGenerateButtons();
  }
}

function disposeCropPdf() {
  const st = extra.crop;
  const handle = st.handle;
  st.handle = null;
  st.file = null;
  st.bytes = null;
  st.numPages = 0;
  st.currentPage = 1;
  st.previewSeq += 1;
  clearCropBaseCanvas();
  if (handle) core.destroyPdfDocument(handle);
}

function resetCropControls() {
  const setValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value;
  };
  ["#crop-top", "#crop-bottom", "#crop-left", "#crop-right"].forEach((id) => setValue(id, "0"));
  const applyAll = document.querySelector('input[name="crop-apply"][value="all"]');
  if (applyAll) applyAll.checked = true;
  const margins = document.querySelector('input[name="crop-mode"][value="margins"]');
  if (margins) margins.checked = true;
  setValue("#crop-size", "a4");
  const portrait = document.querySelector('input[name="crop-orient"][value="portrait"]');
  if (portrait) portrait.checked = true;
  setValue("#crop-binding", "0");
  setValue("#crop-name", "tai-lieu-cat-le");
}

async function cropMarginsPdf(sourceBytes, options, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 6, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");
  const toPt = (value) => Math.max(0, Number(value) || 0) * MM_TO_PT;
  const margin = {
    left: toPt(options.left),
    right: toPt(options.right),
    top: toPt(options.top),
    bottom: toPt(options.bottom),
  };
  let changed = 0;
  for (let index = 0; index < numPages; index += 1) {
    checkAbort(signal);
    const pageNumber = index + 1;
    const isOdd = pageNumber % 2 === 1;
    const apply = options.apply === "all" || (options.apply === "odd" && isOdd) || (options.apply === "even" && !isOdd);
    if (!apply) continue;
    report(onProgress, 6 + (index / numPages) * 84, `Đang cắt lề trang ${pageNumber}/${numPages}…`);
    const page = doc.getPage(index);
    const { width: baseW, height: baseH } = page.getSize();
    const rot = normalizeAngle(page.getRotation().angle);
    const swap = rot === 90 || rot === 270;
    const insetLeft = swap ? margin.top : margin.left;
    const insetRight = swap ? margin.bottom : margin.right;
    const insetTop = swap ? margin.right : margin.top;
    const insetBottom = swap ? margin.left : margin.bottom;
    const newW = Math.max(MIN_CROP_PT, baseW - insetLeft - insetRight);
    const newH = Math.max(MIN_CROP_PT, baseH - insetTop - insetBottom);
    const x = clamp(insetLeft, 0, Math.max(0, baseW - newW));
    const y = clamp(insetBottom, 0, Math.max(0, baseH - newH));
    page.setCropBox(x, y, newW, newH);
    changed += 1;
    if (index % 12 === 0) await yieldToMain();
  }
  if (!changed) throw userError("Không có trang nào được cắt. Hãy kiểm tra phạm vi áp dụng.");
  applyCreatorMetadata(doc);
  report(onProgress, 94, "Đang tạo file PDF…");
  const bytes = await doc.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: numPages, changed };
}

async function resizePdfPages(sourceBytes, options, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 6, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);
  const binding = Math.max(0, Number(options.binding) || 0) * MM_TO_PT;

  for (let index = 0; index < numPages; index += 1) {
    checkAbort(signal);
    const pageNumber = index + 1;
    report(onProgress, 6 + (index / numPages) * 84, `Đang đồng bộ trang ${pageNumber}/${numPages}…`);
    const srcPage = doc.getPage(index);
    const { width, height } = srcPage.getSize();
    const [targetW, targetH] = pageTargetSize(options.size, options.orient, width, height);
    const page = out.addPage([targetW, targetH]);
    const embedded = await out.embedPage(srcPage);
    const availW = Math.max(1, targetW - binding * 2);
    const availH = Math.max(1, targetH - binding * 2);
    const scale = Math.min(availW / Math.max(1, width), availH / Math.max(1, height));
    const drawW = width * scale;
    const drawH = height * scale;
    const drawX = binding + (availW - drawW) / 2;
    const drawY = binding + (availH - drawH) / 2;
    page.drawPage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });
    if (index % 8 === 0) await yieldToMain();
  }

  report(onProgress, 94, "Đang tạo file PDF…");
  const bytes = await out.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: numPages };
}

async function generateCrop() {
  if (!ctx.ensureIdle()) return;
  const st = extra.crop;
  if (!st.bytes) {
    ctx.showToast("Hãy chọn một file PDF để cắt lề.", "info");
    return;
  }
  const mode = getRadio("crop-mode") || "margins";
  const nameInput = $("#crop-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-cat-le");
  nameInput.value = base;
  const bytes = st.bytes;

  if (mode === "margins") {
    const options = {
      top: numOf("#crop-top", 0),
      bottom: numOf("#crop-bottom", 0),
      left: numOf("#crop-left", 0),
      right: numOf("#crop-right", 0),
      apply: getRadio("crop-apply") || "all",
    };
    if (options.top <= 0 && options.bottom <= 0 && options.left <= 0 && options.right <= 0) {
      ctx.setError("crop", "Nhập ít nhất một lề (mm) lớn hơn 0 để cắt.");
      ctx.showToast("Nhập ít nhất một lề (mm) lớn hơn 0 để cắt.", "error");
      return;
    }
    ctx.clearError("crop");
    await ctx.runJob("crop", async ({ signal, onProgress }) => {
      const output = await cropMarginsPdf(bytes, options, { signal, onProgress });
      const blob = new Blob([output.bytes], { type: PDF_MIME });
      const applyLabel = options.apply === "all" ? "tất cả" : options.apply === "odd" ? "trang lẻ" : "trang chẵn";
      return {
        blob,
        filename: `${base}.pdf`,
        meta: `${output.changed}/${output.pageCount} trang · cắt lề ${applyLabel} · ${ctx.formatBytes(blob.size)}${security.signatureSuffix(bytes)}`,
        toast: "Đã cắt lề bằng CropBox!",
      };
    });
    return;
  }

  const options = {
    size: valOf("#crop-size") || "a4",
    orient: getRadio("crop-orient") || "portrait",
    binding: numOf("#crop-binding", 0),
  };
  ctx.clearError("crop");
  await ctx.runJob("crop", async ({ signal, onProgress }) => {
    const output = await resizePdfPages(bytes, options, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · khổ ${options.size.toUpperCase()} (${options.orient}) · ${ctx.formatBytes(
        blob.size
      )}${security.signatureSuffix(bytes)}`,
      toast: "Đã đồng bộ khổ giấy (giữ vector sắc nét)!",
    };
  });
}

function initCrop() {
  const input = $("#crop-input");
  ctx.bindDropzone("crop", input, (files) => handleCropFile(files[0]));
  const replace = scope("crop", '[data-action="crop-replace"]');
  if (replace) {
    replace.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }
  const prev = scope("crop", '[data-action="crop-prev"]');
  const next = scope("crop", '[data-action="crop-next"]');
  if (prev) prev.addEventListener("click", () => changeCropPage(-1));
  if (next) next.addEventListener("click", () => changeCropPage(1));

  const settings = $("#crop-settings");
  if (settings) {
    const onChange = () => {
      updateCropUi();
      if (getRadio("crop-mode") === "margins") scheduleCropPreview();
    };
    settings.addEventListener("input", onChange);
    settings.addEventListener("change", onChange);
  }
  const generateButton = scope("crop", '[data-action="generate"][data-tool="crop"]');
  if (generateButton) generateButton.addEventListener("click", generateCrop);

  resetCropControls();
  updateCropUi();
  updateCropPageNav();
}

/* =============================== 3. N-UP =============================== */

function updateNupUi() {
  const mode = getRadio("nup-mode") || "nup";
  const compose = scope("nup", '[data-feature="nup-compose"]');
  const split = scope("nup", '[data-feature="nup-split"]');
  if (compose) compose.hidden = mode !== "nup";
  if (split) split.hidden = mode !== "split";
  const st = extra.nup;
  const summary = scope("nup", '[data-role="nup-summary"]');
  if (summary) {
    if (!st.bytes) {
      summary.textContent = "Chưa có PDF nào được chọn.";
    } else if (mode === "nup") {
      const per = getRadio("nup-per") || "2";
      const sheets = Math.ceil(st.numPages / Number(per));
      summary.textContent = `${st.numPages} trang · ${per} trang/tờ · dự kiến ${sheets} tờ.`;
    } else {
      summary.textContent = `${st.numPages} trang · chia đôi ${
        getRadio("nup-split-axis") === "horizontal" ? "ngang" : "dọc"
      } · dự kiến ${st.numPages * 2} trang.`;
    }
  }
  ctx.refreshGenerateButtons();
}

async function handleNupFile(file) {
  if (!file) return;
  ctx.clearError("nup");
  ctx.clearError("nup-load");
  const message = pdfValidationMessage(file);
  if (message) {
    showLoadError("nup", message);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("nup", "File đã chọn không đúng định dạng PDF.");
    return;
  }
  const st = extra.nup;
  const token = st.token + 1;
  st.token = token;
  ctx.clearResult("nup");
  ctx.hideProgress("nup");
  resetNupControls();
  setLoadingView("nup", `Đang đọc “${file.name}”…`);
  ctx.refreshGenerateButtons();
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    const handle = await core.loadPdfDocument(bytes);
    const numPages = handle.doc.numPages;
    await core.destroyPdfDocument(handle);
    if (token !== st.token) return;
    if (!numPages) throw userError("PDF không có trang nào.");
    st.file = file;
    st.bytes = bytes;
    st.numPages = numPages;
    const nameInput = $("#nup-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "ghep-trang");
    setDocBar("nup", file, numPages);
    setWorkspaceView("nup");
    updateNupUi();
    ctx.refreshGenerateButtons();
  } catch (error) {
    if (token !== st.token) return;
    st.file = null;
    st.bytes = null;
    st.numPages = 0;
    restoreDropzoneView("nup");
    const friendly = core.toFriendlyError(error).message;
    showLoadError("nup", friendly);
    updateNupUi();
    ctx.refreshGenerateButtons();
  }
}

function resetNupControls() {
  const modeNup = document.querySelector('input[name="nup-mode"][value="nup"]');
  if (modeNup) modeNup.checked = true;
  const per2 = document.querySelector('input[name="nup-per"][value="2"]');
  if (per2) per2.checked = true;
  const portrait = document.querySelector('input[name="nup-orient"][value="portrait"]');
  if (portrait) portrait.checked = true;
  const vertical = document.querySelector('input[name="nup-split-axis"][value="vertical"]');
  if (vertical) vertical.checked = true;
  const ltr = document.querySelector('input[name="nup-split-order"][value="ltr"]');
  if (ltr) ltr.checked = true;
  const setValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value;
  };
  setValue("#nup-size", "a4");
  setValue("#nup-margin", "10");
  setValue("#nup-gap", "6");
  setValue("#nup-name", "tai-lieu-ghep-trang");
  const border = $("#nup-border");
  if (border) border.checked = false;
}

async function buildNupPdf(sourceBytes, options, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 6, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);
  const base = EXTRA_PAGE_SIZES[options.size] || EXTRA_PAGE_SIZES.a4;
  const long = Math.max(base[0], base[1]);
  const short = Math.min(base[0], base[1]);
  const landscape = options.orient === "landscape";
  const targetW = landscape ? long : short;
  const targetH = landscape ? short : long;
  const margin = Math.max(0, options.margin) * MM_TO_PT;
  const gap = Math.max(0, options.gap) * MM_TO_PT;
  const per = options.per === 4 ? 4 : 2;
  const cols = 2;
  const rows = per === 4 ? 2 : 1;
  const cellW = Math.max(24, (targetW - margin * 2 - gap * (cols - 1)) / cols);
  const cellH = Math.max(24, (targetH - margin * 2 - gap * (rows - 1)) / rows);
  const sheetCount = Math.ceil(numPages / per);
  const borderColor = lib.rgb(0.62, 0.66, 0.72);

  for (let sheetIndex = 0; sheetIndex < sheetCount; sheetIndex += 1) {
    checkAbort(signal);
    report(onProgress, 6 + (sheetIndex / sheetCount) * 84, `Đang ghép tờ ${sheetIndex + 1}/${sheetCount}…`);
    const sheet = out.addPage([targetW, targetH]);
    for (let slot = 0; slot < per; slot += 1) {
      const sourceIndex = sheetIndex * per + slot;
      if (sourceIndex >= numPages) break;
      const col = slot % cols;
      const row = Math.floor(slot / cols);
      const cellX = margin + col * (cellW + gap);
      const cellY = targetH - margin - (row + 1) * cellH - row * gap;
      const srcPage = doc.getPage(sourceIndex);
      const { width, height } = srcPage.getSize();
      const scale = Math.min(cellW / Math.max(1, width), cellH / Math.max(1, height));
      const drawW = width * scale;
      const drawH = height * scale;
      const drawX = cellX + (cellW - drawW) / 2;
      const drawY = cellY + (cellH - drawH) / 2;
      const embedded = await out.embedPage(srcPage);
      sheet.drawPage(embedded, { x: drawX, y: drawY, width: drawW, height: drawH });
      if (options.border) {
        sheet.drawRectangle({
          x: cellX,
          y: cellY,
          width: cellW,
          height: cellH,
          borderWidth: 0.6,
          borderColor,
        });
      }
    }
    if (sheetIndex % 4 === 0) await yieldToMain();
  }

  report(onProgress, 94, "Đang tạo file PDF…");
  const bytes = await out.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: out.getPageCount() };
}

async function splitPdfPages(sourceBytes, options, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 6, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);
  const vertical = options.axis !== "horizontal";

  for (let index = 0; index < numPages; index += 1) {
    checkAbort(signal);
    report(onProgress, 6 + (index / numPages) * 84, `Đang chia trang ${index + 1}/${numPages}…`);
    const srcPage = doc.getPage(index);
    const { width, height } = srcPage.getSize();
    const embedded = await out.embedPage(srcPage);

    const halves = [];
    if (vertical) {
      const halfW = width / 2;
      halves.push({ size: [halfW, height], draws: [{ x: 0, y: 0 }] });
      halves.push({ size: [halfW, height], draws: [{ x: -halfW, y: 0 }] });
    } else {
      const halfH = height / 2;
      halves.push({ size: [width, halfH], draws: [{ x: 0, y: -halfH }] });
      halves.push({ size: [width, halfH], draws: [{ x: 0, y: 0 }] });
    }
    if (options.order === "rtl") halves.reverse();

    halves.forEach((half) => {
      const page = out.addPage(half.size);
      page.drawPage(embedded, {
        x: half.draws[0].x,
        y: half.draws[0].y,
        width,
        height,
      });
    });
    if (index % 8 === 0) await yieldToMain();
  }

  report(onProgress, 94, "Đang tạo file PDF…");
  const bytes = await out.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: out.getPageCount() };
}

async function generateNup() {
  if (!ctx.ensureIdle()) return;
  const st = extra.nup;
  if (!st.bytes) {
    ctx.showToast("Hãy chọn một file PDF để ghép / chia trang.", "info");
    return;
  }
  const mode = getRadio("nup-mode") || "nup";
  const nameInput = $("#nup-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-ghep-trang");
  nameInput.value = base;
  const bytes = st.bytes;
  ctx.clearError("nup");

  if (mode === "nup") {
    const options = {
      per: Number(getRadio("nup-per") || "2") === 4 ? 4 : 2,
      size: valOf("#nup-size") || "a4",
      orient: getRadio("nup-orient") || "portrait",
      margin: numOf("#nup-margin", 10),
      gap: numOf("#nup-gap", 6),
      border: checked("#nup-border"),
    };
    await ctx.runJob("nup", async ({ signal, onProgress }) => {
      const output = await buildNupPdf(bytes, options, { signal, onProgress });
      const blob = new Blob([output.bytes], { type: PDF_MIME });
      return {
        blob,
        filename: `${base}.pdf`,
        meta: `${output.pageCount} tờ · ${options.per} trang/tờ · ${options.size.toUpperCase()} · ${ctx.formatBytes(
          blob.size
        )}${security.signatureSuffix(bytes)}`,
        toast: "Đã ghép N-up bằng ảnh vector sắc nét!",
      };
    });
    return;
  }

  const options = {
    axis: getRadio("nup-split-axis") || "vertical",
    order: getRadio("nup-split-order") || "ltr",
  };
  await ctx.runJob("nup", async ({ signal, onProgress }) => {
    const output = await splitPdfPages(bytes, options, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · chia đôi ${options.axis === "horizontal" ? "ngang" : "dọc"} · ${ctx.formatBytes(
        blob.size
      )}${security.signatureSuffix(bytes)}`,
      toast: "Đã chia đôi trang!",
    };
  });
}

function initNup() {
  const input = $("#nup-input");
  ctx.bindDropzone("nup", input, (files) => handleNupFile(files[0]));
  const replace = scope("nup", '[data-action="nup-replace"]');
  if (replace) {
    replace.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }
  const settings = $("#nup-settings");
  if (settings) {
    const onChange = () => updateNupUi();
    settings.addEventListener("input", onChange);
    settings.addEventListener("change", onChange);
  }
  const generateButton = scope("nup", '[data-action="generate"][data-tool="nup"]');
  if (generateButton) generateButton.addEventListener("click", generateNup);

  resetNupControls();
  updateNupUi();
}

/* ============================== 4. EXTRACT ============================== */

function updateExtractUi() {
  const mode = getRadio("extract-mode") || "text";
  const textBlock = scope("extract", '[data-feature="extract-text"]');
  const imageBlock = scope("extract", '[data-feature="extract-images"]');
  if (textBlock) textBlock.hidden = mode !== "text";
  if (imageBlock) imageBlock.hidden = mode !== "images";
  const st = extra.extract;
  const summary = scope("extract", '[data-role="extract-summary"]');
  if (summary) {
    if (!st.bytes) {
      summary.textContent = "Chưa có PDF nào được chọn.";
    } else if (mode === "text") {
      summary.textContent = `${st.numPages} trang · trích xuất văn bản thành .${
        valOf("#extract-format") === "md" ? "md" : "txt"
      }.`;
    } else {
      summary.textContent = `${st.numPages} trang · trích ảnh gốc nhúng sẵn và đóng gói .zip.`;
    }
  }
  const generateLabel = scope("extract", '[data-role="extract-action-label"]');
  if (generateLabel) generateLabel.textContent = mode === "text" ? "Tải văn bản" : "Tải ảnh (.zip)";
  ctx.refreshGenerateButtons();
}

async function handleExtractFile(file) {
  if (!file) return;
  ctx.clearError("extract");
  ctx.clearError("extract-load");
  const message = pdfValidationMessage(file);
  if (message) {
    showLoadError("extract", message);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("extract", "File đã chọn không đúng định dạng PDF.");
    return;
  }
  const st = extra.extract;
  const token = st.token + 1;
  st.token = token;
  ctx.clearResult("extract");
  ctx.hideProgress("extract");
  disposeExtractPdf();
  resetExtractControls();
  setLoadingView("extract", `Đang đọc “${file.name}”…`);
  ctx.refreshGenerateButtons();
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    const handle = await core.loadPdfDocument(bytes);
    if (token !== st.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw userError("PDF không có trang nào.");
    }
    st.file = file;
    st.bytes = bytes;
    st.handle = handle;
    st.numPages = handle.doc.numPages;
    st.text = "";
    const nameInput = $("#extract-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "trich-xuat");
    setDocBar("extract", file, st.numPages);
    setWorkspaceView("extract");
    updateExtractUi();
    ctx.refreshGenerateButtons();
  } catch (error) {
    if (token !== st.token) return;
    disposeExtractPdf();
    restoreDropzoneView("extract");
    const friendly = core.toFriendlyError(error).message;
    showLoadError("extract", friendly);
    updateExtractUi();
    ctx.refreshGenerateButtons();
  }
}

function disposeExtractPdf() {
  const st = extra.extract;
  const handle = st.handle;
  st.handle = null;
  st.file = null;
  st.bytes = null;
  st.numPages = 0;
  st.text = "";
  if (handle) core.destroyPdfDocument(handle);
}

function resetExtractControls() {
  const textMode = document.querySelector('input[name="extract-mode"][value="text"]');
  if (textMode) textMode.checked = true;
  const setValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value;
  };
  setValue("#extract-format", "txt");
  setValue("#extract-name", "tai-lieu-trich-xuat");
  const pageBreak = $("#extract-page-break");
  if (pageBreak) pageBreak.checked = true;
  const output = $("#extract-output");
  if (output) output.textContent = "";
  const hint = scope("extract", '[data-role="extract-output-hint"]');
  if (hint) hint.hidden = true;
}

function contentItemsToText(items) {
  const lines = [];
  let current = null;
  items.forEach((item) => {
    const str = item && typeof item.str === "string" ? item.str : "";
    const transform = item && Array.isArray(item.transform) ? item.transform : null;
    const y = transform ? transform[5] : null;
    const x = transform ? transform[4] : 0;
    if (!current || (y !== null && current.y !== null && Math.abs(current.y - y) > 2.2)) {
      current = { y, parts: [] };
      lines.push(current);
    }
    if (str.trim()) current.parts.push({ x, str });
    if (item && item.hasEOL) current = null;
  });
  return lines
    .map((line) =>
      line.parts
        .sort((a, b) => a.x - b.x)
        .map((part) => part.str)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
    )
    .join("\n")
    .trim();
}

async function extractPdfText(handle, { pageBreak }, { onProgress, signal } = {}) {
  const doc = handle.doc;
  const numPages = doc.numPages;
  const chunks = [];
  for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
    checkAbort(signal);
    report(onProgress, 4 + (pageNumber / numPages) * 88, `Đang đọc văn bản trang ${pageNumber}/${numPages}…`);
    let page;
    try {
      page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = contentItemsToText(content.items);
      chunks.push(pageBreak ? `=== Trang ${pageNumber} ===\n${text}` : text);
    } catch (error) {
      chunks.push(pageBreak ? `=== Trang ${pageNumber} ===\n(không đọc được văn bản trang này)` : "");
    } finally {
      if (page) {
        try {
          page.cleanup();
        } catch (error) {
          // Ignore page cleanup errors.
        }
      }
    }
    if (pageNumber % 6 === 0) await yieldToMain();
  }
  return chunks.join(pageBreak ? "\n\n" : "\n\n");
}

function resolvePdfObject(page, id) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value || null);
    };
    try {
      // page.objs.get trả về null khi ảnh chưa giải mã xong; phải chờ callback
      // của pdf.js thay vì kết thúc ngay (nếu không sẽ luôn bỏ qua ảnh).
      const direct = page.objs.get(id, (value) => finish(value));
      if (direct) finish(direct);
    } catch (error) {
      finish(null);
    }
    window.setTimeout(() => finish(null), 5000);
  });
}

function pdfImageToCanvas(image) {
  const width = Math.round(image.width || 0);
  const height = Math.round(image.height || 0);
  if (!width || !height) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const c = canvas.getContext("2d");
  if (!c) return null;

  if (image.bitmap) {
    try {
      c.drawImage(image.bitmap, 0, 0, width, height);
      return canvas;
    } catch (error) {
      freeCanvas(canvas);
      return null;
    }
  }

  const raw = image.data;
  if (!raw || !raw.length) {
    freeCanvas(canvas);
    return null;
  }
  const pixels = width * height;
  const imageData = c.createImageData(width, height);
  const out = imageData.data;
  const kind = image.kind;
  if (kind === IMAGE_KIND.RGB_24BPP) {
    for (let i = 0, p = 0; i < pixels; i += 1, p += 3) {
      out[i * 4] = raw[p];
      out[i * 4 + 1] = raw[p + 1];
      out[i * 4 + 2] = raw[p + 2];
      out[i * 4 + 3] = 255;
    }
  } else if (kind === IMAGE_KIND.GRAYSCALE_1BPP) {
    const rowBytes = (width + 7) >> 3;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const byte = raw[y * rowBytes + (x >> 3)] || 0;
        const bit = (byte >> (7 - (x & 7))) & 1;
        const value = bit ? 255 : 0;
        const i = (y * width + x) * 4;
        out[i] = value;
        out[i + 1] = value;
        out[i + 2] = value;
        out[i + 3] = 255;
      }
    }
  } else if (kind === IMAGE_KIND.RGBA_32BPP || raw.length >= pixels * 4) {
    out.set(raw.subarray(0, pixels * 4));
  } else {
    freeCanvas(canvas);
    return null;
  }
  c.putImageData(imageData, 0, 0);
  return canvas;
}

async function extractPdfImages(handle, baseName, { onProgress, signal } = {}) {
  const JSZip = getJSZip();
  const OPS = pdfjsLib.OPS || {};
  const doc = handle.doc;
  const numPages = doc.numPages;
  const zip = new JSZip();
  let exported = 0;
  let skipped = 0;
  let imageIndex = 0;

  for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
    checkAbort(signal);
    report(onProgress, 4 + (pageNumber / numPages) * 80, `Đang quét ảnh trang ${pageNumber}/${numPages}…`);
    let page;
    try {
      page = await doc.getPage(pageNumber);
      const opList = await page.getOperatorList();
      const fns = opList.fnArray;
      const args = opList.argsArray;
      for (let index = 0; index < fns.length; index += 1) {
        checkAbort(signal);
        const fn = fns[index];
        let image = null;
        try {
          if (fn === OPS.paintInlineImageXObject) {
            image = args[index] && args[index][0];
          } else if (fn === OPS.paintImageXObject || fn === OPS.paintJpegXObject || fn === OPS.paintImageXObjectRepeat) {
            const objId = args[index] && args[index][0];
            if (objId && page.objs) image = await resolvePdfObject(page, objId);
          } else {
            continue;
          }
          if (!image) {
            continue;
          }
          const canvas = pdfImageToCanvas(image);
          if (!canvas) {
            skipped += 1;
            continue;
          }
          const blob = await canvasToBlob(canvas, "image/png");
          freeCanvas(canvas);
          imageIndex += 1;
          zip.file(`${baseName}-anh-${String(imageIndex).padStart(3, "0")}.png`, blob);
          exported += 1;
        } catch (error) {
          skipped += 1;
        }
      }
    } catch (error) {
      skipped += 1;
    } finally {
      if (page) {
        try {
          page.cleanup();
        } catch (error) {
          // Ignore page cleanup errors.
        }
      }
    }
    if (pageNumber % 4 === 0) await yieldToMain();
  }

  if (!exported) {
    throw userError("Không tìm thấy ảnh nhúng sẵn có thể trích xuất trong PDF này.");
  }
  checkAbort(signal);
  report(onProgress, 88, "Đang đóng gói ZIP…");
  const blob = await zip.generateAsync(
    { type: "blob", mimeType: "application/zip", compression: "STORE" },
    (metadata) => {
      if (metadata && typeof metadata.percent === "number") {
        report(onProgress, 88 + Math.min(100, metadata.percent) * 0.1, "Đang đóng gói ZIP…");
      }
    }
  );
  report(onProgress, 100, "Hoàn tất");
  return { blob, exported, skipped };
}

async function previewExtractText() {
  if (!ctx.ensureIdle()) return;
  const st = extra.extract;
  if (!st.handle) {
    ctx.showToast("Hãy chọn một file PDF để trích xuất văn bản.", "info");
    return;
  }
  const output = $("#extract-output");
  const hint = scope("extract", '[data-role="extract-output-hint"]');
  const controller = new AbortController();
  if (output) output.textContent = "Đang trích xuất văn bản…";
  if (hint) hint.hidden = true;
  try {
    const text = await extractPdfText(st.handle, { pageBreak: checked("#extract-page-break") }, {
      onProgress: (update) => {
        if (output) output.textContent = update.label || "Đang trích xuất…";
      },
      signal: controller.signal,
    });
    st.text = text;
    if (output) output.textContent = text || "(PDF này không có văn bản hoặc là ảnh quét.)";
    if (hint) hint.hidden = false;
  } catch (error) {
    if (output) output.textContent = "";
    ctx.showToast(core.toFriendlyError(error).message, "error");
  }
}

async function generateExtract() {
  if (!ctx.ensureIdle()) return;
  const st = extra.extract;
  if (!st.bytes) {
    ctx.showToast("Hãy chọn một file PDF để trích xuất.", "info");
    return;
  }
  const mode = getRadio("extract-mode") || "text";
  const nameInput = $("#extract-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-trich-xuat");
  nameInput.value = base;
  ctx.clearError("extract");

  if (mode === "text") {
    const format = valOf("#extract-format") === "md" ? "md" : "txt";
    const pageBreak = checked("#extract-page-break");
    await ctx.runJob("extract", async ({ signal, onProgress }) => {
      const text = await extractPdfText(st.handle, { pageBreak }, { signal, onProgress });
      if (!text.trim()) throw userError("PDF này không có văn bản để trích xuất (có thể là ảnh quét).");
      const body = format === "md" ? `${text}\n` : text;
      const blob = new Blob([body], { type: "text/plain;charset=utf-8" });
      return {
        blob,
        filename: `${base}.${format}`,
        meta: `${st.numPages} trang${pageBreak ? " · phân cách theo trang" : ""} · ${ctx.formatBytes(blob.size)}`,
        toast: "Đã trích xuất văn bản!",
      };
    });
    return;
  }

  await ctx.runJob("extract", async ({ signal, onProgress }) => {
    const output = await extractPdfImages(st.handle, base, { signal, onProgress });
    return {
      blob: output.blob,
      filename: `${base}-anh.zip`,
      meta: `${output.exported} ảnh xuất được${
        output.skipped ? ` · bỏ qua ${output.skipped} ảnh không hỗ trợ` : ""
      } · ${ctx.formatBytes(output.blob.size)}`,
      toast: "Đã trích xuất ảnh gốc và đóng gói ZIP!",
    };
  });
}

function initExtract() {
  const input = $("#extract-input");
  ctx.bindDropzone("extract", input, (files) => handleExtractFile(files[0]));
  const replace = scope("extract", '[data-action="extract-replace"]');
  if (replace) {
    replace.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }
  const settings = $("#extract-settings");
  if (settings) {
    const onChange = () => updateExtractUi();
    settings.addEventListener("input", onChange);
    settings.addEventListener("change", onChange);
  }
  const preview = scope("extract", '[data-action="extract-preview"]');
  if (preview) preview.addEventListener("click", previewExtractText);
  const generateButton = scope("extract", '[data-action="generate"][data-tool="extract"]');
  if (generateButton) generateButton.addEventListener("click", generateExtract);

  resetExtractControls();
  updateExtractUi();
}

/* ============================== 5. COMPARE ============================== */

function updateCompareUi() {
  const cmp = extra.compare;
  setText('#panel-compare [data-role="compare-a-name"]', cmp.fileA ? cmp.fileA.name : "Chưa chọn file");
  setText('#panel-compare [data-role="compare-b-name"]', cmp.fileB ? cmp.fileB.name : "Chưa chọn file");
  const stage = $("#compare-stage");
  const overlay = scope("compare", '[data-role="compare-overlay-pane"]');
  const side = scope("compare", '[data-role="compare-side-pane"]');
  if (side) side.hidden = cmp.mode !== "side";
  if (overlay) overlay.hidden = cmp.mode !== "overlay";
  if (stage) stage.classList.toggle("is-overlay", cmp.mode === "overlay");
  const hasBoth = Boolean(cmp.handleA && cmp.handleB);
  const mismatch = hasBoth && cmp.totalA !== cmp.totalB;
  const summary = scope("compare", '[data-role="compare-summary"]');
  if (summary) {
    if (!cmp.handleA || !cmp.handleB) {
      summary.textContent = "Chọn đủ PDF A và PDF B để bắt đầu so sánh.";
    } else if (mismatch) {
      summary.textContent = `Lệch tổng số trang: A có ${cmp.totalA} trang, B có ${cmp.totalB} trang (đang so sánh ${cmp.maxPages} trang).`;
    } else {
      summary.textContent = `Cả hai file đều ${cmp.totalA} trang · đang xem trang ${cmp.page}/${cmp.maxPages}.`;
    }
  }
  setText('#panel-compare [data-role="compare-page-label"]', `Trang ${cmp.page} / ${Math.max(1, cmp.maxPages)}`);
  const zoomValue = scope("compare", '[data-role="compare-zoom-value"]');
  if (zoomValue) zoomValue.textContent = `${Math.round(cmp.zoom * 100)}%`;
  const prev = scope("compare", '[data-action="compare-prev"]');
  const next = scope("compare", '[data-action="compare-next"]');
  if (prev) prev.disabled = cmp.page <= 1;
  if (next) next.disabled = cmp.page >= cmp.maxPages;
}

function disposeCompare() {
  const cmp = extra.compare;
  cmp.seq += 1;
  const handleA = cmp.handleA;
  const handleB = cmp.handleB;
  cmp.handleA = null;
  cmp.handleB = null;
  if (handleA) core.destroyPdfDocument(handleA);
  if (handleB) core.destroyPdfDocument(handleB);
}

async function handleCompareFile(slot, file) {
  if (!file || !ctx.ensureIdle()) return;
  const cmp = extra.compare;
  const message = pdfValidationMessage(file);
  if (message) {
    ctx.showToast(message, "error");
    return;
  }
  if (!(await passesPdfHeader(file))) {
    ctx.showToast("File đã chọn không đúng định dạng PDF.", "error");
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const handle = await core.loadPdfDocument(bytes);
    const total = handle.doc.numPages;
    if (!total) {
      await core.destroyPdfDocument(handle);
      throw userError("PDF không có trang nào.");
    }
    if (slot === "a") {
      if (cmp.handleA) await core.destroyPdfDocument(cmp.handleA);
      cmp.fileA = file;
      cmp.bytesA = bytes;
      cmp.handleA = handle;
      cmp.totalA = total;
    } else {
      if (cmp.handleB) await core.destroyPdfDocument(cmp.handleB);
      cmp.fileB = file;
      cmp.bytesB = bytes;
      cmp.handleB = handle;
      cmp.totalB = total;
    }
    cmp.page = 1;
    cmp.maxPages = Math.max(cmp.totalA || 0, cmp.totalB || 0);
    updateCompareUi();
    await renderCompare();
  } catch (error) {
    ctx.showToast(core.toFriendlyError(error).message, "error");
  }
}

async function renderCompare() {
  const cmp = extra.compare;
  if (!cmp.handleA && !cmp.handleB) return;
  const seq = cmp.seq + 1;
  cmp.seq = seq;
  const pageNumber = clamp(cmp.page, 1, Math.max(1, cmp.maxPages));
  const maxWidth = Math.round(COMPARE_WIDTH * cmp.zoom);
  const maxHeight = Math.round(COMPARE_WIDTH * 1.4 * cmp.zoom);

  const stages = {};
  const canvasA = $("#compare-canvas-a");
  const canvasB = $("#compare-canvas-b");
  const canvasOverlay = $("#compare-canvas-overlay");

  try {
    if (cmp.mode === "side") {
      if (cmp.handleB && canvasB && pageNumber <= cmp.totalB) {
        stages.b = await core.renderPdfPageToCanvas(cmp.handleB.doc, pageNumber, { maxWidth, maxHeight, scaleCap: 2 });
      }
      if (cmp.handleA && canvasA && pageNumber <= cmp.totalA) {
        stages.a = await core.renderPdfPageToCanvas(cmp.handleA.doc, pageNumber, { maxWidth, maxHeight, scaleCap: 2 });
      }
    } else {
      if (cmp.handleA && pageNumber <= cmp.totalA) {
        stages.a = await core.renderPdfPageToCanvas(cmp.handleA.doc, pageNumber, { maxWidth, maxHeight, scaleCap: 2 });
      }
      if (cmp.handleB && pageNumber <= cmp.totalB) {
        stages.b = await core.renderPdfPageToCanvas(cmp.handleB.doc, pageNumber, { maxWidth, maxHeight, scaleCap: 2 });
      }
    }
  } catch (error) {
    if (seq === cmp.seq) ctx.showToast(core.toFriendlyError(error).message, "error");
  }
  if (seq !== cmp.seq) {
    Object.values(stages).forEach((canvas) => freeCanvas(canvas));
    return;
  }

  if (cmp.mode === "side") {
    const targets = [
      [canvasA, stages.a, "A (xanh)"],
      [canvasB, stages.b, "B (cam)"],
    ];
    targets.forEach(([target, source, label]) => {
      if (!target) return;
      const old = target.getContext("2d");
      if (old) old.clearRect(0, 0, target.width, target.height);
      if (source) {
        target.width = source.width;
        target.height = source.height;
        const c = target.getContext("2d");
        if (c) c.drawImage(source, 0, 0);
        target.hidden = false;
      } else {
        target.width = 0;
        target.height = 0;
        target.hidden = true;
      }
      freeCanvas(source);
    });
    void targets.length;
  } else if (canvasOverlay) {
    const width = Math.max(stages.a ? stages.a.width : 0, stages.b ? stages.b.width : 0, 1);
    const height = Math.max(stages.a ? stages.a.height : 0, stages.b ? stages.b.height : 0, 1);
    canvasOverlay.width = width;
    canvasOverlay.height = height;
    const c = canvasOverlay.getContext("2d");
    if (c) {
      overlayTinted(c, stages.a, stages.b, width, height);
    }
    freeCanvas(stages.a);
    freeCanvas(stages.b);
  }
}

function overlayTinted(c, canvasA, canvasB, width, height) {
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = "#ffffff";
  c.fillRect(0, 0, width, height);
  const getData = (canvas) => {
    if (!canvas) return null;
    const tmp = document.createElement("canvas");
    tmp.width = width;
    tmp.height = height;
    const tc = tmp.getContext("2d");
    if (!tc) return null;
    tc.fillStyle = "#ffffff";
    tc.fillRect(0, 0, width, height);
    const scale = Math.min(width / canvas.width, height / canvas.height);
    const w = canvas.width * scale;
    const h = canvas.height * scale;
    tc.drawImage(canvas, (width - w) / 2, (height - h) / 2, w, h);
    return tc.getImageData(0, 0, width, height).data;
  };
  const dataA = getData(canvasA);
  const dataB = getData(canvasB);
  if (!dataA && !dataB) return;
  const imageData = c.createImageData(width, height);
  const out = imageData.data;
  for (let i = 0; i < out.length; i += 4) {
    const a = dataA ? (255 - (dataA[i] * 0.299 + dataA[i + 1] * 0.587 + dataA[i + 2] * 0.114)) / 255 : 0;
    const b = dataB ? (255 - (dataB[i] * 0.299 + dataB[i + 1] * 0.587 + dataB[i + 2] * 0.114)) / 255 : 0;
    const oneA = 1 - a;
    const oneB = 1 - b;
    const white = 255 * oneA * oneB;
    out[i] = Math.round(white + 40 * a * oneB + 255 * oneA * b);
    out[i + 1] = Math.round(white + 120 * a * oneB + 120 * oneA * b);
    out[i + 2] = Math.round(white + 255 * a * oneB + 0 * oneA * b);
    out[i + 3] = 255;
  }
  c.putImageData(imageData, 0, 0);
}

async function changeComparePage(delta) {
  if (!ctx.ensureIdle()) return;
  const cmp = extra.compare;
  if (!cmp.maxPages) return;
  const next = clamp(cmp.page + delta, 1, cmp.maxPages);
  if (next === cmp.page) return;
  cmp.page = next;
  updateCompareUi();
  await renderCompare();
}

function initCompare() {
  const aInput = $("#compare-a-input");
  const bInput = $("#compare-b-input");
  const pickA = scope("compare", '[data-action="compare-pick-a"]');
  const pickB = scope("compare", '[data-action="compare-pick-b"]');
  if (pickA && aInput) {
    pickA.addEventListener("click", () => {
      if (ctx.ensureIdle()) aInput.click();
    });
    aInput.addEventListener("change", () => {
      const files = Array.from(aInput.files || []);
      aInput.value = "";
      if (files.length) handleCompareFile("a", files[0]);
    });
  }
  if (pickB && bInput) {
    pickB.addEventListener("click", () => {
      if (ctx.ensureIdle()) bInput.click();
    });
    bInput.addEventListener("change", () => {
      const files = Array.from(bInput.files || []);
      bInput.value = "";
      if (files.length) handleCompareFile("b", files[0]);
    });
  }
  const settings = $("#compare-settings");
  if (settings) {
    const onMode = () => {
      extra.compare.mode = getRadio("compare-mode") || "side";
      updateCompareUi();
      renderCompare();
    };
    settings.addEventListener("change", (event) => {
      if (event.target && event.target.name === "compare-mode") onMode();
    });
    settings.addEventListener("input", (event) => {
      if (event.target && event.target.id === "compare-zoom") {
        extra.compare.zoom = clamp(numOf("#compare-zoom", 1), 0.5, 2);
        updateCompareUi();
        renderCompare();
      }
    });
  }
  const prev = scope("compare", '[data-action="compare-prev"]');
  const next = scope("compare", '[data-action="compare-next"]');
  if (prev) prev.addEventListener("click", () => changeComparePage(-1));
  if (next) next.addEventListener("click", () => changeComparePage(1));

  updateCompareUi();
}

/* ============================ 6. BLANK PAGE FILTER ============================ */

const BLANK_SCAN_MAX_WIDTH = 200;
const BLANK_SCAN_MAX_HEIGHT = 260;
const BLANK_EDGE_SKIP = 0.02;
const BLANK_DEFAULT_THRESHOLD = 0.3;

function blankThreshold() {
  const value = numOf("#blank-threshold", BLANK_DEFAULT_THRESHOLD);
  return clamp(value, 0.1, 2) / 100;
}

function blankSuspects() {
  const st = extra.blank;
  return st.suspects.filter((item) => item && item.page >= 1 && item.page <= st.numPages);
}

function blankRemoveSet() {
  const st = extra.blank;
  const set = new Set();
  st.removePages.forEach((page) => {
    if (page >= 1 && page <= st.numPages) set.add(page);
  });
  return set;
}

function updateBlankUi() {
  const st = extra.blank;
  const threshold = scope("blank", '[data-role="blank-threshold-value"]');
  if (threshold) {
    setText(threshold, `${(blankThreshold() * 100).toFixed(1).replace(/\.?0+$/, "")}%`);
  }
  const wrap = scope("blank", '[data-role="blank-results"]');
  const summary = scope("blank", '[data-role="blank-summary"]');
  const list = scope("blank", '[data-role="blank-list"]');
  const generateButton = scope("blank", '[data-action="generate"][data-tool="blank"]');
  const hasDoc = Boolean(st.bytes);
  const ready = hasDoc && st.scanned && !st.scanning;
  if (generateButton) generateButton.disabled = !ready;
  if (wrap) wrap.hidden = !(hasDoc && st.scanned);
  if (!hasDoc || !st.scanned) return;

  const removeCount = blankRemoveSet().size;
  const total = st.numPages;
  if (summary) {
    const suspects = blankSuspects();
    summary.textContent = suspects.length
      ? `${suspects.length}/${total} trang nghi trắng (mực ≤ ${(
          blankThreshold() * 100
        ).toFixed(1)}%). Đang chọn bỏ ${removeCount} trang — hãy kiểm tra thumbnail trước khi xuất.`
      : `Không phát hiện trang trắng nào trong ${total} trang (ngưỡng mực ≤ ${(
          blankThreshold() * 100
        ).toFixed(1)}%).`;
  }
  if (!list) return;
  list.replaceChildren();
  blankSuspects().forEach((item) => {
    const row = ctx.createEl("label", "blank-item");
    const thumb = document.createElement("img");
    thumb.className = "blank-thumb";
    thumb.alt = `Trang ${item.page}`;
    thumb.src = item.thumb || "";
    const info = ctx.createEl("span", "blank-item-info");
    info.append(
      ctx.createEl("strong", "blank-item-page", `Trang ${item.page}`),
      ctx.createEl("span", "blank-item-meta", `mực ${(item.ratio * 100).toFixed(2)}%`)
    );
    const box = document.createElement("input");
    box.type = "checkbox";
    box.dataset.blankPage = String(item.page);
    box.checked = st.removePages.has(item.page);
    box.setAttribute("aria-label", `Bỏ trang ${item.page}`);
    const chip = ctx.createEl("span", "blank-item-action", "Bỏ trang này");
    row.append(thumb, info, box, chip);
    list.appendChild(row);
  });
}

async function scanBlankDocument(st, { onProgress, signal } = {}) {
  const doc = st.handle && st.handle.doc;
  if (!doc) throw userError("Chưa có tài liệu PDF để quét.");
  const threshold = blankThreshold();
  const suspects = [];
  const total = st.numPages;
  for (let page = 1; page <= total; page += 1) {
    checkAbort(signal);
    report(onProgress, 4 + (page / total) * 90, `Đang quét trang ${page}/${total}…`);
    const canvas = await core.renderPdfPageToCanvas(doc, page, {
      maxWidth: BLANK_SCAN_MAX_WIDTH,
      maxHeight: BLANK_SCAN_MAX_HEIGHT,
    });
    let thumb = "";
    let ratio = 0;
    try {
      ratio = core.computeCanvasInkRatio(canvas, {
        edgeSkip: BLANK_EDGE_SKIP,
        darkness: 245,
      }).ratio;
      if (ratio <= threshold) {
        try {
          thumb = canvas.toDataURL("image/png");
        } catch (error) {
          thumb = "";
        }
      }
    } finally {
      freeCanvas(canvas);
    }
    if (ratio <= threshold) suspects.push({ page, ratio, thumb });
    await yieldToMain();
  }
  return suspects;
}

async function runBlankScan() {
  const st = extra.blank;
  if (!st.bytes || st.scanning) return;
  const token = st.token;
  st.scanning = true;
  st.scanController = new AbortController();
  st.scanned = false;
  st.suspects = [];
  updateBlankUi();
  ctx.clearError("blank");
  ctx.hideProgress("blank");
  ctx.showProgress("blank", { percent: 0, label: "Đang chuẩn bị quét trang trắng…" });
  try {
    const suspects = await scanBlankDocument(st, {
      signal: st.scanController.signal,
      onProgress: (update) => ctx.showProgress("blank", update || {}),
    });
    if (token !== st.token) return;
    st.suspects = suspects;
    st.removePages = new Set(suspects.map((item) => item.page));
    st.scanned = true;
    ctx.showProgress("blank", { percent: 100, label: "Quét xong." });
    window.setTimeout(() => ctx.hideProgress("blank"), 600);
  } catch (error) {
    if (token !== st.token) return;
    if (!(error && error.name === "AbortError")) {
      const friendly = core.toFriendlyError(error).message;
      ctx.setError("blank", friendly);
      ctx.showToast(friendly, "error");
    }
    ctx.hideProgress("blank");
  } finally {
    if (token === st.token) {
      st.scanning = false;
      st.scanController = null;
      updateBlankUi();
    }
  }
}

async function handleBlankFile(file) {
  if (!file) return;
  ctx.clearError("blank");
  ctx.clearError("blank-load");
  const message = pdfValidationMessage(file);
  if (message) {
    showLoadError("blank", message);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("blank", "File đã chọn không đúng định dạng PDF.");
    return;
  }
  const st = extra.blank;
  const token = st.token + 1;
  st.token = token;
  if (st.scanController) {
    try {
      st.scanController.abort();
    } catch (error) {
      // Ignore abort races.
    }
  }
  st.scanning = false;
  st.scanController = null;
  st.scanned = false;
  st.suspects = [];
  st.removePages = new Set();
  ctx.clearResult("blank");
  ctx.hideProgress("blank");
  disposeBlankPdf();
  setLoadingView("blank", `Đang đọc “${file.name}”…`);
  updateBlankUi();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    const handle = await core.loadPdfDocument(bytes);
    if (token !== st.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw userError("PDF không có trang nào.");
    }
    st.file = file;
    st.bytes = bytes;
    st.handle = handle;
    st.numPages = handle.doc.numPages;
    const nameInput = $("#blank-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "loc-trang-trang");
    setDocBar("blank", file, st.numPages);
    setWorkspaceView("blank");
    updateBlankUi();
    ctx.refreshGenerateButtons();
    await runBlankScan();
  } catch (error) {
    if (token !== st.token) return;
    disposeBlankPdf();
    restoreDropzoneView("blank");
    const friendly = core.toFriendlyError(error).message;
    showLoadError("blank", friendly);
    updateBlankUi();
    ctx.refreshGenerateButtons();
  }
}

function disposeBlankPdf() {
  const st = extra.blank;
  const handle = st.handle;
  st.handle = null;
  st.file = null;
  st.bytes = null;
  st.numPages = 0;
  st.scanned = false;
  st.scanning = false;
  st.scanController = null;
  st.suspects = [];
  st.removePages = new Set();
  if (handle) {
    core.destroyPdfDocument(handle).catch(() => {});
  }
}

function resetBlankControls() {
  const threshold = $("#blank-threshold");
  if (threshold) threshold.value = String(BLANK_DEFAULT_THRESHOLD);
}

async function buildFilteredPdf(sourceBytes, removePages, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 5, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");
  const keep = [];
  for (let index = 0; index < numPages; index += 1) {
    if (!removePages.has(index + 1)) keep.push(index);
  }
  if (!keep.length) throw userError("Không thể xuất file vì toàn bộ trang đều bị chọn bỏ.");
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);
  report(onProgress, 10, `Đang giữ ${keep.length}/${numPages} trang…`);
  const copied = await out.copyPages(doc, keep);
  copied.forEach((page) => out.addPage(page));
  checkAbort(signal);
  report(onProgress, 94, "Đang tạo file PDF…");
  const bytes = await out.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: keep.length, removed: numPages - keep.length };
}

async function generateBlank() {
  if (!ctx.ensureIdle()) return;
  const st = extra.blank;
  if (!st.bytes) {
    ctx.showToast("Hãy chọn một file PDF để quét trang trắng.", "info");
    return;
  }
  if (st.scanning) {
    ctx.showToast("Đang quét trang, vui lòng đợi.", "info");
    return;
  }
  if (!st.scanned) {
    ctx.showToast("Hãy quét trang trắng trước khi xuất.", "info");
    return;
  }
  const removePages = blankRemoveSet();
  if (!removePages.size) {
    ctx.setError("blank", "Hãy đánh dấu ít nhất một trang nghi trắng để bỏ, hoặc tải file gốc nếu không cần lọc.");
    ctx.showToast("Chưa chọn trang nào để bỏ.", "error");
    return;
  }
  if (removePages.size >= st.numPages) {
    ctx.setError("blank", "Không thể bỏ toàn bộ trang — PDF phải còn ít nhất 1 trang.");
    ctx.showToast("Không thể xuất file rỗng (0 trang).", "error");
    return;
  }
  ctx.clearError("blank");
  const nameInput = $("#blank-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-loc-trang");
  nameInput.value = base;
  const bytes = st.bytes;
  const pages = new Set(removePages);

  await ctx.runJob("blank", async ({ signal, onProgress }) => {
    const output = await buildFilteredPdf(bytes, pages, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang (bỏ ${output.removed} trang nghi trắng) · ${ctx.formatBytes(blob.size)}${security.signatureSuffix(bytes)}`,
      toast: `Đã lọc ${output.removed} trang nghi trắng! File còn ${output.pageCount} trang.`,
    };
  });
}

function initBlank() {
  const input = $("#blank-input");
  ctx.bindDropzone("blank", input, (files) => handleBlankFile(files[0]));
  const replace = scope("blank", '[data-action="blank-replace"]');
  if (replace) {
    replace.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }
  const scanButton = scope("blank", '[data-action="blank-scan"]');
  if (scanButton) scanButton.addEventListener("click", runBlankScan);
  const threshold = $("#blank-threshold");
  if (threshold) {
    threshold.addEventListener("input", () => {
      updateBlankUi();
      const st = extra.blank;
      if (st.scanned && !st.scanning) {
        // Ngưỡng đổi -> quét lại nhẹ nhàng khi người dùng thả tay.
        window.clearTimeout(st._thresholdTimer);
        st._thresholdTimer = window.setTimeout(() => runBlankScan(), 400);
      }
    });
  }
  const results = scope("blank", '[data-role="blank-results"]');
  if (results) {
    results.addEventListener("change", (event) => {
      const target = event.target;
      if (target && target.dataset && target.dataset.blankPage !== undefined) {
        const page = Number(target.dataset.blankPage);
        if (target.checked) extra.blank.removePages.add(page);
        else extra.blank.removePages.delete(page);
        updateBlankUi();
      }
    });
  }
  const generateButton = scope("blank", '[data-action="generate"][data-tool="blank"]');
  if (generateButton) generateButton.addEventListener("click", generateBlank);
  resetBlankControls();
  updateBlankUi();
}

/* ========================= 7. PAGE SIZE NORMALIZER ========================= */

const RESIZE_PRESETS = {
  a4: [595.28, 841.89],
  a3: [841.89, 1190.55],
  letter: [612, 792],
};
const RESIZE_MARGIN_OPTIONS = [0, 12, 24];

function pdfNumberValue(object) {
  try {
    if (!object) return NaN;
    if (typeof object.asNumber === "function") return object.asNumber();
    if (typeof object.numberValue === "number") return object.numberValue;
    return Number(object.toString());
  } catch (error) {
    return NaN;
  }
}

function pdfBoxEntry(page, doc, lib, name) {
  try {
    const node = page.node;
    if (!node || typeof node.get !== "function") return null;
    const raw = node.get(lib.PDFName.of(name));
    const arr = raw ? doc.context.lookup(raw) : null;
    if (!(arr instanceof lib.PDFArray) || arr.size() < 4) return null;
    const nums = [0, 1, 2, 3].map((i) => pdfNumberValue(arr.get(i)));
    return nums.every((n) => Number.isFinite(n)) ? nums : null;
  } catch (error) {
    return null;
  }
}

function pdfPageRotation(page, doc, lib) {
  try {
    const raw = page.node.get(lib.PDFName.of("Rotate"));
    const value = raw ? doc.context.lookup(raw) : null;
    const deg = Math.round(pdfNumberValue(value)) || 0;
    return ((deg % 360) + 360) % 360;
  } catch (error) {
    return 0;
  }
}

// Hộp hiển thị của trang: CropBox (fallback MediaBox) + /Rotate, trả về
// kích thước hiệu dụng và hình chữ nhật CropBox trong hệ tọa độ MediaBox.
function effectivePageBox(page, doc, lib) {
  const media = pdfBoxEntry(page, doc, lib, "MediaBox") || [0, 0, 612, 792];
  const crop = pdfBoxEntry(page, doc, lib, "CropBox") || media;
  const rot = pdfPageRotation(page, doc, lib);
  const mbW = Math.abs(media[2] - media[0]);
  const mbH = Math.abs(media[3] - media[1]);
  const cropW = Math.abs(crop[2] - crop[0]);
  const cropH = Math.abs(crop[3] - crop[1]);
  const swapped = rot === 90 || rot === 270;
  return {
    media,
    crop,
    rot,
    mbW,
    mbH,
    cropW,
    cropH,
    effW: swapped ? cropH : cropW,
    effH: swapped ? cropW : cropH,
  };
}

function resizeTargetSize(sizeKey, orient, effW, effH) {
  const base = RESIZE_PRESETS[sizeKey] || RESIZE_PRESETS.a4;
  const long = Math.max(base[0], base[1]);
  const short = Math.min(base[0], base[1]);
  if (orient === "portrait") return [short, long];
  if (orient === "landscape") return [long, short];
  return effW > effH ? [long, short] : [short, long];
}

// Vẽ trang nguồn (đã embed) vào trang đích sao cho CropBox hiển thị
// (đã tính /Rotate) fit trong khung target trừ lề, giữ nguyên tỉ lệ.
function drawResizedPage(page, embedded, info, target, margin) {
  const lib = getPdfLib();
  const [tW, tH] = target;
  const { effW, effH, rot, media, crop } = info;
  const availW = Math.max(1, tW - margin * 2);
  const availH = Math.max(1, tH - margin * 2);
  const scale = Math.min(availW / Math.max(1, effW), availH / Math.max(1, effH));
  const drawW = effW * scale;
  const drawH = effH * scale;
  const px = margin + (availW - drawW) / 2;
  const py = margin + (availH - drawH) / 2;

  if (!rot) {
    // Không xoay: CropBox (tọa độ MediaBox) đặt đúng vào khung đích,
    // giữ tỉ lệ đồng nhất — MediaBox có thể lệch gốc so với (0,0).
    const x = px - (crop[0] - media[0]) * scale;
    const y = py - (crop[1] - media[1]) * scale;
    page.drawPage(embedded, { x, y, xScale: scale, yScale: scale });
    return;
  }

  // Có /Rotate: xoay ảnh nhúng theo -rot quanh gốc rồi tịnh tiến sao cho
  // bbox của CropBox sau xoay trùng khung đích (px, py, drawW, drawH).
  const theta = lib.degrees(-rot);
  const rad = (-rot * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const mbLeft = media[0];
  const mbBottom = media[1];
  const local = [
    [crop[0] - mbLeft, crop[1] - mbBottom],
    [crop[2] - mbLeft, crop[1] - mbBottom],
    [crop[2] - mbLeft, crop[3] - mbBottom],
    [crop[0] - mbLeft, crop[3] - mbBottom],
  ];
  let minX = Infinity;
  let minY = Infinity;
  local.forEach(([lx, ly]) => {
    const rx = scale * (lx * cos - ly * sin);
    const ry = scale * (lx * sin + ly * cos);
    minX = Math.min(minX, rx);
    minY = Math.min(minY, ry);
  });
  page.drawPage(embedded, {
    x: px - minX,
    y: py - minY,
    xScale: scale,
    yScale: scale,
    rotate: theta,
  });
}

async function normalizePdfPages(sourceBytes, options, { onProgress, signal } = {}) {
  const lib = getPdfLib();
  report(onProgress, 5, "Đang đọc PDF…");
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");
  const out = await lib.PDFDocument.create();
  applyCreatorMetadata(out);
  const margin = RESIZE_MARGIN_OPTIONS.includes(Number(options.margin))
    ? Number(options.margin)
    : 0;

  for (let index = 0; index < numPages; index += 1) {
    checkAbort(signal);
    const pageNumber = index + 1;
    report(onProgress, 6 + (index / numPages) * 86, `Đang chuẩn hóa trang ${pageNumber}/${numPages}…`);
    const srcPage = doc.getPage(index);
    const info = effectivePageBox(srcPage, doc, lib);
    const [tW, tH] = resizeTargetSize(options.size, options.orient, info.effW, info.effH);
    const targetPage = out.addPage([tW, tH]);
    // Trang không có /Contents (trang trắng thuần) không embed được — để trống.
    const hasContents = Boolean(
      srcPage.node && typeof srcPage.node.get === "function" && srcPage.node.get(lib.PDFName.of("Contents"))
    );
    if (hasContents) {
      const embedded = await out.embedPage(srcPage);
      drawResizedPage(targetPage, embedded, info, [tW, tH], margin);
    }
    if (index % 6 === 0) await yieldToMain();
  }

  report(onProgress, 95, "Đang tạo file PDF…");
  const bytes = await out.save();
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: numPages };
}

async function handleResizeFile(file) {
  if (!file) return;
  ctx.clearError("resize");
  ctx.clearError("resize-load");
  const message = pdfValidationMessage(file);
  if (message) {
    showLoadError("resize", message);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("resize", "File đã chọn không đúng định dạng PDF.");
    return;
  }
  const st = extra.resize;
  const token = st.token + 1;
  st.token = token;
  ctx.clearResult("resize");
  ctx.hideProgress("resize");
  setLoadingView("resize", `Đang đọc “${file.name}”…`);
  updateResizeUi();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    st.file = file;
    st.bytes = bytes;
    st.numPages = 0;
    const lib = getPdfLib();
    const doc = await lib.PDFDocument.load(bytes);
    st.numPages = doc.getPageCount();
    const nameInput = $("#resize-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "chuan-kho");
    setDocBar("resize", file, st.numPages);
    setWorkspaceView("resize");
    updateResizeUi();
    ctx.refreshGenerateButtons();
  } catch (error) {
    if (token !== st.token) return;
    st.file = null;
    st.bytes = null;
    st.numPages = 0;
    restoreDropzoneView("resize");
    const friendly = core.toFriendlyError(error).message;
    showLoadError("resize", friendly);
    updateResizeUi();
    ctx.refreshGenerateButtons();
  }
}

function updateResizeUi() {
  const st = extra.resize;
  const generateButton = scope("resize", '[data-action="generate"][data-tool="resize"]');
  if (generateButton) generateButton.disabled = !st.bytes;
  const summary = scope("resize", '[data-role="resize-summary"]');
  if (summary) {
    if (st.bytes) {
      const sizeLabel = { a4: "A4", a3: "A3", letter: "Letter" }[valOf("#resize-size")] || "A4";
      const orientLabel = { keep: "giữ hướng gốc", portrait: "ép dọc", landscape: "ép ngang" }[
        getRadio("resize-orient") || "keep"
      ];
      const margin = numOf("#resize-margin", 0);
      summary.textContent = `${st.numPages} trang · chuẩn hóa về ${sizeLabel} (${orientLabel}), lề ${margin} pt.`;
    } else {
      summary.textContent = "Chưa có PDF nào được chọn.";
    }
  }
}

function resetResizeControls() {
  const size = $("#resize-size");
  if (size) size.value = "a4";
  const keep = document.querySelector('input[name="resize-orient"][value="keep"]');
  if (keep) keep.checked = true;
  const margin = $("#resize-margin");
  if (margin) margin.value = "0";
  const nameInput = $("#resize-name");
  if (nameInput) nameInput.value = "tai-lieu-chuan-kho";
}

async function generateResize() {
  if (!ctx.ensureIdle()) return;
  const st = extra.resize;
  if (!st.bytes) {
    ctx.showToast("Hãy chọn một file PDF để chuẩn hóa khổ.", "info");
    return;
  }
  ctx.clearError("resize");
  const nameInput = $("#resize-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-chuan-kho");
  nameInput.value = base;
  const bytes = st.bytes;
  const options = {
    size: valOf("#resize-size") || "a4",
    orient: getRadio("resize-orient") || "keep",
    margin: numOf("#resize-margin", 0),
  };

  await ctx.runJob("resize", async ({ signal, onProgress }) => {
    const output = await normalizePdfPages(bytes, options, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    const sizeLabel = { a4: "A4", a3: "A3", letter: "Letter" }[options.size] || "A4";
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · khổ ${sizeLabel} · ${ctx.formatBytes(blob.size)}${security.signatureSuffix(bytes)}`,
      toast: `Đã chuẩn hóa ${output.pageCount} trang về khổ ${sizeLabel}!`,
    };
  });
}

function initResize() {
  const input = $("#resize-input");
  ctx.bindDropzone("resize", input, (files) => handleResizeFile(files[0]));
  const replace = scope("resize", '[data-action="resize-replace"]');
  if (replace) {
    replace.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }
  const settings = $("#resize-settings");
  if (settings) {
    const onChange = () => updateResizeUi();
    settings.addEventListener("input", onChange);
    settings.addEventListener("change", onChange);
  }
  const generateButton = scope("resize", '[data-action="generate"][data-tool="resize"]');
  if (generateButton) generateButton.addEventListener("click", generateResize);
  resetResizeControls();
  updateResizeUi();
}

/* ------------------------------- Exports ------------------------------- */

export function canGenerate(tool) {
  switch (tool) {
    case "mix": {
      const mix = extra.mix;
      if (!mix.bytesA) return false;
      if (mix.mode === "reverse") return true;
      return Boolean(mix.bytesB);
    }
    case "crop":
      return Boolean(extra.crop.bytes);
    case "nup":
      return Boolean(extra.nup.bytes);
    case "extract":
      return Boolean(extra.extract.bytes);
    case "blank":
      return Boolean(extra.blank.bytes) && extra.blank.scanned && !extra.blank.scanning;
    case "resize":
      return Boolean(extra.resize.bytes);
    default:
      return false;
  }
}

export function resetAll() {
  const mix = extra.mix;
  mix.token += 1;
  mix.fileA = null;
  mix.bytesA = null;
  mix.numA = 0;
  mix.fileB = null;
  mix.bytesB = null;
  mix.numB = 0;
  resetMixControls();
  updateMixUi();

  const crop = extra.crop;
  crop.token += 1;
  disposeCropPdf();
  resetCropControls();
  restoreDropzoneView("crop");
  ctx.clearError("crop-load");
  updateCropUi();
  updateCropPageNav();

  const nup = extra.nup;
  nup.token += 1;
  nup.file = null;
  nup.bytes = null;
  nup.numPages = 0;
  resetNupControls();
  restoreDropzoneView("nup");
  ctx.clearError("nup-load");
  updateNupUi();

  const extract = extra.extract;
  extract.token += 1;
  disposeExtractPdf();
  resetExtractControls();
  restoreDropzoneView("extract");
  ctx.clearError("extract-load");
  updateExtractUi();

  const cmp = extra.compare;
  cmp.token += 1;
  disposeCompare();
  cmp.fileA = null;
  cmp.bytesA = null;
  cmp.totalA = 0;
  cmp.fileB = null;
  cmp.bytesB = null;
  cmp.totalB = 0;
  cmp.page = 1;
  cmp.maxPages = 0;
  cmp.zoom = 1;
  const zoomInput = $("#compare-zoom");
  if (zoomInput) zoomInput.value = "1";
  const sideMode = document.querySelector('input[name="compare-mode"][value="side"]');
  if (sideMode) sideMode.checked = true;
  const aInput = $("#compare-a-input");
  const bInput = $("#compare-b-input");
  if (aInput) aInput.value = "";
  if (bInput) bInput.value = "";
  ["#compare-canvas-a", "#compare-canvas-b", "#compare-canvas-overlay"].forEach((id) => {
    const canvas = $(id);
    if (canvas) freeCanvas(canvas);
  });
  updateCompareUi();

  const blank = extra.blank;
  blank.token += 1;
  if (blank.scanController) {
    try {
      blank.scanController.abort();
    } catch (error) {
      // Ignore abort races.
    }
  }
  disposeBlankPdf();
  resetBlankControls();
  restoreDropzoneView("blank");
  ctx.clearError("blank-load");
  updateBlankUi();

  const resize = extra.resize;
  resize.token += 1;
  resize.file = null;
  resize.bytes = null;
  resize.numPages = 0;
  resetResizeControls();
  restoreDropzoneView("resize");
  ctx.clearError("resize-load");
  updateResizeUi();
}

export function init(api) {
  ctx = api;
  initMix();
  initCrop();
  initNup();
  initExtract();
  initCompare();
  initBlank();
  initResize();
}

// Nạp một file PDF (tạo từ RAM) vào công cụ đích, dọn state cũ trước khi nạp.
export async function loadResultFile(tool, file) {
  switch (tool) {
    case "mix": {
      const mix = extra.mix;
      mix.token += 1;
      mix.fileA = null;
      mix.bytesA = null;
      mix.numA = 0;
      mix.fileB = null;
      mix.bytesB = null;
      mix.numB = 0;
      resetMixControls();
      updateMixUi();
      await handleMixFile("a", file);
      return true;
    }
    case "crop":
      await handleCropFile(file);
      return true;
    case "nup":
      await handleNupFile(file);
      return true;
    case "extract":
      await handleExtractFile(file);
      return true;
    case "blank":
      await handleBlankFile(file);
      return true;
    case "resize":
      await handleResizeFile(file);
      return true;
    default:
      return false;
  }
}
