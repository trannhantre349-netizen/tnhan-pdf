import * as core from "./pdf-core.js";
import * as security from "./pdf-security.js";

const TEXT_FONT_FAMILY =
  'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const NUMBER_FORMAT_TRANG = "trang";
const NUMBER_FORMAT_PLAIN = "plain";
const NUMBER_FORMAT_ONLY = "only";
const TEXT_PRESETS = {
  "": "Tùy chỉnh",
  BAN_NHAP: "BẢN NHÁP",
  NOI_BO: "NỘI BỘ",
  BAO_MAT: "BẢO MẬT",
  SAO_Y: "SAO Y",
};
const STAMP_MARGIN = 24;
const SIGNATURE_MARGIN = 24;
const NUMBER_MARGIN = 18;
const QUICK_STAMP_MARGIN = 22;
const QUICK_PRESETS = {
  DA_DUYET: "ĐÃ DUYỆT",
  BAN_SAO: "BẢN SAO",
  NOI_BO: "NỘI BỘ",
  DA_THANH_TOAN: "ĐÃ THANH TOÁN",
};
const SIGN_ALPHA_THRESHOLD = 24;
const PDF_MIME = "application/pdf";

let ctx = null;

const adv = {
  compress: {
    file: null,
    bytes: null,
    token: 0,
    numPages: 0,
    info: null,
    fileSize: 0,
  },
  watermark: {
    file: null,
    bytes: null,
    token: 0,
    handle: null,
    numPages: 0,
    currentPage: 1,
    baseCanvas: null,
    pageInfo: null,
    previewSeq: 0,
    paintRaf: 0,
    stamp: null,
    signBounds: null,
    signHasInk: false,
    signDrawing: false,
    signLastPoint: null,
    signStrokeColor: "#102a43",
    quickPos: null,
    quickDrag: false,
    quickCache: null,
  },
  redact: {
    file: null,
    bytes: null,
    token: 0,
    handle: null,
    numPages: 0,
    currentPage: 1,
    regions: new Map(),
    previewSeq: 0,
    drawing: null,
  },
  meta: {
    file: null,
    bytes: null,
    token: 0,
    numPages: 0,
    meta: null,
    fields: [],
    formError: "",
    scan: null,
    sigStruct: null,
    hasXmp: false,
    dates: { created: null, modified: null },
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

function baseFromName(name, suffix) {
  const cleaned = core.sanitizeBaseName(ctx.removeExtension(name || ""), "tai-lieu");
  return `${cleaned}-${suffix}`;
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
          else reject(userError("Không mã hóa được ảnh từ canvas."));
        },
        type,
        quality
      );
    } catch (error) {
      reject(error);
    }
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(userError("Không đọc được ảnh đã chọn."));
    img.src = src;
  });
}

function normalizeDegrees(angle) {
  const value = Number(angle) || 0;
  return ((value % 360) + 360) % 360;
}

function pdfValidationMessage(file) {
  if (!file) return "Hãy chọn một file PDF (.pdf).";
  if (!ctx.isPdfFile(file)) return "Hãy chọn một file PDF (.pdf).";
  if (file.size > ctx.LIMITS.pdfFile) {
    return `“${file.name}” quá lớn (${ctx.formatBytes(file.size)}). Giới hạn hiện tại: ${ctx.formatBytes(ctx.LIMITS.pdfFile)}/file.`;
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
  setText(
    panel.querySelector('[data-role="doc-detail"]'),
    `${numPages} trang · ${ctx.formatBytes(file.size)}`
  );
}

function showLoadError(tool, message) {
  ctx.setError(`${tool}-load`, message);
  ctx.showToast(message, "error");
}

/* ---------------------------- 5. COMPRESS ---------------------------- */

function compressScaleLabel(scale) {
  const numeric = Number(scale);
  if (numeric === 1) return "1x (96 DPI)";
  if (numeric === 2) return "2x (192 DPI)";
  return "1.5x (144 DPI)";
}

function resetCompressControls() {
  const quality = $("#compress-quality");
  const scale15 = document.querySelector('input[name="compress-scale"][value="1.5"]');
  const grayscale = $("#compress-grayscale");
  const nameInput = $("#compress-name");
  if (quality) quality.value = "65";
  if (scale15) scale15.checked = true;
  if (grayscale) grayscale.checked = false;
  if (nameInput) nameInput.value = "tai-lieu-nen";
}

function clearCompressPreview() {
  const box = $("#compress-preview");
  const oldCanvas = box ? box.querySelector("canvas") : null;
  if (oldCanvas) freeCanvas(oldCanvas);
  if (box) box.replaceChildren(ctx.createEl("span", "thumb-placeholder", "Đang tải…"));
}

function clearCompressContent() {
  const st = adv.compress;
  st.file = null;
  st.bytes = null;
  st.numPages = 0;
  st.info = null;
  st.fileSize = 0;
  clearCompressPreview();
}

function updateCompressLabels() {
  const qualityInput = $("#compress-quality");
  const grayscale = $("#compress-grayscale");
  const quality = clamp(Number(qualityInput ? qualityInput.value : 65) || 65, 40, 90);
  const scale = getRadio("compress-scale") || "1.5";
  const gray = Boolean(grayscale && grayscale.checked);
  setText('#panel-compress [data-role="compress-quality-value"]', `${Math.round(quality)}%`);
  const summary = scope("compress", '[data-role="compress-summary"]');
  const st = adv.compress;
  if (summary) {
    summary.textContent = st.bytes
      ? `${st.numPages} trang · JPEG ${Math.round(quality)}% · ${compressScaleLabel(scale)} · ${
          gray ? "Trắng đen (grayscale)" : "Giữ màu"
        } · gốc ${ctx.formatBytes(st.fileSize)}.`
      : "Chưa có PDF nào được chọn.";
  }
  ctx.refreshGenerateButtons();
}

async function renderCompressPreview(handle, token) {
  try {
    const canvas = await core.renderPdfPageToCanvas(handle.doc, 1, {
      maxWidth: 270,
      maxHeight: 340,
      scaleCap: 1,
    });
    if (token !== adv.compress.token) {
      freeCanvas(canvas);
      return;
    }
    const box = $("#compress-preview");
    if (box) {
      const oldCanvas = box.querySelector("canvas");
      if (oldCanvas) freeCanvas(oldCanvas);
      box.replaceChildren(canvas);
    }
  } catch (error) {
    if (token === adv.compress.token) {
      const box = $("#compress-preview");
      if (box && !box.querySelector("canvas")) {
        box.replaceChildren(ctx.createEl("span", "thumb-placeholder", "Không xem trước được trang đầu"));
      }
    }
  } finally {
    await core.destroyPdfDocument(handle);
  }
}

async function handleCompressFile(file) {
  if (!file) return;
  ctx.clearError("compress");
  ctx.clearError("compress-load");

  const invalid = pdfValidationMessage(file);
  if (invalid) {
    showLoadError("compress", invalid);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("compress", "File đã chọn không đúng định dạng PDF.");
    return;
  }

  const st = adv.compress;
  const token = st.token + 1;
  st.token = token;
  ctx.clearResult("compress");
  ctx.hideProgress("compress");
  clearCompressContent();
  setLoadingView("compress", `Đang đọc “${file.name}” và chuẩn bị trang xem trước…`);
  ctx.refreshGenerateButtons();

  let handle = null;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    handle = await core.loadPdfDocument(bytes);
    if (token !== st.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      throw userError("PDF không có trang nào.");
    }
    const info = await core.getPdfPageInfo(handle.doc, 1);
    if (token !== st.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    const numPages = handle.doc.numPages;
    st.file = file;
    st.bytes = bytes;
    st.numPages = numPages;
    st.info = info;
    st.fileSize = file.size;

    resetCompressControls();
    const nameInput = $("#compress-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "nen");

    setDocBar("compress", file, numPages);
    setText('#panel-compress [data-role="compress-pages"]', `${numPages} trang`);
    setText('#panel-compress [data-role="compress-size"]', ctx.formatBytes(file.size));
    setText(
      '#panel-compress [data-role="compress-page-size"]',
      `${Math.round((info.width * 25.4) / 72)} × ${Math.round((info.height * 25.4) / 72)} mm`
    );

    setWorkspaceView("compress");
    const previewBox = $("#compress-preview");
    if (previewBox) previewBox.replaceChildren(ctx.createEl("span", "thumb-placeholder", "Đang tải…"));
    updateCompressLabels();
    ctx.refreshGenerateButtons();

    if (file.size >= ctx.LIMITS.warnFile) {
      ctx.showToast(
        `PDF khá lớn (${ctx.formatBytes(file.size)}). Nên chọn chất lượng thấp hoặc độ phân giải 1x để tránh hết bộ nhớ.`,
        "warn"
      );
    }

    const renderHandle = handle;
    handle = null;
    await renderCompressPreview(renderHandle, token);
  } catch (error) {
    if (handle) {
      await core.destroyPdfDocument(handle);
      handle = null;
    }
    if (token !== st.token) return;
    restoreDropzoneView("compress");
    const message = core.toFriendlyError(error).message;
    showLoadError("compress", message);
    ctx.refreshGenerateButtons();
  }
}

function grayscaleCanvas(canvas) {
  const c = canvas.getContext("2d");
  if (!c) throw userError("Không lấy được ngữ cảnh canvas.");
  const image = c.getImageData(0, 0, canvas.width, canvas.height);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const gray = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8;
    data[i] = gray;
    data[i + 1] = gray;
    data[i + 2] = gray;
  }
  c.putImageData(image, 0, 0);
}

async function compressPdfToJpeg(sourceBytes, options, { signal, onProgress } = {}) {
  const lib = getPdfLib();
  const quality = clamp(Math.round(Number(options.quality) || 65), 40, 90);
  const scaleFactor = [1, 1.5, 2].includes(Number(options.scale)) ? Number(options.scale) : 1.5;
  const grayscale = Boolean(options.grayscale);
  const mobile = core.isLikelyMobile();
  const maxPixels = mobile ? 12_000_000 : 24_000_000;
  const maxSide = mobile ? 5200 : 8192;

  let handle = null;
  try {
    report(onProgress, 2, "Đang đọc PDF…");
    handle = await core.loadPdfDocument(sourceBytes);
    checkAbort(signal);
    const pdfDoc = handle.doc;
    const numPages = pdfDoc.numPages;
    if (!numPages) throw userError("PDF không có trang nào để nén.");

    const outputDoc = await lib.PDFDocument.create();
    applyCreatorMetadata(outputDoc);
    let clampedPages = 0;
    const density = core.PDF2IMG_DPI / 72;

    for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
      checkAbort(signal);
      report(onProgress, 2 + ((pageNumber - 1) / numPages) * 82, `Đang nén trang ${pageNumber}/${numPages}…`);
      const info = await core.getPdfPageInfo(pdfDoc, pageNumber);
      const baseScale = density * scaleFactor;
      const desiredWidth = info.width * baseScale;
      const desiredHeight = info.height * baseScale;
      const factor = Math.min(
        1,
        Math.sqrt(maxPixels / Math.max(1, desiredWidth * desiredHeight)),
        maxSide / Math.max(1, desiredWidth),
        maxSide / Math.max(1, desiredHeight)
      );
      if (factor < 0.999) clampedPages += 1;
      const targetScale = baseScale * factor;
      let canvas = null;
      try {
        canvas = await core.renderPdfPageToCanvas(pdfDoc, pageNumber, {
          maxWidth: Math.max(1, info.width * targetScale),
          maxHeight: Math.max(1, info.height * targetScale),
          scaleCap: targetScale,
        });
        if (grayscale) grayscaleCanvas(canvas);
        checkAbort(signal);
        const jpegBlob = await canvasToBlob(canvas, "image/jpeg", quality / 100);
        checkAbort(signal);
        const imageBytes = new Uint8Array(await jpegBlob.arrayBuffer());
        const embedded = await outputDoc.embedJpg(imageBytes);
        const page = outputDoc.addPage([info.width, info.height]);
        page.drawImage(embedded, { x: 0, y: 0, width: info.width, height: info.height });
      } finally {
        if (canvas) freeCanvas(canvas);
      }
      report(onProgress, 2 + (pageNumber / numPages) * 82, `Đã nén ${pageNumber}/${numPages} trang`);
      await yieldToMain();
    }

    checkAbort(signal);
    report(onProgress, 90, "Đang tạo file PDF…");
    let bytes;
    try {
      bytes = await outputDoc.save();
    } catch (error) {
      throw userError(core.toFriendlyError(error).message);
    }
    report(onProgress, 100, "Hoàn tất");
    return { bytes, pageCount: numPages, quality, scale: scaleFactor, grayscale, clampedPages };
  } catch (error) {
    if (error && (error.name === "AbortError" || error.name === "UserFacingError")) throw error;
    throw core.toFriendlyError(error);
  } finally {
    if (handle) await core.destroyPdfDocument(handle);
  }
}

async function generateCompress() {
  if (!ctx.ensureIdle()) return;
  const st = adv.compress;
  if (!st.bytes) {
    ctx.showToast("Hãy chọn một file PDF để nén.", "info");
    return;
  }
  const quality = clamp(Math.round(Number($("#compress-quality").value) || 65), 40, 90);
  const scaleValue = Number(getRadio("compress-scale") || 1.5);
  const scale = [1, 1.5, 2].includes(scaleValue) ? scaleValue : 1.5;
  const grayscale = Boolean($("#compress-grayscale").checked);
  const nameInput = $("#compress-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-nen");
  nameInput.value = base;
  const bytes = st.bytes;
  const originalSize = st.fileSize;

  await ctx.runJob("compress", async ({ signal, onProgress }) => {
    const output = await compressPdfToJpeg(bytes, { quality, scale, grayscale }, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    let meta = `${output.pageCount} trang · JPEG ${output.quality}% · ${compressScaleLabel(output.scale)} · ${
      output.grayscale ? "Trắng đen (grayscale)" : "Giữ màu"
    } · ${ctx.formatBytes(blob.size)}`;
    if (originalSize > 0) meta += ` · gốc ${ctx.formatBytes(originalSize)}`;
    if (output.clampedPages > 0) meta += ` · ${output.clampedPages} trang giới hạn độ phân giải`;
    meta += security.signatureSuffix(bytes);
    return {
      blob,
      filename: `${base}.pdf`,
      meta,
      toast: "Đã nén PDF và xuất bản mới!",
    };
  });
}

function initCompress() {
  const input = $("#compress-input");
  ctx.bindDropzone("compress", input, (files) => handleCompressFile(files[0]));

  const replaceButton = scope("compress", '[data-action="compress-replace"]');
  if (replaceButton) {
    replaceButton.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }

  const quality = $("#compress-quality");
  if (quality) quality.addEventListener("input", updateCompressLabels);
  $$('input[name="compress-scale"]').forEach((radio) => radio.addEventListener("change", updateCompressLabels));
  const grayscale = $("#compress-grayscale");
  if (grayscale) grayscale.addEventListener("change", updateCompressLabels);

  const generateButton = scope("compress", '[data-action="generate"][data-tool="compress"]');
  if (generateButton) generateButton.addEventListener("click", generateCompress);

  updateCompressLabels();
  initBatch("compress");
}

/* ------------------- 6. WATERMARK / PAGE NUMBER / SIGNATURE ------------------- */

function placeInGrid(position, vw, vh, width, height, margin) {
  let x = (vw - width) / 2;
  let y = (vh - height) / 2;
  const pos = String(position || "center");
  if (pos.startsWith("top")) y = vh - margin - height;
  else if (pos.startsWith("bottom")) y = margin;
  if (pos.endsWith("-left")) x = margin;
  else if (pos.endsWith("-right")) x = vw - margin - width;
  return { x, y };
}

function textWatermarkCenters(position, vw, vh) {
  if (position === "tile") {
    const landscape = vw >= vh;
    const cols = landscape ? 4 : 3;
    const rows = landscape ? 3 : 5;
    const centers = [];
    for (let r = 0; r < rows; r += 1) {
      for (let c = 0; c < cols; c += 1) {
        centers.push({
          cx: ((c + 0.5) * vw) / cols,
          cy: ((r + 0.5) * vh) / rows,
        });
      }
    }
    return centers;
  }
  return [{ cx: vw / 2, cy: vh / 2 }];
}

function visualToPdfPoint(vx, vy, vw, vh, rot) {
  switch (rot) {
    case 90:
      return { x: vh - vy, y: vx };
    case 180:
      return { x: vw - vx, y: vh - vy };
    case 270:
      return { x: vy, y: vw - vx };
    default:
      return { x: vx, y: vy };
  }
}

function drawVisualImage(page, image, placement, geometry, opacity) {
  const lib = getPdfLib();
  const { vw, vh, rot } = geometry;
  const pdfCenter = visualToPdfPoint(placement.cx, placement.cy, vw, vh, rot);
  const pdfAngle = placement.rotation + rot;
  const radians = (pdfAngle * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const halfW = placement.width / 2;
  const halfH = placement.height / 2;
  const x = pdfCenter.x - (halfW * cos - halfH * sin);
  const y = pdfCenter.y - (halfW * sin + halfH * cos);
  const options = {
    x,
    y,
    width: placement.width,
    height: placement.height,
    rotate: lib.degrees(pdfAngle),
  };
  if (opacity !== undefined && opacity < 0.999) options.opacity = clamp(opacity, 0, 1);
  page.drawImage(image, options);
}

function formatNumberText(seq, total, format) {
  if (format === NUMBER_FORMAT_ONLY) return `${seq}`;
  if (format === NUMBER_FORMAT_PLAIN) return `${seq}/${total}`;
  return `Trang ${seq}/${total}`;
}

function numberTextFor(pageNumber, numPages, options) {
  if (options.skipCover) {
    if (pageNumber === 1) return "";
    const total = numPages - 1;
    if (total < 1) return "";
    return formatNumberText(pageNumber - 1, total, options.format);
  }
  return formatNumberText(pageNumber, numPages, options.format);
}

function resolveSignaturePages(mode, customText, numPages, currentPage) {
  const pages = new Set();
  if (mode === "all") {
    for (let p = 1; p <= numPages; p += 1) pages.add(p);
  } else if (mode === "first") {
    if (numPages >= 1) pages.add(1);
  } else if (mode === "last") {
    if (numPages >= 1) pages.add(numPages);
  } else if (mode === "current") {
    if (numPages >= 1) pages.add(clamp(Number(currentPage) || 1, 1, numPages));
  } else if (mode === "custom") {
    const ranges = core.parsePageRanges(String(customText || ""), numPages);
    ranges.forEach((range) => {
      for (let p = range.start; p <= range.end; p += 1) pages.add(p);
    });
  }
  return pages;
}

async function renderTextToPng(text, { color = "#000000", weight = 700 } = {}) {
  const str = String(text == null ? "" : text);
  if (!str.trim()) throw userError("Nội dung chữ để vẽ không được để trống.");
  const probe = document.createElement("canvas");
  const pctx = probe.getContext("2d");
  if (!pctx) throw userError("Trình duyệt không hỗ trợ canvas để vẽ chữ.");
  const refFontPx = 96;
  const refFont = `${weight} ${refFontPx}px ${TEXT_FONT_FAMILY}`;
  pctx.font = refFont;
  const refMetrics = pctx.measureText(str);
  const leftInk = Math.max(0, Number(refMetrics.actualBoundingBoxLeft) || 0);
  const rightInk = Math.max(
    1,
    Number(refMetrics.actualBoundingBoxRight) || Number(refMetrics.width) || 1
  );
  const ascent = Math.max(1, Number(refMetrics.actualBoundingBoxAscent) || refFontPx * 0.82);
  const descent = Math.max(0, Number(refMetrics.actualBoundingBoxDescent) || refFontPx * 0.24);
  const pad = Math.ceil(refFontPx * 0.2);
  const fullWidth = leftInk + rightInk + pad * 2;
  const fullHeight = ascent + descent + pad * 2;
  const scale = Math.min(1, 3000 / Math.max(1, fullWidth), 1600 / Math.max(1, fullHeight));
  const width = Math.max(2, Math.ceil(fullWidth * scale));
  const height = Math.max(2, Math.ceil(fullHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const c = canvas.getContext("2d");
  if (!c) throw userError("Trình duyệt không hỗ trợ canvas để vẽ chữ.");
  const fontPx = refFontPx * scale;
  c.clearRect(0, 0, width, height);
  c.font = `${weight} ${fontPx}px ${TEXT_FONT_FAMILY}`;
  c.textAlign = "left";
  c.textBaseline = "alphabetic";
  c.fillStyle = color;
  const metrics = c.measureText(str);
  const drawX = pad * scale + Math.max(0, Number(metrics.actualBoundingBoxLeft) || 0);
  const ascentScaled = Math.max(0, Number(metrics.actualBoundingBoxAscent) || fontPx * 0.82);
  const baselineY = pad * scale + ascentScaled;
  c.fillText(str, drawX, baselineY);
  const blob = await canvasToBlob(canvas, "image/png");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  freeCanvas(canvas);
  return { bytes, width, height, fontPx };
}

function quickPresetLabel(value) {
  return QUICK_PRESETS[value] || QUICK_PRESETS.DA_DUYET;
}

function quickDateText(date) {
  const d = date || new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

function getQuickStampLines(quick) {
  const lines = [quickPresetLabel(quick.preset)];
  if (quick.date) lines.push(`Ngày ${quickDateText()}`);
  if (quick.ticket) lines.push(`Mã phiếu: ${quick.ticket}`);
  return lines;
}

function measureQuickStamp(lines) {
  const probe = document.createElement("canvas");
  const c = probe.getContext("2d");
  if (!c) return null;
  const main = String(lines[0] || "ĐÃ DUYỆT");
  const subs = lines.slice(1).map((text) => String(text || ""));
  const mainFontPx = 68;
  const subFontPx = 34;
  c.font = `800 ${mainFontPx}px ${TEXT_FONT_FAMILY}`;
  const mainW = c.measureText(main).width;
  c.font = `600 ${subFontPx}px ${TEXT_FONT_FAMILY}`;
  const subMetrics = subs.map((text) => ({ text, width: c.measureText(text).width }));
  const contentW = Math.max(mainW, ...subMetrics.map((item) => item.width), 120);
  const mainH = 84;
  const subH = 42;
  const subGap = 12;
  const lineGap = 6;
  const pad = 30;
  const border = 7;
  const subTotal = subs.length
    ? subGap + subs.length * subH + (subs.length - 1) * lineGap
    : 0;
  const contentH = mainH + subTotal;
  const width = Math.ceil(contentW + pad * 2 + border * 2);
  const height = Math.ceil(contentH + pad * 2 + border * 2);
  return {
    width,
    height,
    aspect: width / Math.max(1, height),
    main,
    mainFontPx,
    mainH,
    subMetrics,
    subFontPx,
    subH,
    subGap,
    lineGap,
    pad,
    border,
    contentH,
  };
}

function roundRectPath(c, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + radius, y);
  c.lineTo(x + w - radius, y);
  c.quadraticCurveTo(x + w, y, x + w, y + radius);
  c.lineTo(x + w, y + h - radius);
  c.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  c.lineTo(x + radius, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - radius);
  c.lineTo(x, y + radius);
  c.quadraticCurveTo(x, y, x + radius, y);
  c.closePath();
}

function paintQuickStampInto(c, metrics, color) {
  const { width, height, border, pad, mainH, subMetrics, subH, subGap, lineGap } = metrics;
  c.save();
  c.strokeStyle = color;
  c.lineJoin = "round";
  roundRectPath(c, border * 0.75, border * 0.75, width - border * 1.5, height - border * 1.5, 18);
  c.lineWidth = border;
  c.stroke();
  const inner = border + 6;
  roundRectPath(c, inner, inner, width - inner * 2, height - inner * 2, 13);
  c.lineWidth = 2.4;
  c.globalAlpha *= 0.85;
  c.stroke();
  c.globalAlpha /= 0.85;
  c.fillStyle = color;
  c.textAlign = "center";
  c.textBaseline = "middle";
  const cx = width / 2;
  const top = border + pad;
  c.font = `800 ${metrics.mainFontPx}px ${TEXT_FONT_FAMILY}`;
  c.fillText(metrics.main, cx, top + mainH / 2);
  let y = top + mainH + subGap;
  c.font = `600 ${metrics.subFontPx}px ${TEXT_FONT_FAMILY}`;
  subMetrics.forEach((item) => {
    c.fillText(item.text, cx, y + subH / 2);
    y += subH + lineGap;
  });
  c.restore();
}

async function renderQuickStampPng(lines, color) {
  const metrics = measureQuickStamp(lines);
  if (!metrics) throw userError("Trình duyệt không hỗ trợ canvas để vẽ dấu nhanh.");
  const scale = clamp(1000 / Math.max(1, metrics.width), 1, 2);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.round(metrics.width * scale));
  canvas.height = Math.max(2, Math.round(metrics.height * scale));
  const c = canvas.getContext("2d");
  if (!c) throw userError("Trình duyệt không hỗ trợ canvas để vẽ dấu nhanh.");
  c.clearRect(0, 0, canvas.width, canvas.height);
  c.save();
  c.scale(scale, scale);
  paintQuickStampInto(c, metrics, color || "#d0342c");
  c.restore();
  const blob = await canvasToBlob(canvas, "image/png");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  freeCanvas(canvas);
  return { bytes, width: canvas.width, height: canvas.height, aspect: metrics.aspect, metrics };
}

function placeQuickStamp(quick, vw, vh, width, height) {
  if (quick.center) {
    const cx = clamp(quick.center.x, 0.03, 0.97) * vw;
    const cy = clamp(quick.center.y, 0.03, 0.97) * vh;
    return { x: cx - width / 2, y: cy - height / 2, cx, cy };
  }
  const pos = placeInGrid(quick.position, vw, vh, width, height, QUICK_STAMP_MARGIN);
  return { x: pos.x, y: pos.y, cx: pos.x + width / 2, cy: pos.y + height / 2 };
}

function buildQuickStampCanvas(lines, color) {
  const metrics = measureQuickStamp(lines);
  if (!metrics) return null;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(2, Math.round(metrics.width));
  canvas.height = Math.max(2, Math.round(metrics.height));
  const c = canvas.getContext("2d");
  if (!c) return null;
  c.clearRect(0, 0, canvas.width, canvas.height);
  paintQuickStampInto(c, metrics, color);
  return canvas;
}

function getQuickPreviewCanvas(quick) {
  const lines = getQuickStampLines(quick);
  const key = `${lines.join("|")}#${quick.color}`;
  const wm = adv.watermark;
  if (wm.quickCache && wm.quickCache.key === key) return wm.quickCache.canvas;
  const canvas = buildQuickStampCanvas(lines, quick.color);
  wm.quickCache = canvas ? { key, canvas } : null;
  return canvas;
}

function readWatermarkOptions() {
  const numOf = (selector, fallback) => {
    const node = $(selector);
    const value = Number(node ? node.value : fallback);
    return Number.isFinite(value) ? value : fallback;
  };
  const valOf = (selector) => {
    const node = $(selector);
    return node ? node.value : "";
  };
  const checked = (selector) => {
    const node = $(selector);
    return Boolean(node && node.checked);
  };
  return {
    text: {
      enabled: checked("#watermark-text-enabled"),
      value: String(valOf("#watermark-text")).trim().slice(0, 60),
      pagesMode: valOf("#watermark-text-pages") || "all",
      custom: String(valOf("#watermark-text-range")).trim(),
      angle: clamp(numOf("#watermark-text-angle", -35), -90, 90),
      opacity: clamp(numOf("#watermark-text-opacity", 22), 5, 100) / 100,
      size: clamp(numOf("#watermark-text-size", 52), 16, 120),
      color: valOf("#watermark-text-color") || "#d23c3c",
      position: getRadio("watermark-text-position") || "diagonal",
    },
    stamp: {
      enabled: checked("#watermark-stamp-enabled"),
      position: valOf("#watermark-stamp-position") || "bottom-right",
      sizePct: clamp(numOf("#watermark-stamp-size", 25), 10, 80),
      opacity: clamp(numOf("#watermark-stamp-opacity", 80), 10, 100) / 100,
    },
    number: {
      enabled: checked("#watermark-number-enabled"),
      format: getRadio("watermark-number-format") || NUMBER_FORMAT_TRANG,
      position: valOf("#watermark-number-position") || "bottom-center",
      size: clamp(numOf("#watermark-number-size", 12), 8, 24),
      margin: clamp(numOf("#watermark-number-margin", NUMBER_MARGIN), 4, 80),
      skipCover: checked("#watermark-number-skip-cover"),
    },
    signature: {
      enabled: checked("#watermark-sign-enabled"),
      pagesMode: valOf("#watermark-sign-pages") || "last",
      custom: String(valOf("#watermark-sign-range")).trim(),
      position: valOf("#watermark-sign-position") || "bottom-right",
      sizePct: clamp(numOf("#watermark-sign-size", 30), 10, 70),
      opacity: clamp(numOf("#watermark-sign-opacity", 100), 30, 100) / 100,
    },
    quick: {
      enabled: checked("#watermark-quick-enabled"),
      preset: valOf("#watermark-quick-preset") || "DA_DUYET",
      date: checked("#watermark-quick-date"),
      ticket: String(valOf("#watermark-quick-ticket")).trim(),
      color: valOf("#watermark-quick-color") || "#d0342c",
      position: valOf("#watermark-quick-position") || "bottom-right",
      sizePct: clamp(numOf("#watermark-quick-size", 28), 14, 60),
      opacity: clamp(numOf("#watermark-quick-opacity", 95), 30, 100) / 100,
      center: adv.watermark.quickPos ? { ...adv.watermark.quickPos } : null,
    },
  };
}

function validateWatermarkOptions(options, numPages, currentPage) {
  const { text, stamp, number, signature, quick } = options;
  if (!text.enabled && !stamp.enabled && !number.enabled && !signature.enabled && !quick.enabled) {
    return "Hãy bật ít nhất một thành phần: watermark chữ, dấu PNG, số trang, chữ ký hoặc đóng dấu nhanh.";
  }
  if (text.enabled && !text.value) {
    return "Nhập nội dung watermark chữ hoặc tắt mục Watermark chữ.";
  }
  if (text.enabled && text.pagesMode === "custom") {
    if (!text.custom) return "Nhập khoảng trang áp dụng cho watermark chữ (ví dụ: 1, 3-5).";
    try {
      const ranges = core.parsePageRanges(text.custom, numPages);
      if (!ranges.length) return "Khoảng trang watermark chữ không hợp lệ (ví dụ: 1, 3-5).";
    } catch (error) {
      return core.toFriendlyError(error).message;
    }
  }
  if (stamp.enabled && !adv.watermark.stamp) {
    return "Hãy chọn ảnh PNG cho dấu đóng hoặc tắt mục Đóng dấu ảnh PNG.";
  }
  if (number.enabled && number.skipCover && numPages <= 1) {
    return "PDF chỉ có 1 trang; bỏ qua trang bìa sẽ không còn trang nào để đánh số.";
  }
  if (signature.enabled) {
    if (!adv.watermark.signHasInk) {
      return "Hãy vẽ tay hoặc tải ảnh chữ ký trước khi gắn vào PDF.";
    }
    if (signature.pagesMode === "custom") {
      if (!signature.custom) return "Nhập trang áp dụng cho chữ ký (ví dụ: 1, 3-5).";
      try {
        const ranges = core.parsePageRanges(signature.custom, numPages);
        if (!ranges.length) return "Nhập trang áp dụng cho chữ ký (ví dụ: 1, 3-5).";
      } catch (error) {
        return core.toFriendlyError(error).message;
      }
    }
    if (signature.pagesMode === "current" && (currentPage < 1 || currentPage > numPages)) {
      return "Trang đang xem không hợp lệ để đặt chữ ký.";
    }
  }
  return "";
}

function updateWatermarkLabels() {
  const options = readWatermarkOptions();
  setText('#panel-watermark [data-role="watermark-text-angle-value"]', `${Math.round(options.text.angle)}°`);
  setText(
    '#panel-watermark [data-role="watermark-text-opacity-value"]',
    `${Math.round(options.text.opacity * 100)}%`
  );
  setText('#panel-watermark [data-role="watermark-text-size-value"]', `${Math.round(options.text.size)} pt`);
  setText(
    '#panel-watermark [data-role="watermark-stamp-size-value"]',
    `${Math.round(options.stamp.sizePct)}%`
  );
  setText(
    '#panel-watermark [data-role="watermark-stamp-opacity-value"]',
    `${Math.round(options.stamp.opacity * 100)}%`
  );
  setText('#panel-watermark [data-role="watermark-number-size-value"]', `${Math.round(options.number.size)} pt`);
  setText(
    '#panel-watermark [data-role="watermark-sign-size-value"]',
    `${Math.round(options.signature.sizePct)}%`
  );
  setText(
    '#panel-watermark [data-role="watermark-sign-opacity-value"]',
    `${Math.round(options.signature.opacity * 100)}%`
  );
  setText('#panel-watermark [data-role="watermark-quick-size-value"]', `${Math.round(options.quick.sizePct)}%`);
  setText(
    '#panel-watermark [data-role="watermark-quick-opacity-value"]',
    `${Math.round(options.quick.opacity * 100)}%`
  );

  const featurePairs = [
    ["watermark-text", "#watermark-text-enabled"],
    ["watermark-stamp", "#watermark-stamp-enabled"],
    ["watermark-number", "#watermark-number-enabled"],
    ["watermark-signature", "#watermark-sign-enabled"],
    ["watermark-quick", "#watermark-quick-enabled"],
  ];
  featurePairs.forEach(([feature, checkbox]) => {
    const block = document.querySelector(`[data-feature="${feature}"]`);
    const cb = $(checkbox);
    if (block) block.classList.toggle("is-off", !(cb && cb.checked));
  });

  const customField = $("#watermark-sign-custom-field");
  if (customField) customField.hidden = options.signature.pagesMode !== "custom";
  const textCustomField = $("#watermark-text-custom-field");
  if (textCustomField) textCustomField.hidden = options.text.pagesMode !== "custom";

  const summary = scope("watermark", '[data-role="watermark-summary"]');
  const st = adv.watermark;
  if (summary) {
    if (!st.bytes) {
      summary.textContent = "Chưa có PDF nào được chọn.";
    } else {
      const parts = [];
      if (options.text.enabled) {
        parts.push(options.text.value ? `chữ “${options.text.value.slice(0, 26)}”` : "chữ (chưa nhập)");
      }
      if (options.stamp.enabled) parts.push(st.stamp ? "dấu PNG" : "dấu PNG (chưa chọn ảnh)");
      if (options.number.enabled) parts.push(options.number.skipCover ? "số trang (bỏ bìa)" : "số trang");
      if (options.signature.enabled) parts.push(st.signHasInk ? "chữ ký" : "chữ ký (chưa có nét)");
      if (options.quick.enabled) parts.push(`dấu “${quickPresetLabel(options.quick.preset)}”`);
      summary.textContent = `${st.numPages} trang · ${
        parts.length ? `Đã chọn: ${parts.join(" · ")}.` : "Bật ít nhất một thành phần để gắn vào PDF."
      }`;
    }
  }
  ctx.refreshGenerateButtons();
}

function updateWatermarkPageNav() {
  const st = adv.watermark;
  setText(
    '#panel-watermark [data-role="watermark-page-label"]',
    `Trang ${st.currentPage} / ${Math.max(1, st.numPages)}`
  );
  const prev = scope("watermark", '[data-action="watermark-prev"]');
  const next = scope("watermark", '[data-action="watermark-next"]');
  if (prev) prev.disabled = !st.handle || st.currentPage <= 1;
  if (next) next.disabled = !st.handle || st.currentPage >= st.numPages;
}

function getSignaturePad() {
  return $("#watermark-sign-pad");
}

function computeSignatureBounds(canvas) {
  if (!canvas) return null;
  const c = canvas.getContext("2d");
  if (!c) return null;
  const width = canvas.width;
  const height = canvas.height;
  if (!width || !height) return null;
  let data;
  try {
    data = c.getImageData(0, 0, width, height).data;
  } catch (error) {
    return null;
  }
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha > SIGN_ALPHA_THRESHOLD) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function refreshSignatureState(statusText) {
  const wm = adv.watermark;
  const pad = getSignaturePad();
  const bounds = computeSignatureBounds(pad);
  wm.signBounds = bounds;
  wm.signHasInk = Boolean(bounds);
  const checkbox = $("#watermark-sign-enabled");
  if (bounds && checkbox && !checkbox.checked) checkbox.checked = true;
  const status = scope("watermark", '[data-role="watermark-sign-status"]');
  if (status) {
    if (bounds && statusText) status.textContent = statusText;
    else if (bounds) {
      status.textContent =
        "Đã có chữ ký vẽ tay. Chọn trang áp dụng, vị trí và kích thước bên dưới trước khi gắn.";
    } else {
      status.textContent = "Chưa có chữ ký. Vẽ trực tiếp lên khung hoặc tải ảnh PNG/JPG/WebP.";
    }
  }
  updateWatermarkLabels();
  ctx.refreshGenerateButtons();
  scheduleWatermarkPreview();
}

function clearSignaturePad() {
  const pad = getSignaturePad();
  if (!pad) return;
  const c = pad.getContext("2d");
  if (c) c.clearRect(0, 0, pad.width, pad.height);
  adv.watermark.signBounds = null;
  adv.watermark.signHasInk = false;
  adv.watermark.signDrawing = false;
  adv.watermark.signLastPoint = null;
}

function clearSignature() {
  clearSignaturePad();
  const checkbox = $("#watermark-sign-enabled");
  if (checkbox) checkbox.checked = false;
  refreshSignatureState();
}

function clearStamp() {
  const wm = adv.watermark;
  if (wm.stamp && wm.stamp.url) {
    if (ctx && typeof ctx.revokeUrl === "function") ctx.revokeUrl(wm.stamp.url);
    else {
      try {
        URL.revokeObjectURL(wm.stamp.url);
      } catch (error) {
        // Ignore revoke errors.
      }
    }
  }
  wm.stamp = null;
  const preview = $("#watermark-stamp-preview");
  if (preview) {
    preview.replaceChildren();
    preview.hidden = true;
  }
  setText('#panel-watermark [data-role="watermark-stamp-info"]', "Chưa có ảnh dấu PNG.");
  const checkbox = $("#watermark-stamp-enabled");
  if (checkbox) checkbox.checked = false;
  updateWatermarkLabels();
  ctx.refreshGenerateButtons();
  scheduleWatermarkPreview();
}

function clearWatermarkBaseCanvas() {
  const wm = adv.watermark;
  if (wm.baseCanvas) {
    freeCanvas(wm.baseCanvas);
    wm.baseCanvas = null;
  }
  wm.pageInfo = null;
}

function disposeWatermarkPdf() {
  const wm = adv.watermark;
  const handle = wm.handle;
  wm.handle = null;
  wm.file = null;
  wm.bytes = null;
  wm.numPages = 0;
  wm.currentPage = 1;
  wm.previewSeq += 1;
  if (wm.paintRaf) {
    window.cancelAnimationFrame(wm.paintRaf);
    wm.paintRaf = 0;
  }
  clearWatermarkBaseCanvas();
  const box = $("#watermark-preview");
  if (box) {
    const oldCanvas = box.querySelector("canvas");
    if (oldCanvas) freeCanvas(oldCanvas);
    box.replaceChildren(ctx.createEl("span", "thumb-placeholder", "Đang tải…"));
  }
  if (handle) core.destroyPdfDocument(handle);
}

function resetWatermarkControls() {
  const setChecked = (selector, value) => {
    const node = $(selector);
    if (node) node.checked = value;
  };
  const setValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value;
  };
  setChecked("#watermark-text-enabled", false);
  setValue("#watermark-text", "BẢN NHÁP");
  const textPreset = $("#watermark-text-preset");
  if (textPreset) textPreset.value = "BAN_NHAP";
  setValue("#watermark-text-pages", "all");
  setValue("#watermark-text-range", "");
  setValue("#watermark-text-angle", "-35");
  setValue("#watermark-text-opacity", "22");
  setValue("#watermark-text-size", "52");
  setValue("#watermark-text-color", "#d23c3c");
  const textPosition = document.querySelector('input[name="watermark-text-position"][value="diagonal"]');
  if (textPosition) textPosition.checked = true;

  setChecked("#watermark-stamp-enabled", false);
  setValue("#watermark-stamp-position", "bottom-right");
  setValue("#watermark-stamp-size", "25");
  setValue("#watermark-stamp-opacity", "80");

  setChecked("#watermark-number-enabled", false);
  const numberFormat = document.querySelector('input[name="watermark-number-format"][value="trang"]');
  if (numberFormat) numberFormat.checked = true;
  setValue("#watermark-number-position", "bottom-center");
  setValue("#watermark-number-size", "12");
  setValue("#watermark-number-margin", "18");
  setChecked("#watermark-number-skip-cover", false);

  setChecked("#watermark-sign-enabled", false);
  setValue("#watermark-sign-pages", "last");
  setValue("#watermark-sign-range", "");
  setValue("#watermark-sign-position", "bottom-right");
  setValue("#watermark-sign-size", "30");
  setValue("#watermark-sign-opacity", "100");
  setValue("#watermark-sign-color", "#102a43");
  clearSignaturePad();

  setChecked("#watermark-quick-enabled", false);
  setValue("#watermark-quick-preset", "DA_DUYET");
  setChecked("#watermark-quick-date", true);
  setValue("#watermark-quick-ticket", "");
  setValue("#watermark-quick-color", "#d0342c");
  setValue("#watermark-quick-position", "bottom-right");
  setValue("#watermark-quick-size", "28");
  setValue("#watermark-quick-opacity", "95");
  adv.watermark.quickPos = null;
  adv.watermark.quickCache = null;

  setValue("#watermark-name", "tai-lieu-dong-dau");
  const signStatus = scope("watermark", '[data-role="watermark-sign-status"]');
  if (signStatus) {
    signStatus.textContent = "Chưa có chữ ký. Vẽ trực tiếp lên khung hoặc tải ảnh PNG/JPG/WebP.";
  }
}

function scheduleWatermarkPreview() {
  const wm = adv.watermark;
  if (wm.paintRaf) return;
  wm.paintRaf = window.requestAnimationFrame(() => {
    wm.paintRaf = 0;
    paintWatermarkPreview();
  });
}

function paintWatermarkPreview() {
  const wm = adv.watermark;
  const base = wm.baseCanvas;
  const box = $("#watermark-preview");
  if (!base || !box) return;
  const options = readWatermarkOptions();
  const info = wm.pageInfo || { width: base.width, height: base.height };
  const vw = info.width || base.width;
  const vh = info.height || base.height;
  let canvas = box.querySelector("canvas");
  if (!canvas) {
    box.replaceChildren();
    canvas = document.createElement("canvas");
    box.appendChild(canvas);
  }
  if (canvas.width !== base.width) canvas.width = base.width;
  if (canvas.height !== base.height) canvas.height = base.height;
  const c = canvas.getContext("2d");
  if (!c) return;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalAlpha = 1;
  c.clearRect(0, 0, canvas.width, canvas.height);
  c.drawImage(base, 0, 0);
  const sx = base.width / vw;
  const sy = base.height / vh;

  if (options.text.enabled && options.text.value) {
    const centers = textWatermarkCenters(options.text.position, vw, vh);
    const fontPx = Math.max(7, options.text.size * sy);
    centers.forEach((center) => {
      c.save();
      c.translate(center.cx * sx, (vh - center.cy) * sy);
      c.rotate((-options.text.angle * Math.PI) / 180);
      c.globalAlpha = options.text.opacity;
      c.fillStyle = options.text.color;
      c.font = `700 ${fontPx}px ${TEXT_FONT_FAMILY}`;
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(options.text.value, 0, 0);
      c.restore();
    });
  }

  if (options.stamp.enabled && wm.stamp && wm.stamp.image) {
    const img = wm.stamp.image;
    const ratio = wm.stamp.width && wm.stamp.height ? wm.stamp.width / wm.stamp.height : 1;
    const width = vw * (options.stamp.sizePct / 100);
    const height = width / ratio;
    const boxPos = placeInGrid(options.stamp.position, vw, vh, width, height, STAMP_MARGIN);
    c.save();
    c.globalAlpha = options.stamp.opacity;
    c.drawImage(
      img,
      boxPos.x * sx,
      (vh - boxPos.y - height) * sy,
      width * sx,
      height * sy
    );
    c.restore();
  }

  if (options.number.enabled) {
    const text = numberTextFor(wm.currentPage, wm.numPages, options.number);
    if (text) {
      const fontPx = Math.max(6, options.number.size * sy);
      c.save();
      c.fillStyle = "#1f2937";
      c.font = `700 ${fontPx}px ${TEXT_FONT_FAMILY}`;
      c.textBaseline = "middle";
      c.textAlign = "left";
      const metrics = c.measureText(text);
      const textWidthPt = metrics.width / sx;
      const textHeightPt = options.number.size * 1.3;
      const boxPos = placeInGrid(options.number.position, vw, vh, textWidthPt, textHeightPt, NUMBER_MARGIN);
      c.fillText(
        text,
        boxPos.x * sx,
        (vh - (boxPos.y + textHeightPt / 2)) * sy
      );
      c.restore();
    }
  }

  if (options.signature.enabled && wm.signBounds) {
    const pad = getSignaturePad();
    let pages = new Set();
    try {
      if (options.signature.pagesMode === "custom") {
        pages = resolveSignaturePages(
          options.signature.pagesMode,
          options.signature.custom,
          wm.numPages,
          wm.currentPage
        );
      } else {
        pages = resolveSignaturePages(
          options.signature.pagesMode,
          "",
          wm.numPages,
          wm.currentPage
        );
      }
    } catch (error) {
      pages = new Set();
    }
    if (pad && pages.has(wm.currentPage)) {
      const bounds = wm.signBounds;
      const ratio = bounds.w / Math.max(1, bounds.h);
      const width = vw * (options.signature.sizePct / 100);
      const height = width / ratio;
      const boxPos = placeInGrid(
        options.signature.position,
        vw,
        vh,
        width,
        height,
        SIGNATURE_MARGIN
      );
      c.save();
      c.globalAlpha = options.signature.opacity;
      c.drawImage(
        pad,
        bounds.x,
        bounds.y,
        bounds.w,
        bounds.h,
        boxPos.x * sx,
        (vh - boxPos.y - height) * sy,
        width * sx,
        height * sy
      );
      c.restore();
    }
  }

  if (options.quick.enabled) {
    const stampCanvas = getQuickPreviewCanvas(options.quick);
    if (stampCanvas) {
      const ratio = stampCanvas.width / Math.max(1, stampCanvas.height);
      const width = vw * (options.quick.sizePct / 100);
      const height = width / Math.max(0.0001, ratio);
      const pos = placeQuickStamp(options.quick, vw, vh, width, height);
      c.save();
      c.globalAlpha = options.quick.opacity;
      c.drawImage(stampCanvas, pos.x * sx, (vh - pos.y - height) * sy, width * sx, height * sy);
      c.restore();
      c.save();
      c.globalAlpha = 0.9;
      c.strokeStyle = options.quick.color;
      c.lineWidth = 1.4;
      c.setLineDash([6, 4]);
      c.strokeRect(pos.x * sx, (vh - pos.y - height) * sy, width * sx, height * sy);
      c.restore();
    }
  }
}

async function renderWatermarkPage(pageNumber) {
  const wm = adv.watermark;
  if (!wm.handle) return;
  const token = wm.token;
  const seq = wm.previewSeq + 1;
  wm.previewSeq = seq;
  const box = $("#watermark-preview");
  if (box) {
    const oldCanvas = box.querySelector("canvas");
    if (oldCanvas) freeCanvas(oldCanvas);
    box.replaceChildren(ctx.createEl("span", "thumb-placeholder", `Đang tải trang ${pageNumber}…`));
  }
  updateWatermarkPageNav();
  try {
    const info = await core.getPdfPageInfo(wm.handle.doc, pageNumber);
    const canvas = await core.renderPdfPageToCanvas(wm.handle.doc, pageNumber, {
      maxWidth: 520,
      maxHeight: 680,
      scaleCap: 1.3,
    });
    if (token !== wm.token || seq !== wm.previewSeq || !wm.handle) {
      freeCanvas(canvas);
      return;
    }
    clearWatermarkBaseCanvas();
    wm.baseCanvas = canvas;
    wm.pageInfo = info;
    paintWatermarkPreview();
  } catch (error) {
    if (token === wm.token && seq === wm.previewSeq) {
      const currentBox = $("#watermark-preview");
      if (currentBox && !currentBox.querySelector("canvas")) {
        currentBox.replaceChildren(
          ctx.createEl("span", "thumb-placeholder", "Không xem trước được trang này")
        );
      }
    }
  }
}

async function changeWatermarkPage(delta) {
  if (!ctx.ensureIdle()) return;
  const wm = adv.watermark;
  if (!wm.handle) return;
  const next = clamp(wm.currentPage + delta, 1, wm.numPages);
  if (next === wm.currentPage) return;
  wm.currentPage = next;
  updateWatermarkPageNav();
  await renderWatermarkPage(next);
}

function padPointFromEvent(event) {
  const pad = getSignaturePad();
  if (!pad) return { x: 0, y: 0 };
  const rect = pad.getBoundingClientRect();
  const scaleX = rect.width > 0 ? pad.width / rect.width : 1;
  const scaleY = rect.height > 0 ? pad.height / rect.height : 1;
  return {
    x: (event.clientX - rect.left) * scaleX,
    y: (event.clientY - rect.top) * scaleY,
  };
}

function initSignaturePad() {
  const pad = getSignaturePad();
  if (!pad) return;
  const wm = adv.watermark;

  pad.addEventListener("pointerdown", (event) => {
    if (!ctx.ensureIdle()) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const c = pad.getContext("2d");
    if (!c) return;
    event.preventDefault();
    const point = padPointFromEvent(event);
    const colorInput = $("#watermark-sign-color");
    const strokeColor = colorInput && colorInput.value ? colorInput.value : "#102a43";
    wm.signStrokeColor = strokeColor;
    wm.signDrawing = true;
    wm.signLastPoint = point;
    c.save();
    c.globalAlpha = 1;
    c.fillStyle = strokeColor;
    c.strokeStyle = strokeColor;
    c.lineWidth = 4.4;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.arc(point.x, point.y, 2.2, 0, Math.PI * 2);
    c.fill();
    c.restore();
    try {
      pad.setPointerCapture(event.pointerId);
    } catch (error) {
      // Pointer capture is best-effort.
    }
  });

  pad.addEventListener("pointermove", (event) => {
    if (!wm.signDrawing || !wm.signLastPoint) return;
    event.preventDefault();
    const c = pad.getContext("2d");
    if (!c) return;
    const point = padPointFromEvent(event);
    c.save();
    c.globalAlpha = 1;
    c.strokeStyle = wm.signStrokeColor;
    c.lineWidth = 4.4;
    c.lineCap = "round";
    c.lineJoin = "round";
    c.beginPath();
    c.moveTo(wm.signLastPoint.x, wm.signLastPoint.y);
    c.lineTo(point.x, point.y);
    c.stroke();
    c.restore();
    wm.signLastPoint = point;
  });

  const endStroke = (event) => {
    if (!wm.signDrawing) return;
    if (event && event.pointerId !== undefined) {
      try {
        pad.releasePointerCapture(event.pointerId);
      } catch (error) {
        // Ignore release errors.
      }
    }
    wm.signDrawing = false;
    wm.signLastPoint = null;
    refreshSignatureState();
  };
  pad.addEventListener("pointerup", endStroke);
  pad.addEventListener("pointercancel", endStroke);
  pad.addEventListener("pointerleave", (event) => {
    if (wm.signDrawing && event.pointerType === "mouse" && event.buttons === 0) endStroke(event);
  });
}

function quickPointFromEvent(event) {
  const box = $("#watermark-preview");
  if (!box) return null;
  const canvas = box.querySelector("canvas");
  const target = canvas || box;
  const rect = target.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  return {
    x: clamp((event.clientX - rect.left) / rect.width, 0.03, 0.97),
    y: clamp(1 - (event.clientY - rect.top) / rect.height, 0.03, 0.97),
  };
}

function initQuickDrag() {
  const box = $("#watermark-preview");
  if (!box) return;
  const wm = adv.watermark;

  box.addEventListener("pointerdown", (event) => {
    if (!wm.bytes || wm.quickDrag) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const options = readWatermarkOptions();
    if (!options.quick.enabled) {
      ctx.showToast("Bật “Đóng dấu nhanh / Hộp văn bản” rồi kéo trên trang xem trước để đổi vị trí.", "info");
      return;
    }
    const point = quickPointFromEvent(event);
    if (!point) return;
    event.preventDefault();
    wm.quickDrag = true;
    wm.quickPos = point;
    try {
      box.setPointerCapture(event.pointerId);
    } catch (error) {
      // Pointer capture is best-effort.
    }
    scheduleWatermarkPreview();
  });

  box.addEventListener("pointermove", (event) => {
    if (!wm.quickDrag) return;
    const point = quickPointFromEvent(event);
    if (!point) return;
    event.preventDefault();
    wm.quickPos = point;
    scheduleWatermarkPreview();
  });

  const endDrag = (event) => {
    if (!wm.quickDrag) return;
    wm.quickDrag = false;
    if (event && event.pointerId !== undefined) {
      try {
        box.releasePointerCapture(event.pointerId);
      } catch (error) {
        // Ignore release errors.
      }
    }
    updateWatermarkLabels();
  };
  box.addEventListener("pointerup", endDrag);
  box.addEventListener("pointercancel", endDrag);
}

async function handleStampFile(file) {
  if (!file || !ctx.ensureIdle()) return;
  ctx.clearError("watermark");
  const kind = core.detectImageKind(file.name, file.type);
  if (kind !== "png") {
    const message = "Đóng dấu ảnh chỉ nhận file PNG (.png) có nền trong suốt.";
    ctx.setError("watermark", message);
    ctx.showToast(message, "error");
    return;
  }
  if (file.size > ctx.LIMITS.imageFile) {
    const message = `Ảnh dấu quá lớn (${ctx.formatBytes(file.size)}). Tối đa ${ctx.formatBytes(ctx.LIMITS.imageFile)}.`;
    ctx.setError("watermark", message);
    ctx.showToast(message, "error");
    return;
  }
  let url = "";
  try {
    url = URL.createObjectURL(file);
    ctx.trackUrl(url);
    const img = await loadImage(url);
    if (!img.naturalWidth || !img.naturalHeight) throw userError("Ảnh dấu không có kích thước hợp lệ.");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const wm = adv.watermark;
    if (wm.stamp && wm.stamp.url) ctx.revokeUrl(wm.stamp.url);
    img.alt = `Ảnh dấu ${file.name || "dau.png"}`;
    wm.stamp = {
      name: file.name || "dau.png",
      size: file.size,
      bytes,
      width: img.naturalWidth,
      height: img.naturalHeight,
      url,
      image: img,
    };
    const preview = $("#watermark-stamp-preview");
    if (preview) {
      preview.replaceChildren(img);
      preview.hidden = false;
    }
    setText(
      '#panel-watermark [data-role="watermark-stamp-info"]',
      `${file.name} · ${img.naturalWidth} × ${img.naturalHeight} px · ${ctx.formatBytes(file.size)}`
    );
    const checkbox = $("#watermark-stamp-enabled");
    if (checkbox && !checkbox.checked) checkbox.checked = true;
    updateWatermarkLabels();
    scheduleWatermarkPreview();
    ctx.showToast("Đã nạp ảnh dấu PNG. Có thể chỉnh vị trí, kích thước và độ mờ.", "success", 3200);
  } catch (error) {
    if (url) ctx.revokeUrl(url);
    const message = core.toFriendlyError(error).message;
    ctx.setError("watermark", message);
    ctx.showToast(message, "error");
  }
}

async function normalizeSignatureImage(img) {
  const pad = getSignaturePad();
  if (!pad) throw userError("Không tìm thấy khung chữ ký.");
  const temp = document.createElement("canvas");
  temp.width = pad.width;
  temp.height = pad.height;
  const tctx = temp.getContext("2d");
  if (!tctx) throw userError("Trình duyệt không hỗ trợ canvas.");
  const maxW = pad.width - 24;
  const maxH = pad.height - 24;
  const fit = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
  const drawW = Math.max(1, img.naturalWidth * fit);
  const drawH = Math.max(1, img.naturalHeight * fit);
  const dx = (pad.width - drawW) / 2;
  const dy = (pad.height - drawH) / 2;
  tctx.clearRect(0, 0, temp.width, temp.height);
  tctx.drawImage(img, dx, dy, drawW, drawH);
  const imageData = tctx.getImageData(0, 0, temp.width, temp.height);
  const data = imageData.data;
  let minX = temp.width;
  let minY = temp.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < temp.height; y += 1) {
    for (let x = 0; x < temp.width; x += 1) {
      const offset = (y * temp.width + x) * 4;
      const r = data[offset];
      const g = data[offset + 1];
      const b = data[offset + 2];
      const a = data[offset + 3];
      if (a === 0) continue;
      if (r >= 235 && g >= 235 && b >= 235) {
        data[offset + 3] = 0;
        continue;
      }
      if (a > SIGN_ALPHA_THRESHOLD) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    freeCanvas(temp);
    return false;
  }
  tctx.putImageData(imageData, 0, 0);
  const cropX = Math.max(0, minX - 4);
  const cropY = Math.max(0, minY - 4);
  const cropRight = Math.min(temp.width, maxX + 5);
  const cropBottom = Math.min(temp.height, maxY + 5);
  const cropW = cropRight - cropX;
  const cropH = cropBottom - cropY;
  const cropFit = Math.min(maxW / cropW, maxH / cropH);
  const cropDrawW = Math.max(1, cropW * cropFit);
  const cropDrawH = Math.max(1, cropH * cropFit);
  const cropDx = (pad.width - cropDrawW) / 2;
  const cropDy = (pad.height - cropDrawH) / 2;
  const padCtx = pad.getContext("2d");
  if (!padCtx) {
    freeCanvas(temp);
    throw userError("Trình duyệt không hỗ trợ canvas.");
  }
  padCtx.clearRect(0, 0, pad.width, pad.height);
  padCtx.save();
  padCtx.imageSmoothingEnabled = true;
  padCtx.drawImage(
    temp,
    cropX,
    cropY,
    cropW,
    cropH,
    cropDx,
    cropDy,
    cropDrawW,
    cropDrawH
  );
  padCtx.restore();
  freeCanvas(temp);
  return true;
}

async function handleSignatureFile(file) {
  if (!file || !ctx.ensureIdle()) return;
  ctx.clearError("watermark");
  const kind = core.detectImageKind(file.name, file.type);
  if (!kind) {
    const message = "Ảnh chữ ký phải là PNG, JPG hoặc WebP.";
    ctx.setError("watermark", message);
    ctx.showToast(message, "error");
    return;
  }
  if (file.size > ctx.LIMITS.imageFile) {
    const message = `Ảnh chữ ký quá lớn (${ctx.formatBytes(file.size)}). Tối đa ${ctx.formatBytes(ctx.LIMITS.imageFile)}.`;
    ctx.setError("watermark", message);
    ctx.showToast(message, "error");
    return;
  }
  let url = "";
  try {
    url = URL.createObjectURL(file);
    ctx.trackUrl(url);
    const img = await loadImage(url);
    if (!img.naturalWidth || !img.naturalHeight) throw userError("Ảnh chữ ký không có kích thước hợp lệ.");
    const ok = await normalizeSignatureImage(img);
    ctx.revokeUrl(url);
    url = "";
    if (!ok) {
      const message = "Ảnh chữ ký trống hoặc chỉ có nền trắng. Hãy chọn ảnh có nét ký rõ.";
      ctx.setError("watermark", message);
      ctx.showToast(message, "error");
      return;
    }
    refreshSignatureState(
      `Đã tải ảnh chữ ký “${file.name}” và làm trong suốt nền trắng. Chọn trang áp dụng, vị trí, kích thước.`
    );
    ctx.showToast("Đã nạp ảnh chữ ký. Có thể chọn trang áp dụng và chỉnh vị trí.", "success", 3200);
  } catch (error) {
    if (url) ctx.revokeUrl(url);
    const message = core.toFriendlyError(error).message;
    ctx.setError("watermark", message);
    ctx.showToast(message, "error");
  }
}

function onWatermarkSettingChange(event) {
  const target = event.target;
  if (!target || !target.closest) return;
  if (event.type === "change" && target.name === "watermark-text-position") {
    const angle = $("#watermark-text-angle");
    if (angle) {
      if (target.value === "center") angle.value = "0";
      else if (target.value === "diagonal" && Number(angle.value) === 0) angle.value = "-35";
      else if (target.value === "tile" && Number(angle.value) === 0) angle.value = "-30";
    }
  }
  updateWatermarkLabels();
  if (target.id !== "watermark-name") scheduleWatermarkPreview();
}

function buildTrimmedSignatureCanvas() {
  const pad = getSignaturePad();
  if (!pad) return null;
  const bounds = computeSignatureBounds(pad);
  if (!bounds) return null;
  const padPx = 4;
  const sx = Math.max(0, bounds.x - padPx);
  const sy = Math.max(0, bounds.y - padPx);
  const ex = Math.min(pad.width, bounds.x + bounds.w + padPx);
  const ey = Math.min(pad.height, bounds.y + bounds.h + padPx);
  const sw = Math.max(1, ex - sx);
  const sh = Math.max(1, ey - sy);
  const out = document.createElement("canvas");
  out.width = sw;
  out.height = sh;
  const c = out.getContext("2d");
  if (!c) return null;
  c.clearRect(0, 0, sw, sh);
  c.drawImage(pad, sx, sy, sw, sh, 0, 0, sw, sh);
  return out;
}

async function getSignaturePngAsset() {
  const out = buildTrimmedSignatureCanvas();
  if (!out) return null;
  const width = out.width;
  const height = out.height;
  const blob = await canvasToBlob(out, "image/png");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  freeCanvas(out);
  return { bytes, width, height };
}

async function watermarkPdf(sourceBytes, options, assets, { signal, onProgress } = {}) {
  const lib = getPdfLib();
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  checkAbort(signal);
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");

  let signaturePages = new Set();
  if (options.signature.enabled) {
    signaturePages = resolveSignaturePages(
      options.signature.pagesMode,
      options.signature.custom,
      numPages,
      options.currentPage
    );
  }

  let textPages = new Set();
  if (options.text.enabled) {
    textPages = resolveSignaturePages(
      options.text.pagesMode,
      options.text.custom,
      numPages,
      options.currentPage
    );
    if (!textPages.size) textPages = new Set([1]);
  }

  let textAsset = null;
  if (options.text.enabled) {
    report(onProgress, 4, "Đang vẽ chữ watermark (giữ dấu tiếng Việt)…");
    const png = await renderTextToPng(options.text.value, { color: options.text.color, weight: 700 });
    const embedded = await doc.embedPng(png.bytes);
    textAsset = {
      embedded,
      aspect: png.width / Math.max(1, png.height),
      heightPerFont: png.height / png.fontPx,
    };
  }

  let stampAsset = null;
  if (options.stamp.enabled) {
    if (!assets.stamp) throw userError("Chưa có ảnh dấu PNG.");
    const embedded = await doc.embedPng(toUint8(assets.stamp.bytes));
    stampAsset = {
      embedded,
      aspect: assets.stamp.width / Math.max(1, assets.stamp.height),
    };
  }

  let signatureAsset = null;
  if (options.signature.enabled) {
    if (!assets.signature) throw userError("Chưa có chữ ký.");
    const embedded = await doc.embedPng(toUint8(assets.signature.bytes));
    signatureAsset = {
      embedded,
      aspect: assets.signature.width / Math.max(1, assets.signature.height),
    };
  }

  let quickAsset = null;
  if (options.quick.enabled) {
    report(onProgress, 5, "Đang vẽ dấu nhanh (giữ nguyên dấu tiếng Việt)…");
    const quickLines = getQuickStampLines(options.quick);
    const png = await renderQuickStampPng(quickLines, options.quick.color);
    const embedded = await doc.embedPng(png.bytes);
    quickAsset = {
      embedded,
      aspect: png.aspect || png.width / Math.max(1, png.height),
    };
  }

  const numberCache = new Map();
  const getNumberAsset = async (text) => {
    let entry = numberCache.get(text);
    if (!entry) {
      const png = await renderTextToPng(text, { color: "#1f2937", weight: 700 });
      const embedded = await doc.embedPng(png.bytes);
      entry = {
        embedded,
        aspect: png.width / Math.max(1, png.height),
        heightPerFont: png.height / png.fontPx,
      };
      numberCache.set(text, entry);
    }
    return entry;
  };

  let stampedPages = 0;
  for (let pageIndex = 0; pageIndex < numPages; pageIndex += 1) {
    checkAbort(signal);
    const pageNumber = pageIndex + 1;
    report(onProgress, 6 + (pageIndex / numPages) * 84, `Đang đóng dấu trang ${pageNumber}/${numPages}…`);
    const page = doc.getPage(pageIndex);
    const { width: baseW, height: baseH } = page.getSize();
    const rot = normalizeDegrees(page.getRotation().angle);
    const swapped = rot === 90 || rot === 270;
    const vw = swapped ? baseH : baseW;
    const vh = swapped ? baseW : baseH;
    const geometry = { vw, vh, rot };
    let drew = false;

    if (textAsset && textPages.has(pageNumber)) {
      let drawHeight = textAsset.heightPerFont * options.text.size;
      let drawWidth = drawHeight * textAsset.aspect;
      const aspect = Math.max(0.0001, textAsset.aspect);
      const angleRad = (Math.abs(options.text.angle) * Math.PI) / 180;
      const cosA = Math.cos(angleRad);
      const sinA = Math.sin(angleRad);
      const fitWidth = Math.min(
        (vw * 0.92) / Math.max(0.0001, cosA + sinA / aspect),
        (vh * 0.92) / Math.max(0.0001, sinA + cosA / aspect)
      );
      const maxWidth = Math.min(vw * 1.25, fitWidth);
      if (drawWidth > maxWidth) {
        drawWidth = maxWidth;
        drawHeight = drawWidth / aspect;
      }
      const centers = textWatermarkCenters(options.text.position, vw, vh);
      centers.forEach((center) => {
        drawVisualImage(
          page,
          textAsset.embedded,
          {
            cx: center.cx,
            cy: center.cy,
            width: drawWidth,
            height: drawHeight,
            rotation: options.text.angle,
          },
          geometry,
          options.text.opacity
        );
      });
      drew = true;
    }

    if (stampAsset) {
      const width = vw * (options.stamp.sizePct / 100);
      const height = width / Math.max(0.0001, stampAsset.aspect);
      const pos = placeInGrid(options.stamp.position, vw, vh, width, height, STAMP_MARGIN);
      drawVisualImage(
        page,
        stampAsset.embedded,
        {
          cx: pos.x + width / 2,
          cy: pos.y + height / 2,
          width,
          height,
          rotation: 0,
        },
        geometry,
        options.stamp.opacity
      );
      drew = true;
    }

    if (options.number.enabled) {
      const text = numberTextFor(pageNumber, numPages, options.number);
      if (text) {
        const asset = await getNumberAsset(text);
        const drawHeight = asset.heightPerFont * options.number.size;
        const drawWidth = drawHeight * asset.aspect;
        const pos = placeInGrid(
          options.number.position,
          vw,
          vh,
          drawWidth,
          drawHeight,
          options.number.margin != null ? options.number.margin : NUMBER_MARGIN
        );
        drawVisualImage(
          page,
          asset.embedded,
          {
            cx: pos.x + drawWidth / 2,
            cy: pos.y + drawHeight / 2,
            width: drawWidth,
            height: drawHeight,
            rotation: 0,
          },
          geometry,
          1
        );
        drew = true;
      }
    }

    if (signatureAsset && signaturePages.has(pageNumber)) {
      const width = vw * (options.signature.sizePct / 100);
      const height = width / Math.max(0.0001, signatureAsset.aspect);
      const pos = placeInGrid(options.signature.position, vw, vh, width, height, SIGNATURE_MARGIN);
      drawVisualImage(
        page,
        signatureAsset.embedded,
        {
          cx: pos.x + width / 2,
          cy: pos.y + height / 2,
          width,
          height,
          rotation: 0,
        },
        geometry,
        options.signature.opacity
      );
      drew = true;
    }

    if (quickAsset) {
      const width = vw * (options.quick.sizePct / 100);
      const height = width / Math.max(0.0001, quickAsset.aspect);
      const pos = placeQuickStamp(options.quick, vw, vh, width, height);
      drawVisualImage(
        page,
        quickAsset.embedded,
        {
          cx: pos.x + width / 2,
          cy: pos.y + height / 2,
          width,
          height,
          rotation: 0,
        },
        geometry,
        options.quick.opacity
      );
      drew = true;
    }

    if (drew) stampedPages += 1;
    await yieldToMain();
  }

  applyCreatorMetadata(doc);
  checkAbort(signal);
  report(onProgress, 94, "Đang tạo file PDF…");
  let bytes;
  try {
    bytes = await doc.save();
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: numPages, stampedPages };
}

async function handleWatermarkFile(file) {
  if (!file) return;
  ctx.clearError("watermark");
  ctx.clearError("watermark-load");
  const invalid = pdfValidationMessage(file);
  if (invalid) {
    showLoadError("watermark", invalid);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("watermark", "File đã chọn không đúng định dạng PDF.");
    return;
  }

  const wm = adv.watermark;
  const token = wm.token + 1;
  wm.token = token;
  ctx.clearResult("watermark");
  ctx.hideProgress("watermark");
  disposeWatermarkPdf();
  resetWatermarkControls();
  clearStamp();
  setLoadingView("watermark", `Đang đọc “${file.name}” và chuẩn bị trang xem trước…`);
  updateWatermarkLabels();
  updateWatermarkPageNav();
  ctx.refreshGenerateButtons();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== wm.token) return;
    const handle = await core.loadPdfDocument(bytes);
    if (token !== wm.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw userError("PDF không có trang nào.");
    }
    wm.file = file;
    wm.bytes = bytes;
    wm.handle = handle;
    wm.numPages = handle.doc.numPages;
    wm.currentPage = 1;

    resetWatermarkControls();
    clearStamp();
    const nameInput = $("#watermark-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "dong-dau");
    setDocBar("watermark", file, wm.numPages);
    setWorkspaceView("watermark");
    updateWatermarkLabels();
    updateWatermarkPageNav();
    ctx.refreshGenerateButtons();
    if (file.size >= ctx.LIMITS.warnFile) {
      ctx.showToast(
        `PDF khá lớn (${ctx.formatBytes(file.size)}). Nên xử lý từng trang xem trước để tránh hết bộ nhớ.`,
        "warn"
      );
    }
    await renderWatermarkPage(1);
  } catch (error) {
    if (token !== wm.token) return;
    disposeWatermarkPdf();
    restoreDropzoneView("watermark");
    const message = core.toFriendlyError(error).message;
    showLoadError("watermark", message);
    updateWatermarkLabels();
    updateWatermarkPageNav();
    ctx.refreshGenerateButtons();
  }
}

async function generateWatermark() {
  if (!ctx.ensureIdle()) return;
  const wm = adv.watermark;
  if (!wm.bytes) {
    ctx.showToast("Hãy chọn một file PDF để đóng dấu.", "info");
    return;
  }
  const options = readWatermarkOptions();
  const validation = validateWatermarkOptions(options, wm.numPages, wm.currentPage);
  if (validation) {
    ctx.setError("watermark", validation);
    ctx.showToast(validation, "error");
    return;
  }
  ctx.clearError("watermark");
  const nameInput = $("#watermark-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-dong-dau");
  nameInput.value = base;
  const bytes = wm.bytes;
  const currentPage = wm.currentPage;
  const stampSnapshot = wm.stamp
    ? { bytes: wm.stamp.bytes, width: wm.stamp.width, height: wm.stamp.height }
    : null;

  await ctx.runJob("watermark", async ({ signal, onProgress }) => {
    const assets = { stamp: stampSnapshot, signature: null };
    if (options.signature.enabled) {
      checkAbort(signal);
      const signature = await getSignaturePngAsset();
      if (!signature) throw userError("Chưa có chữ ký để gắn vào PDF.");
      assets.signature = signature;
    }
    const output = await watermarkPdf(
      bytes,
      { ...options, currentPage },
      assets,
      { signal, onProgress }
    );
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    const parts = [];
    if (options.text.enabled) parts.push("watermark chữ (PNG tiếng Việt)");
    if (options.stamp.enabled) parts.push("dấu PNG");
    if (options.number.enabled) parts.push(options.number.skipCover ? "số trang (bỏ bìa)" : "số trang");
    if (options.signature.enabled) parts.push("chữ ký");
    if (options.quick.enabled) parts.push(`dấu “${quickPresetLabel(options.quick.preset)}”`);
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · ${parts.join(" + ")} · ${ctx.formatBytes(blob.size)}${security.signatureSuffix(bytes)}`,
      toast: "Đã gắn watermark / số trang / chữ ký vào PDF!",
    };
  });
}

/* --------------- Mẫu đã lưu (localStorage, chỉ nằm trên trình duyệt này) --------------- */

const SIGN_SAMPLES_KEY = "tnhan-pdf.sign-samples.v1";
const QUICK_SAMPLES_KEY = "tnhan-pdf.quick-samples.v1";
const SAVED_SAMPLE_LIMIT = 5;

// Mọi truy cập localStorage đều bọc try/catch để không lỗi ở chế độ ẩn danh hoặc khi đầy dung lượng.
function readStorageJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch (error) {
    return fallback;
  }
}

function writeStorageJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    return false;
  }
}

function removeStorageKey(key) {
  try {
    window.localStorage.removeItem(key);
  } catch (error) {
    // Bỏ qua khi bộ nhớ trình duyệt bị chặn (ẩn danh / hết dung lượng).
  }
}

function loadSignatureSamples() {
  const list = readStorageJson(SIGN_SAMPLES_KEY, []);
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => item && typeof item.dataUrl === "string" && item.dataUrl.startsWith("data:image/"))
    .slice(0, SAVED_SAMPLE_LIMIT);
}

function saveSignatureSamples(list) {
  const trimmed = list.slice(0, SAVED_SAMPLE_LIMIT);
  if (trimmed.length === 0) {
    removeStorageKey(SIGN_SAMPLES_KEY);
    return true;
  }
  return writeStorageJson(SIGN_SAMPLES_KEY, trimmed);
}

function loadQuickSamples() {
  const list = readStorageJson(QUICK_SAMPLES_KEY, []);
  if (!Array.isArray(list)) return [];
  return list.filter((item) => item && typeof item.preset === "string").slice(0, SAVED_SAMPLE_LIMIT);
}

function saveQuickSamples(list) {
  const trimmed = list.slice(0, SAVED_SAMPLE_LIMIT);
  if (trimmed.length === 0) {
    removeStorageKey(QUICK_SAMPLES_KEY);
    return true;
  }
  return writeStorageJson(QUICK_SAMPLES_KEY, trimmed);
}

// Đọc CSP meta của index.html: chỉ dùng ảnh data: khi img-src cho phép, ngược lại vẽ bằng <canvas>.
function cspAllowsImageData() {
  try {
    const meta = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
    const content = meta ? meta.getAttribute("content") || "" : "";
    const match = content.match(/img-src([^;]*)/i);
    if (!match) return false;
    return /data:/i.test(match[1]);
  } catch (error) {
    return false;
  }
}

function setSampleCount(role, count) {
  setText(`[data-role="${role}"]`, `${count}/${SAVED_SAMPLE_LIMIT}`);
}

function quickColorName(hex) {
  const value = String(hex || "").replace("#", "");
  if (value.length !== 6) return "Khác";
  const r = parseInt(value.slice(0, 2), 16);
  const g = parseInt(value.slice(2, 4), 16);
  const b = parseInt(value.slice(4, 6), 16);
  if ([r, g, b].some((n) => Number.isNaN(n))) return "Khác";
  if (r < 60 && g < 60 && b < 60) return "Đen";
  if (r >= g && r >= b) return "Đỏ";
  if (g >= r && g >= b) return "Xanh";
  return "Khác";
}

function sampleActionButton(text, dataset) {
  const button = ctx.createEl("button", "btn btn-ghost btn-sm", text);
  button.type = "button";
  Object.keys(dataset).forEach((key) => {
    button.dataset[key] = dataset[key];
  });
  return button;
}

function buildSamplePreview(dataUrl) {
  if (cspAllowsImageData()) {
    const img = ctx.createEl("img", "saved-sample-preview", "");
    img.alt = "";
    img.decoding = "async";
    img.src = dataUrl;
    return img;
  }
  const canvas = ctx.createEl("canvas", "saved-sample-preview", "");
  canvas.setAttribute("aria-hidden", "true");
  loadImage(dataUrl)
    .then((img) => {
      const c = canvas.getContext("2d");
      if (!c || !img.naturalWidth || !img.naturalHeight) return;
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      c.clearRect(0, 0, canvas.width, canvas.height);
      c.drawImage(img, 0, 0);
    })
    .catch(() => {
      // Bỏ qua ảnh mẫu lỗi.
    });
  return canvas;
}

function renderSignatureSamples() {
  const samples = loadSignatureSamples();
  const listNode = scope("watermark", '[data-role="sign-samples-list"]');
  const emptyNode = scope("watermark", '[data-role="sign-samples-empty"]');
  setSampleCount("sign-samples-count", samples.length);
  if (!listNode) return;
  listNode.replaceChildren();
  samples.forEach((sample) => {
    const item = ctx.createEl("li", "saved-sample");
    item.appendChild(buildSamplePreview(sample.dataUrl));
    const meta = ctx.createEl("div", "saved-sample-meta");
    meta.appendChild(ctx.createEl("span", "saved-sample-name", sample.name));
    const actions = ctx.createEl("div", "saved-sample-actions");
    actions.appendChild(sampleActionButton("Dùng", { sampleUse: sample.id }));
    actions.appendChild(sampleActionButton("Xóa", { sampleDelete: sample.id }));
    meta.appendChild(actions);
    item.appendChild(meta);
    listNode.appendChild(item);
  });
  listNode.hidden = samples.length === 0;
  if (emptyNode) emptyNode.hidden = samples.length > 0;
}

function renderQuickSamples() {
  const samples = loadQuickSamples();
  const listNode = scope("watermark", '[data-role="quick-samples-list"]');
  const emptyNode = scope("watermark", '[data-role="quick-samples-empty"]');
  setSampleCount("quick-samples-count", samples.length);
  if (!listNode) return;
  listNode.replaceChildren();
  samples.forEach((sample) => {
    const parts = [quickPresetLabel(sample.preset), quickColorName(sample.color)];
    if (sample.ticket) parts.push(sample.ticket);
    if (sample.date) parts.push("kèm ngày");
    const item = ctx.createEl("li", "saved-sample");
    const meta = ctx.createEl("div", "saved-sample-meta");
    meta.appendChild(ctx.createEl("span", "saved-sample-name", parts.join(" · ")));
    const actions = ctx.createEl("div", "saved-sample-actions");
    actions.appendChild(sampleActionButton("Dùng", { sampleUse: sample.id }));
    actions.appendChild(sampleActionButton("Xóa", { sampleDelete: sample.id }));
    meta.appendChild(actions);
    item.appendChild(meta);
    listNode.appendChild(item);
  });
  listNode.hidden = samples.length === 0;
  if (emptyNode) emptyNode.hidden = samples.length > 0;
}

function saveCurrentSignatureSample() {
  if (!ctx.ensureIdle()) return;
  const nameInput = $("#watermark-sign-sample-name");
  const name = nameInput ? String(nameInput.value || "").trim().slice(0, 24) : "";
  if (!name) {
    ctx.showToast("Nhập tên ngắn cho mẫu chữ ký rồi lưu.", "error");
    return;
  }
  const canvas = buildTrimmedSignatureCanvas();
  if (!canvas) {
    ctx.showToast("Chưa có nét chữ ký để lưu. Hãy vẽ hoặc tải ảnh trước.", "error");
    return;
  }
  let dataUrl = "";
  try {
    dataUrl = canvas.toDataURL("image/png");
  } catch (error) {
    dataUrl = "";
  }
  freeCanvas(canvas);
  if (!dataUrl) {
    ctx.showToast("Không mã hóa được mẫu chữ ký.", "error");
    return;
  }
  const samples = loadSignatureSamples();
  if (samples.length >= SAVED_SAMPLE_LIMIT) {
    ctx.showToast(`Chỉ lưu tối đa ${SAVED_SAMPLE_LIMIT} mẫu chữ ký. Hãy xóa bớt một mẫu.`, "error");
    return;
  }
  samples.push({ id: `sig-${Date.now().toString(36)}`, name, dataUrl, ts: Date.now() });
  if (!saveSignatureSamples(samples)) {
    ctx.showToast("Không lưu được mẫu: bộ nhớ trình duyệt đầy hoặc đang ở chế độ ẩn danh.", "error");
    return;
  }
  if (nameInput) nameInput.value = "";
  renderSignatureSamples();
  ctx.showToast(`Đã lưu mẫu chữ ký “${name}”.`, "success");
}

async function applySignatureSample(id) {
  if (!ctx.ensureIdle()) return;
  const sample = loadSignatureSamples().find((item) => item.id === id);
  if (!sample) return;
  const pad = getSignaturePad();
  if (!pad) return;
  const c = pad.getContext("2d");
  if (!c) return;
  let img;
  try {
    img = await loadImage(sample.dataUrl);
  } catch (error) {
    ctx.showToast("Không nạp được mẫu chữ ký đã lưu.", "error");
    return;
  }
  if (!img.naturalWidth || !img.naturalHeight) return;
  const scale = Math.min(pad.width / img.naturalWidth, pad.height / img.naturalHeight, 1);
  const w = Math.max(1, Math.round(img.naturalWidth * scale));
  const h = Math.max(1, Math.round(img.naturalHeight * scale));
  c.clearRect(0, 0, pad.width, pad.height);
  c.drawImage(img, Math.round((pad.width - w) / 2), Math.round((pad.height - h) / 2), w, h);
  refreshSignatureState(`Đã dùng mẫu chữ ký “${sample.name}”. Chọn trang áp dụng, vị trí, kích thước.`);
  ctx.showToast(`Đã điền mẫu chữ ký “${sample.name}”.`, "success");
}

function deleteSignatureSample(id) {
  saveSignatureSamples(loadSignatureSamples().filter((item) => item.id !== id));
  renderSignatureSamples();
}

function currentQuickSampleConfig() {
  const valueOf = (selector, fallback) => {
    const node = $(selector);
    return node ? node.value : fallback;
  };
  const isChecked = (selector, fallback) => {
    const node = $(selector);
    return node ? node.checked : fallback;
  };
  const sizeValue = Number(valueOf("#watermark-quick-size", 28));
  return {
    preset: valueOf("#watermark-quick-preset", "DA_DUYET") || "DA_DUYET",
    color: valueOf("#watermark-quick-color", "#d0342c") || "#d0342c",
    ticket: String(valueOf("#watermark-quick-ticket", "")).trim().slice(0, 40),
    date: isChecked("#watermark-quick-date", true),
    sizePct: clamp(Number.isFinite(sizeValue) ? sizeValue : 28, 14, 60),
  };
}

function saveCurrentQuickSample() {
  if (!ctx.ensureIdle()) return;
  const config = currentQuickSampleConfig();
  const samples = loadQuickSamples();
  const duplicate = samples.some(
    (item) =>
      item.preset === config.preset &&
      item.color === config.color &&
      item.ticket === config.ticket &&
      Boolean(item.date) === config.date &&
      Number(item.sizePct) === config.sizePct
  );
  if (duplicate) {
    ctx.showToast("Cấu hình dấu nhanh này đã có trong danh sách mẫu.", "info");
    return;
  }
  if (samples.length >= SAVED_SAMPLE_LIMIT) {
    ctx.showToast(`Chỉ lưu tối đa ${SAVED_SAMPLE_LIMIT} mẫu dấu nhanh. Hãy xóa bớt một mẫu.`, "error");
    return;
  }
  samples.push({ id: `qk-${Date.now().toString(36)}`, ...config, ts: Date.now() });
  if (!saveQuickSamples(samples)) {
    ctx.showToast("Không lưu được mẫu: bộ nhớ trình duyệt đầy hoặc đang ở chế độ ẩn danh.", "error");
    return;
  }
  renderQuickSamples();
  ctx.showToast("Đã lưu mẫu dấu nhanh.", "success");
}

function applyQuickSample(id) {
  const sample = loadQuickSamples().find((item) => item.id === id);
  if (!sample) return;
  const setNodeValue = (selector, value) => {
    const node = $(selector);
    if (node) node.value = value;
  };
  setNodeValue("#watermark-quick-preset", sample.preset);
  setNodeValue("#watermark-quick-color", sample.color || "#d0342c");
  setNodeValue("#watermark-quick-ticket", sample.ticket || "");
  setNodeValue("#watermark-quick-size", String(sample.sizePct || 28));
  const dateNode = $("#watermark-quick-date");
  if (dateNode) dateNode.checked = Boolean(sample.date);
  const enabled = $("#watermark-quick-enabled");
  if (enabled) enabled.checked = true;
  updateWatermarkLabels();
  ctx.refreshGenerateButtons();
  scheduleWatermarkPreview();
  ctx.showToast(`Đã điền mẫu dấu “${quickPresetLabel(sample.preset)}”.`, "success");
}

function deleteQuickSample(id) {
  saveQuickSamples(loadQuickSamples().filter((item) => item.id !== id));
  renderQuickSamples();
}

function clearAllSavedSamples() {
  removeStorageKey(SIGN_SAMPLES_KEY);
  removeStorageKey(QUICK_SAMPLES_KEY);
  renderSignatureSamples();
  renderQuickSamples();
  ctx.showToast("Đã xóa tất cả mẫu đã lưu trên trình duyệt này.", "success");
}

function handleSampleListClick(event, onUse, onDelete) {
  const target = event.target;
  if (!target || !target.closest) return;
  const useButton = target.closest("[data-sample-use]");
  if (useButton) {
    onUse(useButton.dataset.sampleUse);
    return;
  }
  const deleteButton = target.closest("[data-sample-delete]");
  if (deleteButton) onDelete(deleteButton.dataset.sampleDelete);
}

function initWatermark() {
  const input = $("#watermark-input");
  ctx.bindDropzone("watermark", input, (files) => handleWatermarkFile(files[0]));

  const replaceButton = scope("watermark", '[data-action="watermark-replace"]');
  if (replaceButton) {
    replaceButton.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }

  const prevButton = scope("watermark", '[data-action="watermark-prev"]');
  const nextButton = scope("watermark", '[data-action="watermark-next"]');
  if (prevButton) prevButton.addEventListener("click", () => changeWatermarkPage(-1));
  if (nextButton) nextButton.addEventListener("click", () => changeWatermarkPage(1));

  const settings = $("#watermark-settings");
  if (settings) {
    settings.addEventListener("input", onWatermarkSettingChange);
    settings.addEventListener("change", onWatermarkSettingChange);
  }

  const textPreset = $("#watermark-text-preset");
  const textInput = $("#watermark-text");
  if (textPreset && textInput) {
    textPreset.addEventListener("change", () => {
      const preset = TEXT_PRESETS[textPreset.value];
      if (preset) {
        textInput.value = preset;
        onWatermarkSettingChange();
      }
    });
    textInput.addEventListener("input", () => {
      if (textPreset.value && textInput.value !== TEXT_PRESETS[textPreset.value]) {
        textPreset.value = "";
      }
    });
  }

  const stampPick = scope("watermark", '[data-action="watermark-stamp-pick"]');
  const stampInput = $("#watermark-stamp-input");
  if (stampPick && stampInput) {
    stampPick.addEventListener("click", () => {
      if (ctx.ensureIdle()) stampInput.click();
    });
    stampInput.addEventListener("change", () => {
      const files = Array.from(stampInput.files || []);
      stampInput.value = "";
      if (files.length) handleStampFile(files[0]);
    });
  }
  const stampClear = scope("watermark", '[data-action="watermark-stamp-clear"]');
  if (stampClear) stampClear.addEventListener("click", clearStamp);

  const signPick = scope("watermark", '[data-action="watermark-sign-pick"]');
  const signInput = $("#watermark-sign-input");
  if (signPick && signInput) {
    signPick.addEventListener("click", () => {
      if (ctx.ensureIdle()) signInput.click();
    });
    signInput.addEventListener("change", () => {
      const files = Array.from(signInput.files || []);
      signInput.value = "";
      if (files.length) handleSignatureFile(files[0]);
    });
  }
  const signClear = scope("watermark", '[data-action="watermark-sign-clear"]');
  if (signClear) signClear.addEventListener("click", clearSignature);

  const signSampleSave = scope("watermark", '[data-action="watermark-sign-sample-save"]');
  if (signSampleSave) signSampleSave.addEventListener("click", saveCurrentSignatureSample);
  const quickSampleSave = scope("watermark", '[data-action="watermark-quick-sample-save"]');
  if (quickSampleSave) quickSampleSave.addEventListener("click", saveCurrentQuickSample);
  const samplesClearAll = scope("watermark", '[data-action="watermark-samples-clear-all"]');
  if (samplesClearAll) samplesClearAll.addEventListener("click", clearAllSavedSamples);

  const signSamplesList = scope("watermark", '[data-role="sign-samples-list"]');
  if (signSamplesList) {
    signSamplesList.addEventListener("click", (event) =>
      handleSampleListClick(event, applySignatureSample, deleteSignatureSample)
    );
  }
  const quickSamplesList = scope("watermark", '[data-role="quick-samples-list"]');
  if (quickSamplesList) {
    quickSamplesList.addEventListener("click", (event) =>
      handleSampleListClick(event, applyQuickSample, deleteQuickSample)
    );
  }

  initSignaturePad();
  initQuickDrag();

  const generateButton = scope("watermark", '[data-action="generate"][data-tool="watermark"]');
  if (generateButton) generateButton.addEventListener("click", generateWatermark);

  resetWatermarkControls();
  updateWatermarkLabels();
  updateWatermarkPageNav();
  renderSignatureSamples();
  renderQuickSamples();
  initBatch("watermark");
}

/* -------------------------- 7. RASTER REDACT -------------------------- */

function resetRedactControls() {
  const nameInput = $("#redact-name");
  if (nameInput) nameInput.value = "tai-lieu-da-che";
}

function redactRegionCount() {
  let total = 0;
  adv.redact.regions.forEach((list) => {
    total += list.length;
  });
  return total;
}

function redactPageRegions(pageNumber) {
  return adv.redact.regions.get(pageNumber) || [];
}

function clearRedactCanvases() {
  const wrap = $("#redact-preview-wrap");
  const stage = $("#redact-stage");
  const base = $("#redact-base-canvas");
  const overlay = $("#redact-overlay-canvas");
  if (base) {
    base.width = 0;
    base.height = 0;
  }
  if (overlay) {
    overlay.width = 0;
    overlay.height = 0;
  }
  if (stage) stage.hidden = true;
  if (wrap) {
    const placeholder = wrap.querySelector('[data-role="redact-preview-loading"]');
    if (placeholder) {
      placeholder.hidden = false;
      placeholder.textContent = "Đang tải trang xem trước…";
    }
  }
}

function disposeRedactPdf() {
  const rd = adv.redact;
  const handle = rd.handle;
  rd.handle = null;
  rd.file = null;
  rd.bytes = null;
  rd.numPages = 0;
  rd.currentPage = 1;
  rd.previewSeq += 1;
  rd.drawing = null;
  rd.regions.clear();
  clearRedactCanvases();
  if (handle) core.destroyPdfDocument(handle);
}

function updateRedactPageNav() {
  const rd = adv.redact;
  setText('#panel-redact [data-role="redact-page-label"]', `Trang ${rd.currentPage} / ${Math.max(1, rd.numPages)}`);
  const prev = scope("redact", '[data-action="redact-prev"]');
  const next = scope("redact", '[data-action="redact-next"]');
  if (prev) prev.disabled = !rd.handle || rd.currentPage <= 1;
  if (next) next.disabled = !rd.handle || rd.currentPage >= rd.numPages;
}

function updateRedactUi() {
  const rd = adv.redact;
  const total = redactRegionCount();
  const currentRegions = redactPageRegions(rd.currentPage);
  let pagesWithRegions = 0;
  rd.regions.forEach((list) => {
    if (list.length) pagesWithRegions += 1;
  });
  const regionSummary = scope("redact", '[data-role="redact-region-summary"]');
  if (regionSummary) {
    regionSummary.textContent =
      total === 0
        ? "Chưa có vùng che nào."
        : `Trang ${rd.currentPage}: ${currentRegions.length} vùng · Tổng ${total} vùng trên ${pagesWithRegions} trang.`;
  }
  const undoButton = scope("redact", '[data-action="redact-undo"]');
  const clearButton = scope("redact", '[data-action="redact-clear"]');
  if (undoButton) undoButton.disabled = currentRegions.length === 0;
  if (clearButton) clearButton.disabled = total === 0;

  const summary = scope("redact", '[data-role="redact-summary"]');
  if (summary) {
    summary.textContent = rd.bytes
      ? `${rd.numPages} trang · ${total} vùng che · xuất dạng ảnh raster${
          total === 0 ? " · hãy khoanh ít nhất 1 vùng" : ""
        }.`
      : "Chưa có PDF nào được chọn.";
  }
  updateRedactPageNav();
  ctx.refreshGenerateButtons();
}

function redrawRedactOverlay(draft) {
  const overlay = $("#redact-overlay-canvas");
  if (!overlay) return;
  const c = overlay.getContext("2d");
  if (!c) return;
  const width = overlay.width;
  const height = overlay.height;
  if (!width || !height) return;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, width, height);
  c.fillStyle = "#000000";
  const regions = redactPageRegions(adv.redact.currentPage);
  regions.forEach((region) => {
    c.fillRect(
      Math.round(region.x * width),
      Math.round(region.y * height),
      Math.max(1, Math.round(region.w * width)),
      Math.max(1, Math.round(region.h * height))
    );
  });
  const active = draft || adv.redact.drawing;
  if (active && active.start && active.current) {
    const x = Math.min(active.start.x, active.current.x);
    const y = Math.min(active.start.y, active.current.y);
    const w = Math.abs(active.current.x - active.start.x);
    const h = Math.abs(active.current.y - active.start.y);
    c.save();
    c.globalAlpha = 0.72;
    c.fillStyle = "#000000";
    c.fillRect(
      Math.round(x * width),
      Math.round(y * height),
      Math.max(1, Math.round(w * width)),
      Math.max(1, Math.round(h * height))
    );
    c.restore();
  }
}

function redactPointerPoint(event) {
  const overlay = $("#redact-overlay-canvas");
  const rect = overlay.getBoundingClientRect();
  const x = rect.width > 0 ? clamp((event.clientX - rect.left) / rect.width, 0, 1) : 0;
  const y = rect.height > 0 ? clamp((event.clientY - rect.top) / rect.height, 0, 1) : 0;
  return { x, y };
}

function initRedactOverlay() {
  const overlay = $("#redact-overlay-canvas");
  if (!overlay) return;
  const rd = adv.redact;

  overlay.addEventListener("pointerdown", (event) => {
    if (!ctx.ensureIdle()) return;
    if (!overlay.width || !overlay.height) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    event.preventDefault();
    const point = redactPointerPoint(event);
    rd.drawing = { start: point, current: point };
    try {
      overlay.setPointerCapture(event.pointerId);
    } catch (error) {
      // Pointer capture is best-effort.
    }
    redrawRedactOverlay();
  });

  overlay.addEventListener("pointermove", (event) => {
    if (!rd.drawing) return;
    event.preventDefault();
    rd.drawing.current = redactPointerPoint(event);
    redrawRedactOverlay();
  });

  const finish = (event) => {
    if (!rd.drawing) return;
    if (event && event.pointerId !== undefined) {
      try {
        overlay.releasePointerCapture(event.pointerId);
      } catch (error) {
        // Ignore release errors.
      }
    }
    const draft = rd.drawing;
    rd.drawing = null;
    const x = Math.min(draft.start.x, draft.current.x);
    const y = Math.min(draft.start.y, draft.current.y);
    const w = Math.abs(draft.current.x - draft.start.x);
    const h = Math.abs(draft.current.y - draft.start.y);
    if (w < 0.008 || h < 0.008) {
      redrawRedactOverlay();
      return;
    }
    const list = rd.regions.get(rd.currentPage) || [];
    list.push({ x, y, w, h });
    rd.regions.set(rd.currentPage, list);
    ctx.clearResult("redact");
    redrawRedactOverlay();
    updateRedactUi();
  };
  overlay.addEventListener("pointerup", finish);
  overlay.addEventListener("pointercancel", finish);
}

async function renderRedactPage(pageNumber) {
  const rd = adv.redact;
  if (!rd.handle) return;
  const token = rd.token;
  const seq = rd.previewSeq + 1;
  rd.previewSeq = seq;
  const stage = $("#redact-stage");
  const placeholder = scope("redact", '[data-role="redact-preview-loading"]');
  const baseCanvas = $("#redact-base-canvas");
  const overlay = $("#redact-overlay-canvas");
  if (stage) stage.hidden = true;
  if (placeholder) {
    placeholder.hidden = false;
    placeholder.textContent = `Đang tải trang ${pageNumber}…`;
  }
  updateRedactPageNav();
  try {
    const info = await core.getPdfPageInfo(rd.handle.doc, pageNumber);
    const canvas = await core.renderPdfPageToCanvas(rd.handle.doc, pageNumber, {
      maxWidth: 520,
      maxHeight: 680,
      scaleCap: 1.3,
    });
    if (token !== rd.token || seq !== rd.previewSeq || !rd.handle) {
      freeCanvas(canvas);
      return;
    }
    if (baseCanvas) {
      baseCanvas.width = canvas.width;
      baseCanvas.height = canvas.height;
      const c = baseCanvas.getContext("2d");
      if (c) {
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
        c.drawImage(canvas, 0, 0);
      }
    }
    freeCanvas(canvas);
    if (overlay) {
      overlay.width = baseCanvas ? baseCanvas.width : 1;
      overlay.height = baseCanvas ? baseCanvas.height : 1;
    }
    if (placeholder) placeholder.hidden = true;
    if (stage) stage.hidden = false;
    updateRedactUi();
    redrawRedactOverlay();
  } catch (error) {
    if (token === rd.token && seq === rd.previewSeq) {
      if (stage) stage.hidden = true;
      if (placeholder) {
        placeholder.hidden = false;
        placeholder.textContent = "Không xem trước được trang này";
      }
    }
  }
}

async function changeRedactPage(delta) {
  if (!ctx.ensureIdle()) return;
  const rd = adv.redact;
  if (!rd.handle) return;
  const next = clamp(rd.currentPage + delta, 1, rd.numPages);
  if (next === rd.currentPage) return;
  rd.currentPage = next;
  updateRedactUi();
  await renderRedactPage(next);
}

function undoRedactRegion() {
  if (!ctx.ensureIdle()) return;
  const rd = adv.redact;
  const list = rd.regions.get(rd.currentPage) || [];
  if (!list.length) return;
  list.pop();
  if (!list.length) rd.regions.delete(rd.currentPage);
  ctx.clearResult("redact");
  redrawRedactOverlay();
  updateRedactUi();
}

function clearRedactRegions() {
  if (!ctx.ensureIdle()) return;
  const rd = adv.redact;
  rd.regions.clear();
  ctx.clearResult("redact");
  redrawRedactOverlay();
  updateRedactUi();
}

async function rasterizeRedactPdf(sourceBytes, regionsByPage, { signal, onProgress } = {}) {
  const lib = getPdfLib();
  const mobile = core.isLikelyMobile();
  const maxPixels = mobile ? 12_000_000 : 24_000_000;
  const maxSide = mobile ? 5200 : 8192;
  let handle = null;
  try {
    report(onProgress, 2, "Đang đọc PDF…");
    handle = await core.loadPdfDocument(sourceBytes);
    checkAbort(signal);
    const pdfDoc = handle.doc;
    const numPages = pdfDoc.numPages;
    if (!numPages) throw userError("PDF không có trang nào.");
    const outputDoc = await lib.PDFDocument.create();
    applyCreatorMetadata(outputDoc);
    const density = 2;

    for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
      checkAbort(signal);
      report(
        onProgress,
        2 + ((pageNumber - 1) / numPages) * 86,
        `Đang raster hóa trang ${pageNumber}/${numPages}…`
      );
      const info = await core.getPdfPageInfo(pdfDoc, pageNumber);
      const baseScale = density;
      const desiredWidth = info.width * baseScale;
      const desiredHeight = info.height * baseScale;
      const factor = Math.min(
        1,
        Math.sqrt(maxPixels / Math.max(1, desiredWidth * desiredHeight)),
        maxSide / Math.max(1, desiredWidth),
        maxSide / Math.max(1, desiredHeight)
      );
      const targetScale = baseScale * factor;
      let canvas = null;
      try {
        canvas = await core.renderPdfPageToCanvas(pdfDoc, pageNumber, {
          maxWidth: Math.max(1, info.width * targetScale),
          maxHeight: Math.max(1, info.height * targetScale),
          scaleCap: targetScale,
        });
        const c = canvas.getContext("2d");
        if (!c) throw userError("Không lấy được ngữ cảnh canvas.");
        const regions = regionsByPage.get(pageNumber) || [];
        c.save();
        c.fillStyle = "#000000";
        regions.forEach((region) => {
          c.fillRect(
            Math.floor(region.x * canvas.width),
            Math.floor(region.y * canvas.height),
            Math.ceil(region.w * canvas.width),
            Math.ceil(region.h * canvas.height)
          );
        });
        c.restore();
        checkAbort(signal);
        const jpegBlob = await canvasToBlob(canvas, "image/jpeg", 0.92);
        checkAbort(signal);
        const imageBytes = new Uint8Array(await jpegBlob.arrayBuffer());
        const embedded = await outputDoc.embedJpg(imageBytes);
        const page = outputDoc.addPage([info.width, info.height]);
        page.drawImage(embedded, { x: 0, y: 0, width: info.width, height: info.height });
      } finally {
        if (canvas) freeCanvas(canvas);
      }
      report(onProgress, 2 + (pageNumber / numPages) * 86, `Đã xử lý ${pageNumber}/${numPages} trang`);
      await yieldToMain();
    }

    checkAbort(signal);
    report(onProgress, 94, "Đang tạo file PDF ảnh…");
    let bytes;
    try {
      bytes = await outputDoc.save();
    } catch (error) {
      throw userError(core.toFriendlyError(error).message);
    }
    report(onProgress, 100, "Hoàn tất");
    return { bytes, pageCount: numPages };
  } catch (error) {
    if (error && (error.name === "AbortError" || error.name === "UserFacingError")) throw error;
    throw core.toFriendlyError(error);
  } finally {
    if (handle) await core.destroyPdfDocument(handle);
  }
}

async function handleRedactFile(file) {
  if (!file) return;
  ctx.clearError("redact");
  ctx.clearError("redact-load");
  const invalid = pdfValidationMessage(file);
  if (invalid) {
    showLoadError("redact", invalid);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("redact", "File đã chọn không đúng định dạng PDF.");
    return;
  }

  const rd = adv.redact;
  const token = rd.token + 1;
  rd.token = token;
  ctx.clearResult("redact");
  ctx.hideProgress("redact");
  disposeRedactPdf();
  resetRedactControls();
  setLoadingView("redact", `Đang đọc “${file.name}” và chuẩn bị trang xem trước…`);
  updateRedactUi();
  ctx.refreshGenerateButtons();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== rd.token) return;
    const handle = await core.loadPdfDocument(bytes);
    if (token !== rd.token) {
      await core.destroyPdfDocument(handle);
      return;
    }
    if (!handle.doc.numPages) {
      await core.destroyPdfDocument(handle);
      throw userError("PDF không có trang nào.");
    }
    rd.file = file;
    rd.bytes = bytes;
    rd.handle = handle;
    rd.numPages = handle.doc.numPages;
    rd.currentPage = 1;
    rd.regions.clear();

    resetRedactControls();
    const nameInput = $("#redact-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "da-che");
    setDocBar("redact", file, rd.numPages);
    setWorkspaceView("redact");
    updateRedactUi();
    ctx.refreshGenerateButtons();
    if (file.size >= ctx.LIMITS.warnFile) {
      ctx.showToast(
        `PDF khá lớn (${ctx.formatBytes(file.size)}). Xuất dạng ảnh raster sẽ dùng nhiều RAM hơn; nên xử lý từng file.`,
        "warn"
      );
    }
    await renderRedactPage(1);
  } catch (error) {
    if (token !== rd.token) return;
    disposeRedactPdf();
    restoreDropzoneView("redact");
    const message = core.toFriendlyError(error).message;
    showLoadError("redact", message);
    updateRedactUi();
    ctx.refreshGenerateButtons();
  }
}

async function generateRedact() {
  if (!ctx.ensureIdle()) return;
  const rd = adv.redact;
  if (!rd.bytes) {
    ctx.showToast("Hãy chọn một file PDF để che thông tin.", "info");
    return;
  }
  const total = redactRegionCount();
  if (!total) {
    ctx.showToast("Hãy khoanh ít nhất một vùng đen cần che trên trang xem trước.", "info");
    return;
  }
  const nameInput = $("#redact-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-da-che");
  nameInput.value = base;
  const bytes = rd.bytes;
  const regionsCopy = new Map();
  rd.regions.forEach((list, pageNumber) => {
    if (list.length) regionsCopy.set(pageNumber, list.map((region) => ({ ...region })));
  });

  await ctx.runJob("redact", async ({ signal, onProgress }) => {
    const output = await rasterizeRedactPdf(bytes, regionsCopy, { signal, onProgress });
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    return {
      blob,
      filename: `${base}.pdf`,
      meta: `${output.pageCount} trang · ${total} vùng che · xuất dạng ảnh raster (đã xóa lớp chữ ẩn) · ${ctx.formatBytes(blob.size)}${security.signatureSuffix(bytes)}`,
      toast: "Đã che thông tin và xuất PDF dạng ảnh an toàn!",
    };
  });
}

function initRedact() {
  const input = $("#redact-input");
  ctx.bindDropzone("redact", input, (files) => handleRedactFile(files[0]));

  const replaceButton = scope("redact", '[data-action="redact-replace"]');
  if (replaceButton) {
    replaceButton.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }
  const prevButton = scope("redact", '[data-action="redact-prev"]');
  const nextButton = scope("redact", '[data-action="redact-next"]');
  if (prevButton) prevButton.addEventListener("click", () => changeRedactPage(-1));
  if (nextButton) nextButton.addEventListener("click", () => changeRedactPage(1));

  const undoButton = scope("redact", '[data-action="redact-undo"]');
  const clearButton = scope("redact", '[data-action="redact-clear"]');
  if (undoButton) undoButton.addEventListener("click", undoRedactRegion);
  if (clearButton) clearButton.addEventListener("click", clearRedactRegions);

  const generateButton = scope("redact", '[data-action="generate"][data-tool="redact"]');
  if (generateButton) generateButton.addEventListener("click", generateRedact);

  initRedactOverlay();
  resetRedactControls();
  updateRedactUi();
}

/* ------------------- 8. METADATA & FLATTEN FORM ------------------- */

function resetMetaControls() {
  ["#meta-title", "#meta-author", "#meta-subject", "#meta-keywords"].forEach((selector) => {
    const node = $(selector);
    if (node) node.value = "";
  });
  const nameInput = $("#meta-name");
  if (nameInput) nameInput.value = "tai-lieu-metadata";
}

function updateMetaSummary() {
  const mt = adv.meta;
  const summary = scope("meta", '[data-role="meta-summary"]');
  if (!summary) return;
  if (!mt.bytes) {
    summary.textContent = "Chưa có PDF nào được chọn.";
    return;
  }
  const formPart = mt.formError
    ? "không đọc được biểu mẫu"
    : mt.fields.length
      ? `${mt.fields.length} ô biểu mẫu`
      : "không có ô biểu mẫu";
  summary.textContent = `${mt.numPages} trang · ${formPart} · để trống trường nào sẽ xóa metadata trường đó khi xuất.`;
}

function fmtMetaDate(value) {
  if (!value) return "—";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  try {
    return date.toLocaleString("vi-VN", { hour12: false });
  } catch (error) {
    return date.toISOString();
  }
}

function metaSignatureSuspected() {
  const mt = adv.meta;
  const byteHit = Boolean(mt.scan && mt.scan.signature && mt.scan.signature.suspected);
  const structHit = Boolean(
    mt.sigStruct && (mt.sigStruct.sigFields > 0 || mt.sigStruct.perms)
  );
  return byteHit || structHit;
}

function clearMetaDisplay() {
  updateMetaSummary();
  setText('#panel-meta [data-role="meta-current-title"]', "—");
  setText('#panel-meta [data-role="meta-current-author"]', "—");
  setText('#panel-meta [data-role="meta-current-subject"]', "—");
  setText('#panel-meta [data-role="meta-current-keywords"]', "—");
  setText('#panel-meta [data-role="meta-pages"]', "—");
  setText('#panel-meta [data-role="meta-creator"]', "—");
  setText('#panel-meta [data-role="meta-producer"]', "—");
  setText('#panel-meta [data-role="meta-current-created"]', "—");
  setText('#panel-meta [data-role="meta-current-modified"]', "—");
  setText('#panel-meta [data-role="meta-current-xmp"]', "—");
  setText('#panel-meta [data-role="meta-current-sig"]', "—");
  setText('#panel-meta [data-role="meta-fields-count"]', "—");
  const banner = scope("meta", '[data-role="meta-sig-banner"]');
  if (banner) banner.hidden = true;
  setText('#panel-meta [data-role="meta-security-summary"]', "Chưa quét.");
  const secList = scope("meta", '[data-role="meta-security-list"]');
  if (secList) {
    secList.replaceChildren();
    secList.hidden = true;
  }
  const stripBox = $("#meta-strip-active");
  if (stripBox) stripBox.checked = false;
  const list = scope("meta", '[data-role="meta-field-list"]');
  if (list) {
    list.replaceChildren();
    list.hidden = true;
  }
  setText(
    '#panel-meta [data-role="meta-form-note"]',
    "Làm phẳng các ô AcroForm để chúng nằm cố định trên trang và không còn chỉnh sửa được."
  );
}

function disposeMetaContent() {
  const mt = adv.meta;
  mt.file = null;
  mt.bytes = null;
  mt.numPages = 0;
  mt.meta = null;
  mt.fields = [];
  mt.formError = "";
  mt.scan = null;
  mt.sigStruct = null;
  mt.hasXmp = false;
  mt.dates = { created: null, modified: null };
  clearMetaDisplay();
}

function populateMetaDisplay() {
  const mt = adv.meta;
  const meta = mt.meta || {};
  const valueOrDash = (value) => (value == null || String(value).length === 0 ? "—" : String(value));
  setText('#panel-meta [data-role="meta-current-title"]', valueOrDash(meta.title));
  setText('#panel-meta [data-role="meta-current-author"]', valueOrDash(meta.author));
  setText('#panel-meta [data-role="meta-current-subject"]', valueOrDash(meta.subject));
  setText('#panel-meta [data-role="meta-current-keywords"]', valueOrDash(meta.keywords));
  setText('#panel-meta [data-role="meta-pages"]', `${mt.numPages} trang`);
  setText('#panel-meta [data-role="meta-creator"]', valueOrDash(meta.creator));
  setText('#panel-meta [data-role="meta-producer"]', valueOrDash(meta.producer));
  setText('#panel-meta [data-role="meta-current-created"]', fmtMetaDate(mt.dates.created));
  setText('#panel-meta [data-role="meta-current-modified"]', fmtMetaDate(mt.dates.modified));
  setText('#panel-meta [data-role="meta-current-xmp"]', mt.hasXmp ? "Có" : "Không");
  setText(
    '#panel-meta [data-role="meta-current-sig"]',
    metaSignatureSuspected() ? "Có dấu hiệu" : "Không phát hiện"
  );
  setText(
    '#panel-meta [data-role="meta-fields-count"]',
    mt.formError ? "Không đọc được" : `${mt.fields.length} ô`
  );
  const list = scope("meta", '[data-role="meta-field-list"]');
  if (list) {
    list.replaceChildren();
    mt.fields.forEach((name) => {
      list.appendChild(ctx.createEl("li", "", name));
    });
    list.hidden = mt.fields.length === 0;
  }
  const formNote = scope("meta", '[data-role="meta-form-note"]');
  if (formNote) {
    if (mt.formError) {
      formNote.textContent = `Không đọc được biểu mẫu AcroForm: ${mt.formError}`;
    } else if (mt.fields.length) {
      formNote.textContent = `Tìm thấy ${mt.fields.length} ô biểu mẫu AcroForm. Bấm nút để làm phẳng và xuất PDF.`;
    } else {
      formNote.textContent = "PDF này không có ô biểu mẫu AcroForm. Nút làm phẳng sẽ báo lỗi gọn nếu bấm.";
    }
  }

  const banner = scope("meta", '[data-role="meta-sig-banner"]');
  if (banner) banner.hidden = !metaSignatureSuspected();

  const secSummary = scope("meta", '[data-role="meta-security-summary"]');
  const secList = scope("meta", '[data-role="meta-security-list"]');
  if (secList) {
    secList.replaceChildren();
    const items = mt.scan && Array.isArray(mt.scan.active) ? mt.scan.active : [];
    items.forEach((item) => {
      secList.appendChild(ctx.createEl("li", "", `${item.label}: ${item.count}`));
    });
    secList.hidden = items.length === 0;
    if (secSummary) {
      secSummary.textContent = items.length
        ? `Phát hiện ${items.length} loại thành phần tự động đáng chú ý (chỉ báo nhanh, không thực thi).`
        : "Không phát hiện /JavaScript, /JS, /OpenAction, /AA, /Launch hay /EmbeddedFile ngoài vùng stream.";
    }
  }
  updateMetaSummary();
}

function readMetadataValues() {
  const valueOf = (selector) => {
    const node = $(selector);
    return node ? node.value.trim() : "";
  };
  return {
    title: valueOf("#meta-title"),
    author: valueOf("#meta-author"),
    subject: valueOf("#meta-subject"),
    keywords: valueOf("#meta-keywords"),
  };
}

function applyMetadataValues(doc, values) {
  const lib = getPdfLib();
  const fields = [
    ["Title", "setTitle", values.title],
    ["Author", "setAuthor", values.author],
    ["Subject", "setSubject", values.subject],
    ["Keywords", "setKeywords", values.keywords],
  ];
  let infoDict = null;
  try {
    infoDict = doc.getInfoDict();
  } catch (error) {
    infoDict = null;
  }
  fields.forEach(([key, setter, value]) => {
    const set = doc[setter] ? doc[setter].bind(doc) : null;
    if (value) {
      if (!set) throw userError(`Không ghi được trường ${key}.`);
      if (key === "Keywords") {
        const list = value
          .split(/[,;]+/)
          .map((part) => part.trim())
          .filter(Boolean);
        set(list.length ? list : [value]);
      } else {
        set(value);
      }
      return;
    }
    let deleted = false;
    if (infoDict) {
      try {
        const name = lib.PDFName.of(key);
        if (infoDict.has(name)) {
          infoDict.delete(name);
          deleted = true;
        } else {
          deleted = true;
        }
      } catch (error) {
        deleted = false;
      }
    }
    if (!deleted && set) {
      try {
        set("");
      } catch (error) {
        // Best-effort fallback for PDFs with an unusual Info dictionary.
      }
    }
  });
}

async function writeMetadataPdf(sourceBytes, values, options, { signal, onProgress } = {}) {
  const lib = getPdfLib();
  let doc;
  try {
    doc = await lib.PDFDocument.load(toUint8(sourceBytes));
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  checkAbort(signal);
  const numPages = doc.getPageCount();
  if (!numPages) throw userError("PDF không có trang nào.");

  let infoRemoved = 0;
  let stripped = null;
  try {
    if (options.clean) {
      report(onProgress, 30, "Đang xóa toàn bộ metadata & XMP…");
      infoRemoved = security.clearAllMetadata(doc, lib);
    } else {
      applyMetadataValues(doc, values);
    }
  } catch (error) {
    if (error && error.name === "UserFacingError") throw error;
    throw userError(`Không ghi được metadata: ${core.toFriendlyError(error).message}`);
  }

  if (options.stripActive) {
    report(onProgress, 40, "Đang loại bỏ JS/OpenAction…");
    stripped = security.stripActiveContent(doc, lib);
  }

  let flattenedFields = 0;
  if (options.flatten) {
    report(onProgress, 35, "Đang làm phẳng biểu mẫu AcroForm…");
    let form;
    try {
      form = doc.getForm();
    } catch (error) {
      throw userError(
        `Không đọc được biểu mẫu AcroForm: ${core.toFriendlyError(error).message}`
      );
    }
    let fields = [];
    try {
      fields = form.getFields();
    } catch (error) {
      throw userError(
        `Không đọc được biểu mẫu AcroForm: ${core.toFriendlyError(error).message}`
      );
    }
    if (!fields.length) {
      throw userError("PDF này không có ô biểu mẫu AcroForm để làm phẳng.");
    }
    try {
      form.flatten({ updateFieldAppearances: true });
      flattenedFields = fields.length;
    } catch (error) {
      throw userError(
        `Không làm phẳng được biểu mẫu: ${core.toFriendlyError(error).message}`
      );
    }
  }

  checkAbort(signal);
  report(onProgress, 78, "Đang tạo file PDF…");
  let bytes;
  try {
    bytes = await doc.save();
  } catch (error) {
    throw userError(core.toFriendlyError(error).message);
  }
  report(onProgress, 100, "Hoàn tất");
  return { bytes, pageCount: numPages, flattenedFields, infoRemoved, stripped };
}

async function generateMeta(mode) {
  if (!ctx.ensureIdle()) return;
  const mt = adv.meta;
  if (!mt.bytes) {
    ctx.showToast("Hãy chọn một file PDF để xử lý metadata.", "info");
    return;
  }
  ctx.clearError("meta");
  const values = readMetadataValues();
  const nameInput = $("#meta-name");
  const base = core.sanitizeBaseName(nameInput.value, "tai-lieu-metadata");
  nameInput.value = base;
  const bytes = mt.bytes;
  const flatten = mode === "flatten";
  const clean = mode === "clean";
  const stripActive = Boolean($("#meta-strip-active") && $("#meta-strip-active").checked);
  const signed = metaSignatureSuspected();
  const sigNote = signed
    ? " · có dấu hiệu chữ ký số — bản sao có thể làm mất hiệu lực"
    : "";
  const cleanBase = clean
    ? `${core.sanitizeBaseName(ctx.removeExtension((mt.file && mt.file.name) || "tai-lieu"), "tai-lieu")}-sach-metadata`
    : base;

  await ctx.runJob("meta", async ({ signal, onProgress }) => {
    const output = await writeMetadataPdf(
      bytes,
      values,
      { flatten, clean, stripActive },
      { signal, onProgress }
    );
    const blob = new Blob([output.bytes], { type: PDF_MIME });
    const parts = [];
    if (clean) {
      parts.push(`đã xóa ${output.infoRemoved} trường Info + XMP`);
    } else {
      if (flatten) parts.push(`đã làm phẳng ${output.flattenedFields} ô biểu mẫu`);
      parts.push("metadata đã cập nhật");
    }
    if (output.stripped) {
      const s = output.stripped;
      const n = s.openAction + s.aa + s.javascript + s.embeddedFiles;
      if (n > 0) parts.push(`đã gỡ ${n} thành phần tự động`);
    }
    parts.push(`${output.pageCount} trang`);
    parts.push(ctx.formatBytes(blob.size));
    parts.push(sigNote);
    return {
      blob,
      filename: `${cleanBase}.pdf`,
      meta: parts.join(" · "),
      toast: clean
        ? `Đã xuất bản sao sạch metadata!${sigNote ? " Kiểm tra lại chữ ký số trên bản gốc." : ""}`
        : flatten
          ? "Đã làm phẳng biểu mẫu và xuất PDF!"
          : "Đã lưu metadata vào PDF!",
    };
  });
}

function readMetaValueSafe(fn) {
  try {
    const value = fn();
    return value == null ? "" : String(value);
  } catch (error) {
    return "";
  }
}

async function handleMetaFile(file) {
  if (!file) return;
  ctx.clearError("meta");
  ctx.clearError("meta-load");
  const invalid = pdfValidationMessage(file);
  if (invalid) {
    showLoadError("meta", invalid);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("meta", "File đã chọn không đúng định dạng PDF.");
    return;
  }

  const mt = adv.meta;
  const token = mt.token + 1;
  mt.token = token;
  ctx.clearResult("meta");
  ctx.hideProgress("meta");
  disposeMetaContent();
  resetMetaControls();
  setLoadingView("meta", `Đang đọc “${file.name}” và kiểm tra metadata, biểu mẫu…`);
  ctx.refreshGenerateButtons();

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== mt.token) return;
    const lib = getPdfLib();
    let doc;
    try {
      doc = await lib.PDFDocument.load(toUint8(bytes));
    } catch (error) {
      throw userError(core.toFriendlyError(error).message);
    }
    if (token !== mt.token) return;
    const numPages = doc.getPageCount();
    if (!numPages) throw userError("PDF không có trang nào.");
    const meta = {
      title: readMetaValueSafe(() => doc.getTitle()),
      author: readMetaValueSafe(() => doc.getAuthor()),
      subject: readMetaValueSafe(() => doc.getSubject()),
      keywords: readMetaValueSafe(() => doc.getKeywords()),
      creator: readMetaValueSafe(() => doc.getCreator()),
      producer: readMetaValueSafe(() => doc.getProducer()),
    };
    const scan = security.scanPdfBytes(bytes);
    const sigStruct = security.signatureStructure(doc, lib);
    let hasXmp = false;
    let created = null;
    let modified = null;
    try {
      hasXmp = security.hasXmpMetadata(doc, lib);
      created = doc.getCreationDate();
      modified = doc.getModificationDate();
    } catch (error) {
      // Metadata mở rộng là tùy chọn; lỗi thì để trống.
    }
    let fields = [];
    let formError = "";
    try {
      const form = doc.getForm();
      fields = form
        .getFields()
        .map((field) => {
          try {
            return field.getName();
          } catch (error) {
            return "";
          }
        })
        .filter((name) => Boolean(name));
    } catch (error) {
      formError = core.toFriendlyError(error).message;
    }

    mt.file = file;
    mt.bytes = bytes;
    mt.numPages = numPages;
    mt.meta = meta;
    mt.fields = fields;
    mt.formError = formError;
    mt.scan = scan;
    mt.sigStruct = sigStruct;
    mt.hasXmp = hasXmp;
    mt.dates = { created, modified };

    resetMetaControls();
    const nameInput = $("#meta-name");
    if (nameInput) nameInput.value = baseFromName(file.name, "metadata");
    const titleInput = $("#meta-title");
    const authorInput = $("#meta-author");
    const subjectInput = $("#meta-subject");
    const keywordsInput = $("#meta-keywords");
    if (titleInput) titleInput.value = meta.title;
    if (authorInput) authorInput.value = meta.author;
    if (subjectInput) subjectInput.value = meta.subject;
    if (keywordsInput) keywordsInput.value = meta.keywords;

    setDocBar("meta", file, numPages);
    populateMetaDisplay();
    setWorkspaceView("meta");
    ctx.refreshGenerateButtons();
    if (file.size >= ctx.LIMITS.warnFile) {
      ctx.showToast(`PDF khá lớn (${ctx.formatBytes(file.size)}).`, "warn");
    }
  } catch (error) {
    if (token !== mt.token) return;
    disposeMetaContent();
    resetMetaControls();
    restoreDropzoneView("meta");
    const message = core.toFriendlyError(error).message;
    showLoadError("meta", message);
    ctx.refreshGenerateButtons();
  }
}

function initMeta() {
  const input = $("#meta-input");
  ctx.bindDropzone("meta", input, (files) => handleMetaFile(files[0]));

  const replaceButton = scope("meta", '[data-action="meta-replace"]');
  if (replaceButton) {
    replaceButton.addEventListener("click", () => {
      if (ctx.ensureIdle()) input.click();
    });
  }

  const clearFieldsButton = scope("meta", '[data-action="meta-clear-fields"]');
  if (clearFieldsButton) {
    clearFieldsButton.addEventListener("click", () => {
      ["#meta-title", "#meta-author", "#meta-subject", "#meta-keywords"].forEach((selector) => {
        const node = $(selector);
        if (node) node.value = "";
      });
      ctx.clearError("meta");
    });
  }

  $$('[data-action="generate"][data-tool="meta"]').forEach((button) => {
    button.addEventListener("click", () => {
      generateMeta(button.dataset.mode || "save");
    });
  });

  resetMetaControls();
  clearMetaDisplay();
  initBatch("meta");
}

/* ---------------- Xử lý hàng loạt (batch, đóng gói .zip) ---------------- */

const BATCH_MAX_FILES = 40;

// Tên file xuất mặc định cho gói ZIP của từng công cụ.
const BATCH_CONFIG = {
  compress: { nameId: "compress-name", defaultName: "tai-lieu-nen", verb: "nén" },
  watermark: { nameId: "watermark-name", defaultName: "tai-lieu-dong-dau", verb: "đóng dấu" },
  meta: { nameId: "meta-name", defaultName: "tai-lieu-metadata", verb: "xóa metadata" },
};

const batchStates = {
  compress: newBatchState(),
  watermark: newBatchState(),
  meta: newBatchState(),
};

function newBatchState() {
  return { items: [], seq: 0, running: false, mode: "single" };
}

function getBatchZip() {
  const Zip = globalThis.JSZip;
  if (typeof Zip !== "function") {
    throw userError("Thư viện JSZip chưa được tải. Hãy tải lại trang rồi thử lại.");
  }
  return Zip;
}

function batchStatusLabel(status) {
  switch (status) {
    case "working":
      return "Đang xử lý";
    case "done":
      return "Xong";
    case "error":
      return "Lỗi";
    default:
      return "Chờ";
  }
}

function batchMode(tool) {
  return getRadio(`${tool}-mode`) === "batch" ? "batch" : "single";
}

function batchItemBaseName(item) {
  return core.sanitizeBaseName(ctx.removeExtension(item.name || ""), "tai-lieu");
}

// Tạo tên duy nhất trong ZIP: baocao.pdf, baocao (2).pdf, baocao (3).pdf…
function uniqueZipName(base, used) {
  const safe = core.sanitizeBaseName(base, "tai-lieu");
  let candidate = safe;
  let index = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${safe} (${index})`;
    index += 1;
  }
  used.add(candidate.toLowerCase());
  return `${candidate}.pdf`;
}

function readBatchNameBase(tool) {
  const config = BATCH_CONFIG[tool];
  if (!config) return "tai-lieu";
  const input = document.getElementById(config.nameId);
  return core.sanitizeBaseName(input ? input.value : config.defaultName, config.defaultName);
}

function setBatchSummary(tool, text) {
  const node = scope(tool, `[data-role="${tool}-batch-summary"]`);
  if (node) node.textContent = text || "";
}

function renderBatchList(tool) {
  const st = batchStates[tool];
  const list = scope(tool, `[data-role="${tool}-batch-list"]`);
  if (!list) return;
  const rows = st.items.map((item) => {
    const row = ctx.createEl("div", "batch-item");
    const info = ctx.createEl("div", "batch-item-info");
    const nameEl = ctx.createEl("span", "batch-item-name", item.name);
    nameEl.title = item.name;
    info.append(nameEl, ctx.createEl("span", "batch-item-meta", ctx.formatBytes(item.size)));
    const status = ctx.createEl("span", "batch-status", batchStatusLabel(item.status));
    status.dataset.state = item.status;
    if (item.error) status.title = item.error;
    const remove = ctx.createEl("button", "btn btn-ghost btn-sm batch-item-remove", "Bỏ");
    remove.type = "button";
    remove.setAttribute("aria-label", `Bỏ ${item.name} khỏi hàng đợi`);
    remove.disabled = st.running;
    remove.addEventListener("click", () => removeBatchItem(tool, item.id));
    row.append(info, status, remove);
    return row;
  });
  list.replaceChildren(...rows);
  const empty = scope(tool, `[data-role="${tool}-batch-empty"]`);
  if (empty) empty.hidden = st.items.length > 0;
}

function updateBatchButtons(tool) {
  const st = batchStates[tool];
  const busy = ctx.isBusy();
  const runButton = scope(tool, `[data-action="${tool}-batch-run"]`);
  if (runButton) runButton.disabled = st.running || busy || st.items.length === 0;
  const clearButton = scope(tool, `[data-action="${tool}-batch-clear"]`);
  if (clearButton) clearButton.disabled = st.running;
  const cancelButton = scope(tool, `[data-action="${tool}-batch-cancel"]`);
  if (cancelButton) cancelButton.hidden = !st.running;
}

function addBatchFiles(tool, files) {
  const st = batchStates[tool];
  if (st.running) return;
  const incoming = Array.from(files || []).filter(Boolean);
  if (!incoming.length) return;
  ctx.clearError(`${tool}-batch`);
  ctx.clearResult(`${tool}-batch`);
  setBatchSummary(tool, "");
  let skipped = 0;
  incoming.forEach((file) => {
    if (st.items.length >= BATCH_MAX_FILES || !ctx.isPdfFile(file)) {
      skipped += 1;
      return;
    }
    st.seq += 1;
    st.items.push({
      id: `b-${st.seq}`,
      file,
      name: file.name || `tai-lieu-${st.seq}.pdf`,
      size: file.size || 0,
      status: "pending",
      error: "",
    });
  });
  renderBatchList(tool);
  updateBatchButtons(tool);
  if (skipped > 0) {
    ctx.showToast(
      `Đã thêm ${incoming.length - skipped} file; bỏ qua ${skipped} file không phải PDF hoặc vượt giới hạn ${BATCH_MAX_FILES} file.`,
      "info"
    );
  }
}

function removeBatchItem(tool, id) {
  const st = batchStates[tool];
  if (st.running) return;
  const index = st.items.findIndex((item) => item.id === id);
  if (index < 0) return;
  st.items.splice(index, 1);
  renderBatchList(tool);
  updateBatchButtons(tool);
}

function clearBatchQueue(tool) {
  const st = batchStates[tool];
  if (st.running) return;
  st.items = [];
  setBatchSummary(tool, "");
  renderBatchList(tool);
  updateBatchButtons(tool);
  ctx.clearError(`${tool}-batch`);
  ctx.clearResult(`${tool}-batch`);
  ctx.hideProgress(`${tool}-batch`);
}

function cancelBatch(tool) {
  const st = batchStates[tool];
  if (!st.running) return;
  ctx.cancelJob();
  ctx.showToast("Đã hủy đợt xử lý hàng loạt.", "info");
}

// Ẩn/hiện cụm điều khiển chỉ dành cho chế độ 1 file (tên file xuất, nút xuất, tóm tắt).
function setBatchSingleExtrasHidden(tool, hidden) {
  const panel = panelOf(tool);
  if (!panel) return;
  const summary = panel.querySelector(`[data-role="${tool}-summary"]`);
  if (summary) summary.hidden = hidden;
  panel.querySelectorAll(`[data-action="generate"][data-tool="${tool}"]`).forEach((button) => {
    button.hidden = hidden;
  });
  const nameInput = document.getElementById(`${tool}-name`);
  if (nameInput) {
    const field = nameInput.closest(".field");
    if (field) field.hidden = hidden;
  }
}

function applyBatchMode(tool) {
  const panel = panelOf(tool);
  if (!panel) return;
  const isBatch = batchMode(tool) === "batch";
  const workspace = document.getElementById(`${tool}-workspace`);
  const batchPanel = document.getElementById(`${tool}-batch`);
  if (workspace) workspace.classList.toggle("is-batch-workspace", isBatch);
  if (batchPanel) batchPanel.hidden = !isBatch;
  setBatchSingleExtrasHidden(tool, isBatch);
  if (isBatch) {
    const drop = document.getElementById(`${tool}-dropzone-wrap`);
    const loading = document.getElementById(`${tool}-loading`);
    if (drop) drop.hidden = true;
    if (loading) loading.hidden = true;
    // Ở chế độ hàng loạt, giữ khung cấu hình hiện ra để chọn chất lượng/watermark cho cả đợt.
    if (workspace) workspace.hidden = false;
  } else if (adv[tool].bytes) {
    setWorkspaceView(tool);
  } else {
    restoreDropzoneView(tool);
  }
  renderBatchList(tool);
  updateBatchButtons(tool);
}

function prepareBatchConfig(tool) {
  if (tool === "compress") {
    const qualityInput = $("#compress-quality");
    const quality = clamp(Math.round(Number(qualityInput ? qualityInput.value : 65) || 65), 40, 90);
    const scaleValue = Number(getRadio("compress-scale") || 1.5);
    const scale = [1, 1.5, 2].includes(scaleValue) ? scaleValue : 1.5;
    const grayscale = Boolean($("#compress-grayscale") && $("#compress-grayscale").checked);
    return { quality, scale, grayscale };
  }
  if (tool === "meta") {
    const stripBox = $("#meta-strip-active");
    return {
      values: readMetadataValues(),
      flatten: false,
      stripActive: Boolean(stripBox && stripBox.checked),
    };
  }
  const options = readWatermarkOptions();
  if (
    !options.text.enabled &&
    !options.stamp.enabled &&
    !options.number.enabled &&
    !options.signature.enabled &&
    !options.quick.enabled
  ) {
    throw userError("Hãy bật ít nhất một thành phần (watermark chữ, dấu PNG, số trang, chữ ký hoặc dấu nhanh).");
  }
  if (options.text.enabled && !options.text.value) {
    throw userError("Hãy nhập nội dung watermark chữ.");
  }
  if (options.stamp.enabled && !adv.watermark.stamp) {
    throw userError("Hãy chọn ảnh dấu PNG trước khi đóng dấu hàng loạt.");
  }
  if (options.signature.enabled && !adv.watermark.signHasInk) {
    throw userError("Chưa có chữ ký để gắn vào PDF. Hãy vẽ hoặc tải ảnh chữ ký.");
  }
  const stampSnapshot = adv.watermark.stamp
    ? { bytes: adv.watermark.stamp.bytes, width: adv.watermark.stamp.width, height: adv.watermark.stamp.height }
    : null;
  return { options, stampSnapshot };
}

async function processBatchItem(tool, sourceBytes, shared, signature, { signal }) {
  if (tool === "compress") {
    const output = await compressPdfToJpeg(sourceBytes, shared, { signal });
    return { bytes: output.bytes };
  }
  if (tool === "meta") {
    const output = await writeMetadataPdf(
      sourceBytes,
      shared.values,
      { flatten: shared.flatten, stripActive: shared.stripActive },
      { signal }
    );
    return { bytes: output.bytes };
  }
  const output = await watermarkPdf(
    sourceBytes,
    { ...shared.options, currentPage: 1 },
    { stamp: shared.stampSnapshot, signature },
    { signal }
  );
  return { bytes: output.bytes };
}

async function runBatch(tool) {
  const st = batchStates[tool];
  if (st.running || !ctx.ensureIdle()) return;
  if (!st.items.length) {
    ctx.showToast("Hãy thêm ít nhất một file PDF vào hàng đợi.", "info");
    return;
  }
  if (batchMode(tool) !== "batch") return;

  let shared;
  try {
    shared = prepareBatchConfig(tool);
  } catch (error) {
    const message = core.toFriendlyError(error).message;
    ctx.setError(`${tool}-batch`, message);
    ctx.showToast(message, "error");
    return;
  }

  st.running = true;
  setBatchSummary(tool, "");
  ctx.clearError(`${tool}-batch`);
  ctx.clearResult(`${tool}-batch`);
  renderBatchList(tool);
  updateBatchButtons(tool);

  const items = st.items.slice();
  const config = BATCH_CONFIG[tool];

  try {
    await ctx.runJob(`${tool}-batch`, async ({ signal, onProgress }) => {
      const Zip = getBatchZip();
      const zip = new Zip();
      const used = new Set();
      let done = 0;
      let failed = 0;
      let bytesBefore = 0;
      let bytesAfter = 0;

      let signature = null;
      if (tool === "watermark" && shared.options.signature.enabled) {
        checkAbort(signal);
        signature = await getSignaturePngAsset();
        if (!signature) throw userError("Chưa có chữ ký để gắn vào PDF.");
      }

      items.forEach((item) => {
        if (item.status !== "done") {
          item.status = "pending";
          item.error = "";
        }
      });

      // Chạy lần lượt từng file để giữ RAM thấp (Safari iPhone); mỗi file bọc try/catch riêng.
      for (let index = 0; index < items.length; index += 1) {
        checkAbort(signal);
        const item = items[index];
        item.status = "working";
        item.error = "";
        renderBatchList(tool);
        report(onProgress, (index / items.length) * 100, `Đang xử lý ${index + 1}/${items.length}: ${item.name}`);
        await yieldToMain();

        try {
          const invalid = pdfValidationMessage(item.file);
          if (invalid) throw userError(invalid);
          if (!(await passesPdfHeader(item.file))) {
            throw userError("File không đúng định dạng PDF (thiếu chữ ký %PDF-).");
          }
          const sourceBytes = new Uint8Array(await item.file.arrayBuffer());
          checkAbort(signal);
          const output = await processBatchItem(tool, sourceBytes, shared, signature, { signal });
          checkAbort(signal);
          const zipName = uniqueZipName(batchItemBaseName(item), used);
          zip.file(zipName, output.bytes);
          item.status = "done";
          item.resultName = zipName;
          done += 1;
          bytesBefore += item.size;
          bytesAfter += output.bytes.byteLength;
        } catch (error) {
          if (error && error.name === "AbortError") {
            item.status = "pending";
            throw error;
          }
          // Một file hỏng / mã hóa mật khẩu chỉ đánh dấu Lỗi cho file đó, không làm đứt cả đợt.
          item.status = "error";
          item.error = core.toFriendlyError(error).message;
          failed += 1;
        }

        renderBatchList(tool);
        report(onProgress, ((index + 1) / items.length) * 96, `Đã xử lý ${index + 1}/${items.length} file`);
        await yieldToMain();
      }

      checkAbort(signal);
      if (!done) {
        throw userError(
          `Cả ${failed} file đều lỗi nên không có gì để đóng gói. Xem trạng thái “Lỗi” trong danh sách.`
        );
      }

      report(onProgress, 97, "Đang đóng gói ZIP…");
      const zipBlob = await zip.generateAsync({ type: "blob", mimeType: "application/zip" });
      checkAbort(signal);

      let summary = `${done} file xong · ${failed} lỗi`;
      if (tool === "compress") {
        const percent = bytesBefore > 0 ? Math.round((1 - bytesAfter / bytesBefore) * 100) : 0;
        summary = `${done} file xong · ${failed} lỗi · ${ctx.formatBytes(bytesBefore)} → ${ctx.formatBytes(
          bytesAfter
        )} (giảm ${percent}%)`;
      }
      setBatchSummary(tool, summary);

      return {
        blob: zipBlob,
        filename: `${readBatchNameBase(tool)}.zip`,
        meta: `${done}/${items.length} file trong ZIP · ${ctx.formatBytes(zipBlob.size)} · ${summary}`,
        toast: `Đã ${config.verb} hàng loạt xong! File ZIP đã sẵn sàng để tải.`,
      };
    });
  } finally {
    st.running = false;
    ctx.hideProgress(`${tool}-batch`);
    renderBatchList(tool);
    updateBatchButtons(tool);
    ctx.refreshGenerateButtons();
  }
}

function resetBatch(tool) {
  const st = batchStates[tool];
  st.items = [];
  st.seq = 0;
  st.running = false;
  st.mode = "single";
  const input = document.getElementById(`${tool}-batch-input`);
  if (input) input.value = "";
  document.querySelectorAll(`input[name="${tool}-mode"]`).forEach((radio) => {
    radio.checked = radio.value === "single";
  });
  applyBatchMode(tool);
  setBatchSummary(tool, "");
  renderBatchList(tool);
  updateBatchButtons(tool);
  ctx.clearError(`${tool}-batch`);
  ctx.clearResult(`${tool}-batch`);
  ctx.hideProgress(`${tool}-batch`);
}

function initBatch(tool) {
  const input = document.getElementById(`${tool}-batch-input`);
  if (input) {
    ctx.bindDropzone(tool, input, (files) => addBatchFiles(tool, files), `${tool}-batch`);
  }
  document.querySelectorAll(`input[name="${tool}-mode"]`).forEach((radio) => {
    radio.addEventListener("change", () => {
      if (ctx.isBusy()) {
        document.querySelectorAll(`input[name="${tool}-mode"]`).forEach((node) => {
          node.checked = node.value === batchStates[tool].mode;
        });
        ctx.showToast("Đang xử lý nên chưa thể đổi chế độ. Hãy đợi hoặc bấm Hủy.", "info");
        return;
      }
      batchStates[tool].mode = batchMode(tool);
      applyBatchMode(tool);
      ctx.refreshGenerateButtons();
    });
  });
  const runButton = scope(tool, `[data-action="${tool}-batch-run"]`);
  if (runButton) runButton.addEventListener("click", () => runBatch(tool));
  const cancelButton = scope(tool, `[data-action="${tool}-batch-cancel"]`);
  if (cancelButton) cancelButton.addEventListener("click", () => cancelBatch(tool));
  const clearButton = scope(tool, `[data-action="${tool}-batch-clear"]`);
  if (clearButton) clearButton.addEventListener("click", () => clearBatchQueue(tool));
  batchStates[tool].mode = batchMode(tool);
  renderBatchList(tool);
  updateBatchButtons(tool);
}

/* --------------------------- Exported API --------------------------- */

export function canGenerate(tool) {
  switch (tool) {
    case "compress":
      return Boolean(adv.compress.bytes);
    case "watermark": {
      if (!adv.watermark.bytes) return false;
      const options = readWatermarkOptions();
      if (
        !options.text.enabled &&
        !options.stamp.enabled &&
        !options.number.enabled &&
        !options.signature.enabled &&
        !options.quick.enabled
      ) {
        return false;
      }
      if (options.text.enabled && !options.text.value) return false;
      if (options.stamp.enabled && !adv.watermark.stamp) return false;
      if (options.number.enabled && options.number.skipCover && adv.watermark.numPages <= 1) return false;
      if (options.signature.enabled && !adv.watermark.signHasInk) return false;
      if (options.signature.enabled && options.signature.pagesMode === "custom") {
        try {
          if (!core.parsePageRanges(options.signature.custom, adv.watermark.numPages).length) return false;
        } catch (error) {
          return false;
        }
      }
      return true;
    }
    case "redact":
      return Boolean(adv.redact.bytes) && redactRegionCount() > 0;
    case "meta":
      return Boolean(adv.meta.bytes);
    default:
      return false;
  }
}

export function resetAll() {
  const cs = adv.compress;
  cs.token += 1;
  clearCompressContent();
  resetCompressControls();
  ctx.clearError("compress-load");
  const cLoading = $("#compress-loading");
  const cWorkspace = $("#compress-workspace");
  const cDrop = $("#compress-dropzone-wrap");
  if (cLoading) cLoading.hidden = true;
  if (cWorkspace) cWorkspace.hidden = true;
  if (cDrop) cDrop.hidden = false;
  const cInput = $("#compress-input");
  if (cInput) cInput.value = "";
  updateCompressLabels();

  const wm = adv.watermark;
  wm.token += 1;
  disposeWatermarkPdf();
  resetWatermarkControls();
  clearStamp();
  const wLoading = $("#watermark-loading");
  const wWorkspace = $("#watermark-workspace");
  const wDrop = $("#watermark-dropzone-wrap");
  if (wLoading) wLoading.hidden = true;
  if (wWorkspace) wWorkspace.hidden = true;
  if (wDrop) wDrop.hidden = false;
  const wInput = $("#watermark-input");
  if (wInput) wInput.value = "";
  const stampInput = $("#watermark-stamp-input");
  if (stampInput) stampInput.value = "";
  const signInput = $("#watermark-sign-input");
  if (signInput) signInput.value = "";
  ctx.clearError("watermark-load");
  const signStatus = scope("watermark", '[data-role="watermark-sign-status"]');
  if (signStatus) {
    signStatus.textContent = "Chưa có chữ ký. Vẽ trực tiếp lên khung hoặc tải ảnh PNG/JPG/WebP.";
  }
  updateWatermarkLabels();
  updateWatermarkPageNav();

  const rd = adv.redact;
  rd.token += 1;
  disposeRedactPdf();
  resetRedactControls();
  const rLoading = $("#redact-loading");
  const rWorkspace = $("#redact-workspace");
  const rDrop = $("#redact-dropzone-wrap");
  if (rLoading) rLoading.hidden = true;
  if (rWorkspace) rWorkspace.hidden = true;
  if (rDrop) rDrop.hidden = false;
  const rInput = $("#redact-input");
  if (rInput) rInput.value = "";
  ctx.clearError("redact-load");
  updateRedactUi();

  const mt = adv.meta;
  mt.token += 1;
  disposeMetaContent();
  resetMetaControls();
  const mLoading = $("#meta-loading");
  const mWorkspace = $("#meta-workspace");
  const mDrop = $("#meta-dropzone-wrap");
  if (mLoading) mLoading.hidden = true;
  if (mWorkspace) mWorkspace.hidden = true;
  if (mDrop) mDrop.hidden = false;
  const mInput = $("#meta-input");
  if (mInput) mInput.value = "";
  ctx.clearError("meta-load");

  resetBatch("compress");
  resetBatch("watermark");
  resetBatch("meta");
}

export function init(api) {
  ctx = api;
  initCompress();
  initWatermark();
  initRedact();
  initMeta();
}

// Nạp một file PDF (tạo từ RAM) vào công cụ đích. Mỗi handler tự dọn state cũ trước khi nạp.
export async function loadResultFile(tool, file) {
  switch (tool) {
    case "compress":
      await handleCompressFile(file);
      return true;
    case "watermark":
      await handleWatermarkFile(file);
      return true;
    case "redact":
      await handleRedactFile(file);
      return true;
    case "meta":
      await handleMetaFile(file);
      return true;
    default:
      return false;
  }
}
