import * as pdfjsLib from "../vendor/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("../vendor/pdf.worker.min.mjs", import.meta.url).href;

const PDF_POINTS_PER_INCH = 72;
export const PDF2IMG_DPI = 96;

export const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

function userError(message) {
  const error = new Error(message);
  error.name = "UserFacingError";
  return error;
}

function abortError() {
  const error = new Error("Đã hủy xử lý.");
  error.name = "AbortError";
  return error;
}

export function toFriendlyError(error) {
  if (!error) return userError("Đã xảy ra lỗi không xác định.");
  if (error.name === "AbortError" || error.name === "UserFacingError") return error;

  const raw = String(error.message || error || "").trim();
  const lower = raw.toLowerCase();

  if (error.name === "PasswordException" || lower.includes("password") || lower.includes("encrypted")) {
    return userError("PDF được đặt mật khẩu hoặc mã hóa. Phiên bản này chưa hỗ trợ mở khóa PDF.");
  }
  if (
    error.name === "InvalidPDFException" ||
    error.name === "FormatError" ||
    /invalid pdf|no pdf header|failed to parse|invalid xref|invalid object|cannot read.*pdf|không tìm thấy.*pdf/.test(lower)
  ) {
    return userError("Không đọc được file PDF. File có thể bị hỏng, rỗng hoặc không đúng định dạng.");
  }
  if (
    error instanceof RangeError ||
    error.name === "QuotaExceededError" ||
    /out of memory|allocation failed|array buffer allocation|canvas.*too large|image size|exceeded|memory/.test(lower)
  ) {
    return userError("Không đủ bộ nhớ để xử lý file này. Hãy thử file nhỏ hơn, chọn độ nét thấp hơn hoặc đóng bớt tab khác.");
  }
  return userError(raw || "Đã xảy ra lỗi không xác định.");
}

function ensureActive(signal) {
  if (signal && signal.aborted) throw abortError();
}

function report(onProgress, percent, label) {
  if (typeof onProgress !== "function") return;
  const value = Math.max(0, Math.min(100, Math.round(percent)));
  onProgress({ percent: value, label });
}

function yieldToMain() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function normalizeAngle(angle) {
  const value = Number(angle) || 0;
  return ((value % 360) + 360) % 360;
}

function getPdfLib() {
  const lib = globalThis.PDFLib;
  if (!lib || !lib.PDFDocument) {
    throw userError("Thư viện PDF-lib chưa được tải. Hãy tải lại trang rồi thử lại.");
  }
  return lib;
}

function getJSZip() {
  const JSZip = globalThis.JSZip;
  if (typeof JSZip !== "function") {
    throw userError("Thư viện JSZip chưa được tải. Hãy tải lại trang rồi thử lại.");
  }
  return JSZip;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw userError("Dữ liệu PDF không hợp lệ.");
}

export function isLikelyMobile() {
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod|Android/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function sanitizeBaseName(input, fallback = "tai-lieu") {
  let name = String(input == null ? "" : input).trim();
  name = name.replace(/\.(pdf|zip)$/i, "");
  name = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  if (!name) name = fallback;
  name = name.slice(0, 80).trim();
  return name || fallback;
}

function setOutputMetadata(doc) {
  try {
    doc.setCreator("TNhan PDF Offline");
    doc.setProducer("TNhan PDF Offline");
  } catch (error) {
    // Metadata is optional; never fail an export because of it.
  }
}

async function loadPdfLibDocument(bytes, label) {
  const { PDFDocument } = getPdfLib();
  try {
    return await PDFDocument.load(toUint8Array(bytes));
  } catch (error) {
    if (error && error.name === "AbortError") throw error;
    const message = toFriendlyError(error).message;
    if (label) throw userError(`Không đọc được "${label}": ${message}`);
    throw userError(message);
  }
}

/* ----------------------------- 1. MERGE ----------------------------- */

export async function mergePdfs(files, { onProgress, signal } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    throw userError("Hãy chọn ít nhất một file PDF để gộp.");
  }

  const { PDFDocument } = getPdfLib();
  try {
    const outputDoc = await PDFDocument.create();
    setOutputMetadata(outputDoc);
    let totalPages = 0;
    const share = 82 / files.length;

    for (let index = 0; index < files.length; index += 1) {
      ensureActive(signal);
      const file = files[index];
      const label = file.name || `PDF ${index + 1}`;
      report(onProgress, 2 + index * share, `Đang đọc file ${index + 1}/${files.length}…`);

      const sourceDoc = await loadPdfLibDocument(file.bytes, label);
      ensureActive(signal);

      const pageCount = sourceDoc.getPageCount();
      if (pageCount === 0) {
        throw userError(`"${label}" không có trang nào để gộp.`);
      }

      let copiedPages;
      try {
        copiedPages = await outputDoc.copyPages(sourceDoc, sourceDoc.getPageIndices());
      } catch (error) {
        throw userError(`Không sao chép được trang từ "${label}": ${toFriendlyError(error).message}`);
      }
      copiedPages.forEach((page) => outputDoc.addPage(page));
      totalPages += copiedPages.length;

      report(onProgress, 2 + (index + 1) * share, `Đã xử lý ${index + 1}/${files.length} file`);
      await yieldToMain();
    }

    ensureActive(signal);
    report(onProgress, 88, "Đang tạo file PDF…");
    let bytes;
    try {
      bytes = await outputDoc.save();
    } catch (error) {
      throw toFriendlyError(error);
    }
    report(onProgress, 100, "Hoàn tất");
    return { bytes, pageCount: totalPages };
  } catch (error) {
    throw toFriendlyError(error);
  }
}

/* ----------------------- 2. ORGANIZE & SPLIT ----------------------- */

export function parsePageRanges(input, pageCount) {
  if (!Number.isInteger(pageCount) || pageCount < 1) {
    throw userError("PDF chưa có trang nào để tách.");
  }
  const text = String(input == null ? "" : input).replace(/[–—]/g, "-");
  if (!text.trim()) {
    throw userError("Nhập dải trang cần tách, ví dụ: 1-3, 5, 7-9.");
  }

  const normalized = text.replace(/\s*-\s*/g, "-");
  const tokens = normalized.split(/[\s,;]+/).filter(Boolean);
  if (tokens.length === 0) {
    throw userError("Nhập dải trang cần tách, ví dụ: 1-3, 5, 7-9.");
  }

  const ranges = [];
  const usedBy = new Map();

  for (const token of tokens) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(token);
    if (!match) {
      throw userError(`Không hiểu "${token}". Dùng dạng 1-3, 5, 7-9.`);
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);

    if (start < 1 || end < 1) {
      throw userError(`Dải "${token}" không hợp lệ: số trang bắt đầu từ 1.`);
    }
    if (start > end) {
      throw userError(`Dải "${token}" không hợp lệ: trang bắt đầu phải nhỏ hơn hoặc bằng trang kết thúc.`);
    }
    if (end > pageCount) {
      throw userError(`Dải "${token}" vượt quá số trang hiện có (${pageCount} trang).`);
    }
    for (let page = start; page <= end; page += 1) {
      if (usedBy.has(page)) {
        throw userError(`Trang ${page} nằm ở cả "${usedBy.get(page)}" và "${token}". Mỗi trang chỉ nên thuộc một dải.`);
      }
      usedBy.set(page, token);
    }
    ranges.push({ start, end, label: token });
  }

  return ranges;
}

function validateSpecs(specs) {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw userError("Cần giữ lại ít nhất một trang để xuất.");
  }
  specs.forEach((spec) => {
    if (spec && spec.blank) {
      if (!(Number.isFinite(spec.width) && spec.width > 0 && Number.isFinite(spec.height) && spec.height > 0)) {
        throw userError("Trang trắng chưa có kích thước hợp lệ.");
      }
      return;
    }
    if (!spec || !Number.isInteger(spec.sourceIndex) || spec.sourceIndex < 0) {
      throw userError("Danh sách trang không hợp lệ. Hãy chọn lại PDF.");
    }
  });
}

function applyRotation(page, PDFLib, rotationDelta) {
  const base = normalizeAngle(page.getRotation().angle);
  const delta = normalizeAngle(rotationDelta);
  page.setRotation(PDFLib.degrees(normalizeAngle(base + delta)));
}

async function appendSpecsToDoc(outputDoc, sourceDoc, specs, PDFLib) {
  let index = 0;
  while (index < specs.length) {
    const spec = specs[index];
    if (spec && spec.blank) {
      outputDoc.addPage([spec.width, spec.height]);
      index += 1;
      continue;
    }
    const run = [];
    while (index < specs.length && !(specs[index] && specs[index].blank)) {
      run.push(specs[index]);
      index += 1;
    }
    let copiedPages;
    try {
      copiedPages = await outputDoc.copyPages(
        sourceDoc,
        run.map((item) => item.sourceIndex)
      );
    } catch (error) {
      throw userError(`Không sao chép được trang: ${toFriendlyError(error).message}`);
    }
    copiedPages.forEach((page, pageIndex) => {
      applyRotation(page, PDFLib, run[pageIndex].rotation || 0);
      outputDoc.addPage(page);
    });
  }
}

export async function createOrganizedPdf(sourceBytes, specs, { onProgress, signal } = {}) {
  validateSpecs(specs);
  const PDFLib = getPdfLib();
  try {
    report(onProgress, 5, "Đang đọc PDF…");
    const sourceDoc = await loadPdfLibDocument(sourceBytes);
    ensureActive(signal);

    report(onProgress, 30, "Đang sắp xếp trang…");
    const outputDoc = await PDFLib.PDFDocument.create();
    setOutputMetadata(outputDoc);
    await appendSpecsToDoc(outputDoc, sourceDoc, specs, PDFLib);
    ensureActive(signal);

    report(onProgress, 80, "Đang tạo file PDF…");
    const bytes = await outputDoc.save();
    report(onProgress, 100, "Hoàn tất");
    return { bytes, pageCount: specs.length };
  } catch (error) {
    throw toFriendlyError(error);
  }
}

async function buildSplitZip(sourceBytes, groups, { baseName, suffix, onProgress, signal } = {}) {
  const PDFLib = getPdfLib();
  const JSZip = getJSZip();
  const safeBase = sanitizeBaseName(baseName, "tai-lieu");
  const zip = new JSZip();
  const entries = [];

  try {
    report(onProgress, 3, "Đang đọc PDF…");
    const sourceDoc = await loadPdfLibDocument(sourceBytes);
    ensureActive(signal);

    for (let index = 0; index < groups.length; index += 1) {
      ensureActive(signal);
      const group = groups[index];
      const startPercent = 6 + (index / groups.length) * 62;
      report(onProgress, startPercent, `Đang tách ${index + 1}/${groups.length}: ${group.entryName}`);

      const outputDoc = await PDFLib.PDFDocument.create();
      setOutputMetadata(outputDoc);
      await appendSpecsToDoc(outputDoc, sourceDoc, group.specs, PDFLib);
      ensureActive(signal);
      const bytes = await outputDoc.save();
      zip.file(group.entryName, bytes);
      entries.push(group.entryName);

      report(onProgress, 6 + ((index + 1) / groups.length) * 62, `Đã tách ${index + 1}/${groups.length} file`);
      await yieldToMain();
    }

    ensureActive(signal);
    report(onProgress, 70, "Đang đóng gói ZIP…");
    const blob = await zip.generateAsync(
      { type: "blob", mimeType: "application/zip", compression: "STORE" },
      (metadata) => {
        if (metadata && typeof metadata.percent === "number") {
          report(onProgress, 70 + Math.min(100, metadata.percent) * 0.3, "Đang đóng gói ZIP…");
        }
      }
    );
    ensureActive(signal);
    report(onProgress, 100, "Hoàn tất");
    return { blob, filename: `${safeBase}-${suffix}.zip`, entries, fileCount: entries.length };
  } catch (error) {
    throw toFriendlyError(error);
  }
}

export async function splitPdfByRanges(sourceBytes, specs, ranges, { baseName, onProgress, signal } = {}) {
  validateSpecs(specs);
  if (!Array.isArray(ranges) || ranges.length === 0) {
    throw userError("Chưa có dải trang nào để tách.");
  }
  const safeBase = sanitizeBaseName(baseName, "tai-lieu");
  const groups = ranges.map((range) => ({
    specs: specs.slice(range.start - 1, range.end),
    entryName: `${safeBase}-trang-${range.label}.pdf`,
  }));
  return buildSplitZip(sourceBytes, groups, { baseName: safeBase, suffix: "tach-trang", onProgress, signal });
}

export async function splitPdfEachPage(sourceBytes, specs, { baseName, onProgress, signal } = {}) {
  validateSpecs(specs);
  const safeBase = sanitizeBaseName(baseName, "tai-lieu");
  const width = Math.max(2, String(specs.length).length);
  const groups = specs.map((spec, index) => ({
    specs: [spec],
    entryName: `${safeBase}-trang-${String(index + 1).padStart(width, "0")}.pdf`,
  }));
  return buildSplitZip(sourceBytes, groups, {
    baseName: safeBase,
    suffix: "tach-tung-trang",
    onProgress,
    signal,
  });
}

export async function splitPdfEveryNPages(sourceBytes, specs, perFile, { baseName, onProgress, signal } = {}) {
  validateSpecs(specs);
  const size = Math.floor(Number(perFile));
  if (!Number.isInteger(size) || size < 1) {
    throw userError("Số trang mỗi file phải là số nguyên từ 1 trở lên.");
  }
  const safeBase = sanitizeBaseName(baseName, "tai-lieu");
  const fileCount = Math.ceil(specs.length / size);
  const width = Math.max(2, String(fileCount).length);
  const groups = [];
  for (let start = 0; start < specs.length; start += size) {
    const chunk = specs.slice(start, start + size);
    const firstPage = start + 1;
    const lastPage = start + chunk.length;
    const startLabel = String(firstPage).padStart(width, "0");
    const label = firstPage === lastPage ? startLabel : `${startLabel}-${String(lastPage).padStart(width, "0")}`;
    groups.push({ specs: chunk, entryName: `${safeBase}-trang-${label}.pdf` });
  }
  return buildSplitZip(sourceBytes, groups, { baseName: safeBase, suffix: "tach-moi-n-trang", onProgress, signal });
}

/*
 * Ước lượng tỷ lệ mực (nội dung đậm) trên một canvas trang đã render.
 * Bỏ qua mép viền để tránh đánh nhầm bóng mép scan / lỗ bấm ghim.
 */
export function computeCanvasInkRatio(canvas, options = {}) {
  if (!canvas || !canvas.width || !canvas.height) {
    throw userError("Không có ảnh trang để phân tích.");
  }
  const edgeSkip = Number.isFinite(options.edgeSkip) ? Math.min(0.45, Math.max(0, options.edgeSkip)) : 0.04;
  const darkness = Number.isFinite(options.darkness) ? Math.min(255, Math.max(0, options.darkness)) : 200;

  const ctx = getCanvasContext(canvas, false);
  let data;
  try {
    data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  } catch (error) {
    throw userError("Không đọc được dữ liệu điểm ảnh của trang.");
  }

  const skipX = Math.floor(canvas.width * edgeSkip);
  const skipY = Math.floor(canvas.height * edgeSkip);
  const startX = skipX;
  const endX = Math.max(startX + 1, canvas.width - skipX);
  const startY = skipY;
  const endY = Math.max(startY + 1, canvas.height - skipY);

  let dark = 0;
  let sampled = 0;
  const pixels = data;
  for (let y = startY; y < endY; y += 1) {
    const rowOffset = y * canvas.width;
    for (let x = startX; x < endX; x += 1) {
      const index = (rowOffset + x) * 4;
      sampled += 1;
      if (pixels[index + 3] < 12) continue;
      const luminance = (pixels[index] * 299 + pixels[index + 1] * 587 + pixels[index + 2] * 114) / 1000;
      if (luminance < darkness) dark += 1;
    }
  }

  return {
    ratio: sampled > 0 ? dark / sampled : 0,
    darkPixels: dark,
    sampled,
    width: canvas.width,
    height: canvas.height,
  };
}

/* -------------------------- 3. IMAGES → PDF -------------------------- */

function getCanvasContext(canvas, alpha) {
  let ctx = null;
  try {
    ctx = canvas.getContext("2d", { alpha: alpha !== false });
  } catch (error) {
    ctx = null;
  }
  if (!ctx) {
    try {
      ctx = canvas.getContext("2d");
    } catch (error) {
      ctx = null;
    }
  }
  if (!ctx) {
    throw userError("Không tạo được vùng vẽ canvas. Thiết bị có thể đã hết bộ nhớ.");
  }
  return ctx;
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(userError("Không thể tạo ảnh từ canvas. Hãy thử ảnh nhỏ hơn hoặc đóng bớt tab khác."));
        },
        type,
        quality
      );
    } catch (error) {
      reject(toFriendlyError(error));
    }
  });
}

export function detectImageKind(name, type) {
  const mime = String(type || "").toLowerCase();
  const ext = String(name || "")
    .split(".")
    .pop()
    .toLowerCase();
  if (mime === "image/jpeg" || mime === "image/jpg" || ext === "jpg" || ext === "jpeg") return "jpeg";
  if (mime === "image/png" || ext === "png") return "png";
  if (mime === "image/webp" || ext === "webp") return "webp";
  return null;
}

function parseTiffOrientation(bytes, tiffStart) {
  const length = bytes.length;
  if (tiffStart + 8 > length) return 1;
  const little = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
  const big = bytes[tiffStart] === 0x4d && bytes[tiffStart + 1] === 0x4d;
  if (!little && !big) return 1;

  const u16 = (offset) =>
    little ? bytes[offset] | (bytes[offset + 1] << 8) : (bytes[offset] << 8) | bytes[offset + 1];
  const u32 = (offset) =>
    little
      ? (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
      : ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;

  if (u16(tiffStart + 2) !== 0x2a) return 1;
  const ifdOffset = u32(tiffStart + 4);
  const ifd = tiffStart + ifdOffset;
  if (ifd + 2 > length) return 1;
  const entryCount = u16(ifd);
  for (let index = 0; index < entryCount; index += 1) {
    const entry = ifd + 2 + index * 12;
    if (entry + 12 > length) break;
    if (u16(entry) === 0x0112) {
      const value = u16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

export function getJpegOrientation(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const length = bytes.length;
  let offset = 2;

  while (offset + 4 <= length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;

    const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (segmentLength < 2) break;

    const isExif =
      marker === 0xe1 &&
      segmentLength >= 8 &&
      offset + 10 <= length &&
      bytes[offset + 4] === 0x45 &&
      bytes[offset + 5] === 0x78 &&
      bytes[offset + 6] === 0x69 &&
      bytes[offset + 7] === 0x66 &&
      bytes[offset + 8] === 0x00 &&
      bytes[offset + 9] === 0x00;

    if (isExif) {
      return parseTiffOrientation(bytes, offset + 10);
    }
    offset += 2 + segmentLength;
  }
  return 1;
}

function loadImageSource(file) {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = "async";

  return new Promise((resolve, reject) => {
    img.onload = () => resolve({ img, release: () => URL.revokeObjectURL(url) });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("IMAGE_DECODE_FAILED"));
    };
    img.src = url;
  });
}

function getMaxNormalizedImageSide() {
  return isLikelyMobile() ? 4096 : 6000;
}

function drawImageOnCanvas(img, width, height, flattenWhite) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  const ctx = getCanvasContext(canvas, true);
  if (flattenWhite) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

// Giải mã ảnh ưu tiên createImageBitmap với imageOrientation "from-image" để tôn trọng chiều xoay EXIF của ảnh chụp.
export async function decodeImageOriented(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => {
          if (typeof bitmap.close === "function") bitmap.close();
        },
      };
    } catch (error) {
      // Trình duyệt không hỗ trợ tùy chọn orientation -> rơi về <img> (tự áp EXIF).
    }
  }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.decoding = "async";
  try {
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("IMAGE_DECODE_FAILED"));
      img.src = url;
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  return {
    source: img,
    width: img.naturalWidth || img.width,
    height: img.naturalHeight || img.height,
    release: () => URL.revokeObjectURL(url),
  };
}

// Bộ lọc nền scan: color giữ nguyên, gray chuyển thang xám, doc nhị phân trắng đen theo ngưỡng.
export function applyScanFilter(imageData, options = {}) {
  const mode = options.mode === "gray" || options.mode === "doc" ? options.mode : "color";
  const data = imageData && imageData.data;
  if (!data || mode === "color") return imageData;
  const levelRaw = Number(options.level);
  const level = Number.isFinite(levelRaw) ? Math.max(0, Math.min(100, levelRaw)) : 35;
  const brightRaw = Number(options.brightness);
  const brightness = Number.isFinite(brightRaw) ? Math.max(-64, Math.min(64, brightRaw)) : 0;
  const contrast = 1 + (level / 100) * 1.6;
  const threshold = mode === "doc" ? Math.round(90 + level * 1.1) : 0;
  for (let i = 0; i < data.length; i += 4) {
    let value = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    value += brightness;
    value = (value - 128) * contrast + 128;
    if (mode === "doc") {
      value = value >= threshold ? 255 : 0;
    } else if (value < 0) {
      value = 0;
    } else if (value > 255) {
      value = 255;
    }
    data[i] = value;
    data[i + 1] = value;
    data[i + 2] = value;
  }
  return imageData;
}

async function normalizeImage(file, displayName, filter) {
  const kind = detectImageKind(displayName, file.type);
  if (!kind) {
    throw userError(`Ảnh "${displayName}" không thuộc định dạng JPG, PNG hoặc WebP.`);
  }

  const filterMode = filter && (filter.mode === "gray" || filter.mode === "doc") ? filter.mode : "color";

  if (filterMode !== "color") {
    let decoded;
    try {
      decoded = await decodeImageOriented(file);
    } catch (error) {
      throw userError(`Không đọc được ảnh "${displayName}". File có thể bị hỏng hoặc không đúng định dạng.`);
    }
    try {
      const naturalWidth = decoded.width;
      const naturalHeight = decoded.height;
      if (!naturalWidth || !naturalHeight) {
        throw userError(`Ảnh "${displayName}" không có kích thước hợp lệ.`);
      }
      const maxSide = getMaxNormalizedImageSide();
      const scale = Math.min(1, maxSide / Math.max(naturalWidth, naturalHeight));
      const width = Math.max(1, Math.round(naturalWidth * scale));
      const height = Math.max(1, Math.round(naturalHeight * scale));
      const canvas = drawImageOnCanvas(decoded.source, width, height, true);
      let blob;
      try {
        const c2d = getCanvasContext(canvas, true);
        const frame = c2d.getImageData(0, 0, canvas.width, canvas.height);
        applyScanFilter(frame, { mode: filterMode, level: filter.level, brightness: filter.brightness });
        c2d.putImageData(frame, 0, 0);
        blob = await canvasToBlob(canvas, "image/png");
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return { name: displayName, kind: "png", bytes, width, height };
    } finally {
      decoded.release();
    }
  }

  let originalBytes;
  try {
    originalBytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw userError(`Không đọc được ảnh "${displayName}".`);
  }

  let source;
  try {
    source = await loadImageSource(file);
  } catch (error) {
    throw userError(`Không đọc được ảnh "${displayName}". File có thể bị hỏng hoặc không đúng định dạng.`);
  }

  try {
    const { img } = source;
    const naturalWidth = img.naturalWidth || img.width;
    const naturalHeight = img.naturalHeight || img.height;
    if (!naturalWidth || !naturalHeight) {
      throw userError(`Ảnh "${displayName}" không có kích thước hợp lệ.`);
    }

    const maxSide = getMaxNormalizedImageSide();

    if (kind === "webp") {
      const scale = Math.min(1, maxSide / Math.max(naturalWidth, naturalHeight));
      const width = Math.max(1, Math.round(naturalWidth * scale));
      const height = Math.max(1, Math.round(naturalHeight * scale));
      const canvas = drawImageOnCanvas(img, width, height, false);
      let blob;
      try {
        blob = await canvasToBlob(canvas, "image/png");
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return { name: displayName, kind: "png", bytes, width, height };
    }

    if (kind === "jpeg") {
      const orientation = getJpegOrientation(originalBytes);
      const needsCanvas = orientation !== 1 || Math.max(naturalWidth, naturalHeight) > maxSide;
      if (!needsCanvas) {
        return { name: displayName, kind: "jpeg", bytes: originalBytes, width: naturalWidth, height: naturalHeight };
      }
      const scale = Math.min(1, maxSide / Math.max(naturalWidth, naturalHeight));
      const width = Math.max(1, Math.round(naturalWidth * scale));
      const height = Math.max(1, Math.round(naturalHeight * scale));
      const canvas = drawImageOnCanvas(img, width, height, true);
      let blob;
      try {
        blob = await canvasToBlob(canvas, "image/jpeg", 0.92);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return { name: displayName, kind: "jpeg", bytes, width, height };
    }

    return { name: displayName, kind: "png", bytes: originalBytes, width: naturalWidth, height: naturalHeight };
  } finally {
    source.release();
  }
}

export async function imagesToPdf(items, options = {}, { onProgress, signal } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw userError("Hãy chọn ít nhất một ảnh để tạo PDF.");
  }

  const pageSize = ["a4", "letter", "fit"].includes(options.pageSize) ? options.pageSize : "a4";
  const orientation = options.orientation === "landscape" ? "landscape" : "portrait";
  const parsedMargin = Number(options.margin);
  const margin = Number.isFinite(parsedMargin) ? Math.max(0, Math.min(120, parsedMargin)) : 36;

  const { PDFDocument } = getPdfLib();
  try {
    const outputDoc = await PDFDocument.create();
    setOutputMetadata(outputDoc);
    const total = items.length;

    for (let index = 0; index < total; index += 1) {
      ensureActive(signal);
      const item = items[index];
      const file = item && item.file ? item.file : item;
      const displayName = (item && item.name) || file.name || `ảnh ${index + 1}`;
      const basePercent = 2 + (index / total) * 84;
      report(onProgress, basePercent, `Đang xử lý ảnh ${index + 1}/${total}…`);

      const normalized = await normalizeImage(file, displayName, item && item.filter);
      ensureActive(signal);

      let embedded;
      try {
        embedded =
          normalized.kind === "jpeg"
            ? await outputDoc.embedJpg(normalized.bytes)
            : await outputDoc.embedPng(normalized.bytes);
      } catch (error) {
        throw userError(`Không nhúng được ảnh "${displayName}": ${toFriendlyError(error).message}`);
      }

      const imageWidth = normalized.width;
      const imageHeight = normalized.height;

      if (pageSize === "fit") {
        const pointsPerPixel = PDF_POINTS_PER_INCH / PDF2IMG_DPI;
        const drawWidth = imageWidth * pointsPerPixel;
        const drawHeight = imageHeight * pointsPerPixel;
        const page = outputDoc.addPage([drawWidth + margin * 2, drawHeight + margin * 2]);
        page.drawImage(embedded, { x: margin, y: margin, width: drawWidth, height: drawHeight });
      } else {
        let [pageWidth, pageHeight] = PAGE_SIZES[pageSize];
        if (orientation === "landscape") {
          [pageWidth, pageHeight] = [pageHeight, pageWidth];
        }
        const contentWidth = pageWidth - margin * 2;
        const contentHeight = pageHeight - margin * 2;
        if (contentWidth <= 1 || contentHeight <= 1) {
          throw userError("Lề quá lớn so với khổ giấy đã chọn. Hãy giảm lề hoặc chọn khổ lớn hơn.");
        }
        const scale = Math.min(contentWidth / imageWidth, contentHeight / imageHeight);
        const drawWidth = imageWidth * scale;
        const drawHeight = imageHeight * scale;
        const page = outputDoc.addPage([pageWidth, pageHeight]);
        page.drawImage(embedded, {
          x: (pageWidth - drawWidth) / 2,
          y: (pageHeight - drawHeight) / 2,
          width: drawWidth,
          height: drawHeight,
        });
      }

      ensureActive(signal);
      report(onProgress, 2 + ((index + 1) / total) * 84, `Đã xử lý ${index + 1}/${total} ảnh`);
      await yieldToMain();
    }

    ensureActive(signal);
    report(onProgress, 90, "Đang tạo file PDF…");
    const bytes = await outputDoc.save();
    report(onProgress, 100, "Hoàn tất");
    return { bytes, pageCount: total };
  } catch (error) {
    throw toFriendlyError(error);
  }
}

/* -------------------------- 4. PDF → IMAGES -------------------------- */

export async function loadPdfDocument(sourceBytes) {
  const bytes = toUint8Array(sourceBytes);
  let task;
  try {
    task = pdfjsLib.getDocument({
      data: bytes.slice(),
      isEvalSupported: false,
    });
  } catch (error) {
    throw toFriendlyError(error);
  }
  try {
    const doc = await task.promise;
    return { task, doc };
  } catch (error) {
    try {
      await task.destroy();
    } catch (destroyError) {
      // The task may already be torn down after a failed load.
    }
    throw toFriendlyError(error);
  }
}

export async function destroyPdfDocument(handle) {
  if (!handle || !handle.task) return;
  try {
    await handle.task.destroy();
  } catch (error) {
    // Ignore teardown races while another operation is replacing the document.
  }
}

export async function getPdfPageInfo(pdfDoc, pageNumber = 1) {
  let page;
  try {
    page = await pdfDoc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    return { width: viewport.width, height: viewport.height, rotation: normalizeAngle(page.rotate) };
  } catch (error) {
    throw toFriendlyError(error);
  } finally {
    if (page) {
      try {
        page.cleanup();
      } catch (error) {
        // Ignore page cleanup errors.
      }
    }
  }
}

export async function renderPdfPageToCanvas(pdfDoc, pageNumber, options = {}) {
  const maxWidth = Number(options.maxWidth) > 0 ? Number(options.maxWidth) : 180;
  const maxHeight = Number(options.maxHeight) > 0 ? Number(options.maxHeight) : 230;
  const scaleCap = Number(options.scaleCap) > 0 ? Number(options.scaleCap) : 1;
  const rotationDelta = normalizeAngle(options.rotationDelta || 0);
  const background = options.background || "#ffffff";

  let page;
  try {
    page = await pdfDoc.getPage(pageNumber);
    const rotation = normalizeAngle((Number(page.rotate) || 0) + rotationDelta);
    const unscaled = page.getViewport({ scale: 1, rotation });
    if (!unscaled.width || !unscaled.height) {
      throw userError("Trang PDF không có kích thước hợp lệ.");
    }
    const scale = Math.max(0.01, Math.min(maxWidth / unscaled.width, maxHeight / unscaled.height, scaleCap));
    const viewport = page.getViewport({ scale, rotation });

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = getCanvasContext(canvas, false);
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const renderTask = page.render({ canvasContext: ctx, viewport, background });
    await renderTask.promise;
    return canvas;
  } catch (error) {
    throw toFriendlyError(error);
  } finally {
    if (page) {
      try {
        page.cleanup();
      } catch (error) {
        // Ignore page cleanup errors.
      }
    }
  }
}

export function estimatePdfImagePixels(pageInfo, quality) {
  const factor = [1, 1.5, 2].includes(Number(quality)) ? Number(quality) : 1.5;
  const scale = (PDF2IMG_DPI / PDF_POINTS_PER_INCH) * factor;
  return {
    width: Math.max(1, Math.round(pageInfo.width * scale)),
    height: Math.max(1, Math.round(pageInfo.height * scale)),
  };
}

export async function renderPdfToImages(sourceBytes, options = {}, { onProgress, signal } = {}) {
  const format = options.format === "jpg" ? "jpg" : "png";
  const quality = [1, 1.5, 2].includes(Number(options.quality)) ? Number(options.quality) : 1.5;
  const safeBase = sanitizeBaseName(options.baseName, "tai-lieu-anh");
  const JSZip = getJSZip();
  const zip = new JSZip();
  const entries = [];

  const mobile = isLikelyMobile();
  const maxPixels = mobile ? 12_000_000 : 24_000_000;
  const maxSide = mobile ? 6000 : 8192;
  const mime = format === "jpg" ? "image/jpeg" : "image/png";
  let clampedPages = 0;

  let handle = null;
  try {
    report(onProgress, 2, "Đang đọc PDF…");
    handle = await loadPdfDocument(sourceBytes);
    ensureActive(signal);
    const pdfDoc = handle.doc;
    const numPages = pdfDoc.numPages;
    if (!numPages) throw userError("PDF không có trang nào để xuất ảnh.");

    const numberWidth = Math.max(2, String(numPages).length);

    for (let pageNumber = 1; pageNumber <= numPages; pageNumber += 1) {
      ensureActive(signal);
      report(onProgress, 2 + ((pageNumber - 1) / numPages) * 72, `Đang xuất trang ${pageNumber}/${numPages}…`);

      let page;
      let canvas = null;
      try {
        page = await pdfDoc.getPage(pageNumber);
        const scaleFactor = (PDF2IMG_DPI / PDF_POINTS_PER_INCH) * quality;
        const baseViewport = page.getViewport({ scale: 1 });
        const desiredWidth = baseViewport.width * scaleFactor;
        const desiredHeight = baseViewport.height * scaleFactor;
        const areaScale = Math.sqrt(maxPixels / Math.max(1, desiredWidth * desiredHeight));
        const sideScale = Math.min(maxSide / desiredWidth, maxSide / desiredHeight);
        const clampScale = Math.min(1, areaScale, sideScale);
        if (clampScale < 0.999) clampedPages += 1;

        const viewport = page.getViewport({ scale: scaleFactor * clampScale });
        canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        const ctx = getCanvasContext(canvas, false);
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const renderTask = page.render({ canvasContext: ctx, viewport, background: "#ffffff" });
        try {
          await renderTask.promise;
        } catch (error) {
          if (error && error.name === "RenderingCancelledException") throw abortError();
          throw error;
        }
        ensureActive(signal);

        const blob = await canvasToBlob(canvas, mime, format === "jpg" ? 0.92 : undefined);
        const entryName = `${safeBase}-${String(pageNumber).padStart(numberWidth, "0")}.${format}`;
        zip.file(entryName, blob);
        entries.push(entryName);
      } finally {
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
        }
        if (page) {
          try {
            page.cleanup();
          } catch (error) {
            // Ignore page cleanup errors.
          }
        }
      }

      report(onProgress, 2 + (pageNumber / numPages) * 72, `Đã xuất ${pageNumber}/${numPages} trang`);
      await yieldToMain();
    }

    ensureActive(signal);
    report(onProgress, 78, "Đang đóng gói ZIP…");
    const blob = await zip.generateAsync(
      { type: "blob", mimeType: "application/zip", compression: "STORE" },
      (metadata) => {
        if (metadata && typeof metadata.percent === "number") {
          report(onProgress, 78 + Math.min(100, metadata.percent) * 0.22, "Đang đóng gói ZIP…");
        }
      }
    );
    ensureActive(signal);
    report(onProgress, 100, "Hoàn tất");

    return {
      blob,
      filename: `${safeBase}.zip`,
      entries,
      pageCount: numPages,
      clampedPages,
      format,
      quality,
    };
  } catch (error) {
    throw toFriendlyError(error);
  } finally {
    if (handle) await destroyPdfDocument(handle);
  }
}
