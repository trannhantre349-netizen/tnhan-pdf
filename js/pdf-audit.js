import * as core from "./pdf-core.js";
import * as security from "./pdf-security.js";

const TOOL = "audit";
const PAGE_SIZE = 50;
const MAX_FILES = 200;
const ACTIVE_SHORT = {
  javascript: "JavaScript",
  js: "JS",
  openAction: "OpenAction",
  aa: "AA",
  launch: "Launch",
  embeddedFile: "File nhúng",
};
const SIZE_PRESETS = [
  ["A4", 595.28, 841.89],
  ["A3", 841.89, 1190.55],
  ["A5", 419.53, 595.28],
  ["Letter", 612, 792],
];

let ctx = null;
const state = {
  items: [],
  results: [],
  running: false,
  page: 0,
  seq: 0,
};

/* ------------------------------- Helpers ------------------------------- */

function $(selector, root = document) {
  return root.querySelector(selector);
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

function checkAbort(signal) {
  if (signal && signal.aborted) {
    const error = new Error("Đã hủy xử lý.");
    error.name = "AbortError";
    throw error;
  }
}

function yieldToMain() {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

function getPdfLib() {
  const lib = globalThis.PDFLib;
  if (!lib || typeof lib.PDFDocument !== "function") {
    const error = new Error("Thư viện PDF-lib chưa được tải. Hãy tải lại trang rồi thử lại.");
    error.name = "UserFacingError";
    throw error;
  }
  return lib;
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function csvCell(value) {
  const text = String(value == null ? "" : value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/* --------------------------- PDF structure read --------------------------- */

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

function pageBox(page, doc, lib, name) {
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

function pageRotation(page, doc, lib) {
  try {
    const raw = page.node.get(lib.PDFName.of("Rotate"));
    const value = raw ? doc.context.lookup(raw) : null;
    let deg = Math.round(pdfNumberValue(value)) || 0;
    deg = ((deg % 360) + 360) % 360;
    return deg;
  } catch (error) {
    return 0;
  }
}

// Đo khổ trang: ưu tiên CropBox, hoán đổi rộng/cao khi /Rotate 90|270,
// rồi xếp khổ chuẩn (±5pt) và hướng dọc/ngang.
function pageSizeLabel(page, doc, lib) {
  const box = pageBox(page, doc, lib, "CropBox") || pageBox(page, doc, lib, "MediaBox");
  if (!box) return { key: "?", label: "—" };
  let w = Math.abs(box[2] - box[0]);
  let h = Math.abs(box[3] - box[1]);
  const rot = pageRotation(page, doc, lib);
  if (rot === 90 || rot === 270) {
    const t = w;
    w = h;
    h = t;
  }
  for (const [name, a, b] of SIZE_PRESETS) {
    if (Math.abs(w - a) <= 5 && Math.abs(h - b) <= 5) {
      return { key: `${name}-p`, label: `${name} dọc` };
    }
    if (Math.abs(w - b) <= 5 && Math.abs(h - a) <= 5) {
      return { key: `${name}-l`, label: `${name} ngang` };
    }
  }
  const rw = Math.round(w);
  const rh = Math.round(h);
  const orient = w > h ? "ngang" : "dọc";
  return { key: `custom-${rw}x${rh}-${orient}`, label: `${rw}×${rh}pt ${orient}` };
}

function countAnnotations(page, doc) {
  try {
    const raw = page.node.get(globalThis.PDFLib.PDFName.of("Annots"));
    const arr = raw ? doc.context.lookup(raw) : null;
    return arr && typeof arr.size === "function" ? arr.size() : 0;
  } catch (error) {
    return 0;
  }
}

function readMetaFields(doc) {
  const found = [];
  const push = (label, fn) => {
    try {
      const value = fn();
      if (value != null && String(value).trim()) {
        const text = String(value).trim().replace(/\s+/g, " ");
        found.push(`${label}: ${text.length > 48 ? `${text.slice(0, 48)}…` : text}`);
      }
    } catch (error) {
      // Bỏ qua trường lỗi.
    }
  };
  push("Title", () => doc.getTitle());
  push("Author", () => doc.getAuthor());
  push("Creator", () => doc.getCreator());
  return found;
}

function friendlyLoadError(error) {
  try {
    return core.toFriendlyError(error).message || "Không đọc được file.";
  } catch (e) {
    return "Không đọc được file.";
  }
}

/* ------------------------------ Audit one ------------------------------ */

async function auditFile(file, { signal } = {}) {
  const row = {
    name: file.name || "tai-lieu.pdf",
    sizeKB: file.size ? Math.max(1, Math.round((file.size / 1024) * 10) / 10) : 0,
    version: "",
    pages: 0,
    sizeLabel: "—",
    mixed: "Không",
    protected: "",
    signature: "Không",
    formFields: "",
    annots: "",
    metadata: "—",
    xmp: "Không",
    active: "—",
    status: "Chờ",
    note: "",
    _keys: [],
  };
  checkAbort(signal);

  // 1) Header %PDF-1.x đọc trực tiếp từ byte đầu file.
  let headText = "";
  try {
    const head = new Uint8Array(await file.slice(0, 2048).arrayBuffer());
    headText = new TextDecoder("latin1").decode(head);
  } catch (error) {
    headText = "";
  }
  const versionMatch = headText.match(/%PDF-(\d+\.\d+)/);
  if (!versionMatch) {
    row.status = "Lỗi";
    row.note = "Thiếu header %PDF- (không phải PDF)";
    return row;
  }
  row.version = versionMatch[1];

  const bytes = new Uint8Array(await file.arrayBuffer());
  checkAbort(signal);

  // 2) Byte-scan chữ ký số / thành phần tự động / gợi ý /Encrypt.
  const scan = security.scanPdfBytes(bytes);
  row.signature = scan.signature.suspected ? "Có (dấu hiệu)" : "Không";
  const activeLabels = [];
  (scan.active || []).forEach((item) => {
    const short = ACTIVE_SHORT[item.key] || item.label;
    if (!activeLabels.includes(short)) activeLabels.push(short);
  });
  row.active = activeLabels.length ? activeLabels.join(", ") : "—";
  row._keys = (scan.active || []).map((item) => item.key);
  const encryptHint = security.countPdfToken(bytes, "/Encrypt") > 0;

  // 3) Thử nạp pdf-lib; nếu lỗi mã hóa thì thử ignoreEncryption để vẫn đọc cấu trúc.
  const lib = getPdfLib();
  let doc = null;
  let loadError = null;
  let usedIgnoreEncryption = false;
  const loadAndValidate = async (options) => {
    const loaded = await lib.PDFDocument.load(bytes, options);
    // pdf-lib load() khá khoan dung — buộc đọc cây trang để phát hiện file hỏng sớm.
    loaded.getPageCount();
    return loaded;
  };
  try {
    doc = await loadAndValidate();
  } catch (firstError) {
    loadError = firstError;
    try {
      doc = await loadAndValidate({ ignoreEncryption: true });
      usedIgnoreEncryption = true;
    } catch (secondError) {
      loadError = secondError;
      doc = null;
    }
  }
  checkAbort(signal);

  if (!doc) {
    const looksEncrypted =
      encryptHint ||
      (loadError && /encrypt/i.test(String(loadError && loadError.message)));
    if (looksEncrypted) {
      row.status = "Mã hóa";
      row.protected = "Có (Mã hóa)";
      row.note = "Có thiết lập bảo vệ (Mã hóa) — không đọc được cấu trúc";
    } else {
      row.status = "Lỗi";
      row.note = friendlyLoadError(loadError);
    }
    return row;
  }

  let encrypted = false;
  try {
    const flag = doc.isEncrypted;
    encrypted = typeof flag === "function" ? Boolean(flag.call(doc)) : Boolean(flag);
  } catch (error) {
    encrypted = false;
  }
  if (!encrypted) encrypted = usedIgnoreEncryption || encryptHint;
  row.protected = encrypted ? "Có (Mã hóa)" : "—";

  const notes = [];
  try {
    const pages = doc.getPages();
    row.pages = pages.length;
    if (pages.length) {
      const keys = new Set();
      let firstLabel = "";
      pages.forEach((page) => {
        const info = pageSizeLabel(page, doc, lib);
        keys.add(info.key);
        if (!firstLabel) firstLabel = info.label;
      });
      if (keys.size === 1) {
        row.sizeLabel = firstLabel;
      } else {
        row.sizeLabel = "Hỗn hợp";
        row.mixed = "Có";
      }
    }
  } catch (error) {
    notes.push("Không đọc được khổ trang");
  }

  try {
    const form = doc.getForm();
    const fields = form.getFields();
    row.formFields = String(fields.length);
  } catch (error) {
    row.formFields = "—";
  }

  try {
    let annots = 0;
    doc.getPages().forEach((page) => {
      annots += countAnnotations(page, doc);
    });
    row.annots = String(annots);
  } catch (error) {
    row.annots = "—";
  }

  try {
    const meta = readMetaFields(doc);
    row.metadata = meta.length ? meta.join(", ") : "—";
  } catch (error) {
    row.metadata = "—";
  }

  try {
    row.xmp = security.hasXmpMetadata(doc, lib) ? "Có" : "Không";
  } catch (error) {
    row.xmp = "Không";
  }

  row.status = encrypted ? "Mã hóa" : "OK";
  if (encrypted) notes.push("Có thiết lập bảo vệ (Mã hóa)");
  row.note = notes.join("; ");
  return row;
}

/* --------------------------- Report builders --------------------------- */

const REPORT_COLUMNS = [
  "Tên file",
  "Dung lượng (KB)",
  "Phiên bản PDF",
  "Số trang",
  "Khổ trang",
  "Trộn khổ/hướng",
  "Thiết lập bảo vệ",
  "Chữ ký số",
  "Số trường Form",
  "Annotation/Ghi chú",
  "Metadata",
  "XMP",
  "JS / OpenAction / File nhúng",
  "Trạng thái",
  "Ghi chú",
];

function rowCells(row) {
  return [
    row.name,
    row.sizeKB,
    row.version,
    row.pages,
    row.sizeLabel,
    row.mixed,
    row.protected,
    row.signature,
    row.formFields,
    row.annots,
    row.metadata,
    row.xmp,
    row.active,
    row.status,
    row.note,
  ];
}

function buildCsv(rows) {
  const lines = [REPORT_COLUMNS.map(csvCell).join(",")];
  rows.forEach((row) => {
    lines.push(rowCells(row).map(csvCell).join(","));
  });
  return "﻿" + lines.join("\r\n") + "\r\n";
}

function computeKpis(rows) {
  return {
    total: rows.length,
    pages: rows.reduce((sum, row) => sum + (Number(row.pages) || 0), 0),
    mixed: rows.filter((row) => row.mixed === "Có").length,
    signed: rows.filter((row) => String(row.signature).includes("Có")).length,
    issues: rows.filter((row) => row.status === "Lỗi" || row.protected).length,
    active: rows.filter((row) => row._keys && row._keys.length).length,
  };
}

function auditReportHtml(rows) {
  const kpis = computeKpis(rows);
  const kpiHtml = [
    ["Tổng file", kpis.total],
    ["Tổng trang", kpis.pages],
    ["Trộn khổ/hướng", kpis.mixed],
    ["Chữ ký số (dấu hiệu)", kpis.signed],
    ["Bảo vệ / Lỗi", kpis.issues],
    ["Có JS/OpenAction", kpis.active],
  ]
    .map(([label, value]) => `<div class="kpi"><span class="kpi-value">${escapeHtml(value)}</span><span class="kpi-label">${escapeHtml(label)}</span></div>`)
    .join("");
  const headHtml = REPORT_COLUMNS.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
  const bodyHtml = rows
    .map((row) => `<tr>${rowCells(row).map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`)
    .join("");
  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Báo cáo kiểm toán PDF</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;margin:24px;color:#102a43;background:#fff}
  h1{font-size:1.3rem;margin:0 0 4px}
  .sub{color:#627d98;font-size:.85rem;margin:0 0 16px}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:10px;margin-bottom:18px}
  .kpi{border:1px solid #d9e2ec;border-radius:10px;padding:10px 12px;background:#f0f4f8}
  .kpi-value{display:block;font-size:1.4rem;font-weight:700}
  .kpi-label{font-size:.78rem;color:#627d98}
  .table-wrap{overflow-x:auto}
  table{border-collapse:collapse;width:100%;font-size:.8rem}
  th,td{border:1px solid #d9e2ec;padding:6px 8px;text-align:left;vertical-align:top}
  th{background:#f0f4f8;position:sticky;top:0}
  @media print{body{margin:8mm}.kpis{break-inside:avoid}}
</style>
</head>
<body>
<h1>Báo cáo kiểm toán PDF</h1>
<p class="sub">Chỉ báo phát hiện nhanh trên cấu trúc file — không phải xác minh mật mã. Xử lý hoàn toàn cục bộ.</p>
<div class="kpis">${kpiHtml}</div>
<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>
</body>
</html>
`;
}

/* ------------------------------ Queue UI ------------------------------ */

function renderQueue() {
  const list = scope(TOOL, '[data-role="audit-list"]');
  const empty = scope(TOOL, '[data-role="audit-empty"]');
  if (!list) return;
  list.replaceChildren();
  state.items.forEach((item) => {
    const row = ctx.createEl("div", "batch-item");
    const info = ctx.createEl("div", "batch-item-info");
    const nameEl = ctx.createEl("span", "batch-item-name", item.name);
    nameEl.title = item.name;
    info.append(nameEl, ctx.createEl("span", "batch-item-meta", ctx.formatBytes(item.size)));
    const status = ctx.createEl("span", "batch-status", state.running ? "Chờ" : "Sẵn sàng");
    const remove = ctx.createEl("button", "btn btn-ghost btn-sm batch-item-remove", "Bỏ");
    remove.type = "button";
    remove.dataset.auditRemove = item.id;
    remove.disabled = state.running;
    row.append(info, status, remove);
    list.appendChild(row);
  });
  if (empty) empty.hidden = state.items.length > 0;
  updateButtons();
}

function updateButtons() {
  const runButton = scope(TOOL, '[data-action="audit-run"]');
  const clearButton = scope(TOOL, '[data-action="audit-clear"]');
  const cancelButton = scope(TOOL, '[data-action="audit-cancel"]');
  const exportWrap = scope(TOOL, '[data-role="audit-export-actions"]');
  const hasItems = state.items.length > 0;
  if (runButton) runButton.disabled = state.running || !hasItems;
  if (clearButton) clearButton.disabled = state.running || !hasItems;
  if (cancelButton) cancelButton.hidden = !state.running;
  if (exportWrap) {
    const hasResults = state.results.length > 0 && !state.running;
    exportWrap.hidden = !hasResults;
    exportWrap.querySelectorAll("button").forEach((button) => {
      button.disabled = !hasResults;
    });
  }
}

function setSummary(text) {
  setText(scope(TOOL, '[data-role="audit-summary"]'), text || "");
}

function addFiles(files) {
  if (state.running) return;
  const incoming = Array.from(files || []).filter(Boolean);
  if (!incoming.length) return;
  ctx.clearError(TOOL);
  ctx.clearResult(TOOL);
  let added = 0;
  let skipped = 0;
  const seen = new Set(state.items.map((item) => `${item.name}|${item.size}`));
  incoming.forEach((file) => {
    if (!ctx.isPdfFile(file)) {
      skipped += 1;
      return;
    }
    const key = `${file.name || ""}|${file.size || 0}`;
    if (seen.has(key) || state.items.length >= MAX_FILES) {
      skipped += 1;
      return;
    }
    seen.add(key);
    state.seq += 1;
    state.items.push({
      id: `a-${state.seq}`,
      file,
      name: file.name || `tai-lieu-${state.seq}.pdf`,
      size: file.size || 0,
    });
    added += 1;
  });
  renderQueue();
  if (skipped > 0) {
    ctx.showToast(`Đã thêm ${added} file; bỏ qua ${skipped} file trùng, không phải PDF hoặc vượt giới hạn ${MAX_FILES} file.`, "info");
  } else if (added > 0) {
    setSummary(`${state.items.length} file trong hàng đợi.`);
  }
}

function removeItem(id) {
  if (state.running) return;
  const index = state.items.findIndex((item) => item.id === id);
  if (index < 0) return;
  state.items.splice(index, 1);
  renderQueue();
}

function clearQueue() {
  if (state.running) return;
  state.items = [];
  state.results = [];
  state.page = 0;
  setSummary("");
  hideReport();
  renderQueue();
  ctx.clearError(TOOL);
  ctx.clearResult(TOOL);
  ctx.hideProgress(TOOL);
}

/* ------------------------------ Report UI ------------------------------ */

function hideReport() {
  const card = scope(TOOL, '[data-role="audit-report-card"]');
  if (card) card.hidden = true;
}

function renderKpis(rows) {
  const kpis = computeKpis(rows);
  const wrap = scope(TOOL, '[data-role="audit-kpis"]');
  if (!wrap) return;
  wrap.replaceChildren();
  [
    ["Tổng file", kpis.total],
    ["Tổng trang", kpis.pages],
    ["Trộn khổ/hướng", kpis.mixed],
    ["Chữ ký số", kpis.signed],
    ["Bảo vệ / Lỗi", kpis.issues],
    ["JS/OpenAction", kpis.active],
  ].forEach(([label, value]) => {
    const box = ctx.createEl("div", "audit-kpi");
    box.append(
      ctx.createEl("span", "audit-kpi-value", String(value)),
      ctx.createEl("span", "audit-kpi-label", label)
    );
    wrap.appendChild(box);
  });
}

function renderTable(rows) {
  const tbody = scope(TOOL, '[data-role="audit-tbody"]');
  const card = scope(TOOL, '[data-role="audit-report-card"]');
  const pageLabel = scope(TOOL, '[data-role="audit-page-label"]');
  if (!tbody || !card) return;
  tbody.replaceChildren();
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  state.page = Math.min(state.page, totalPages - 1);
  const slice = rows.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
  slice.forEach((row) => {
    const tr = ctx.createEl("tr");
    rowCells(row).forEach((cell, index) => {
      const td = ctx.createEl("td");
      td.textContent = String(cell == null ? "" : cell);
      if (index === REPORT_COLUMNS.length - 1 && row.note) td.title = row.note;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  if (pageLabel) {
    pageLabel.textContent = totalPages > 1 ? `Trang ${state.page + 1}/${totalPages}` : "";
  }
  card.hidden = rows.length === 0;
}

function renderReport(rows) {
  renderKpis(rows);
  renderTable(rows);
}

/* -------------------------------- Run -------------------------------- */

async function runAudit() {
  if (state.running || !ctx.ensureIdle()) return;
  if (!state.items.length) {
    ctx.showToast("Hãy thêm ít nhất một file PDF vào hàng đợi.", "info");
    return;
  }
  state.running = true;
  state.results = [];
  state.page = 0;
  hideReport();
  ctx.clearError(TOOL);
  ctx.clearResult(TOOL);
  renderQueue();
  updateButtons();

  const items = state.items.slice();
  try {
    await ctx.runJob(TOOL, async ({ signal, onProgress }) => {
      const rows = [];
      for (let index = 0; index < items.length; index += 1) {
        checkAbort(signal);
        const item = items[index];
        onProgress({
          percent: Math.round((index / items.length) * 96),
          label: `Đang kiểm toán ${index + 1}/${items.length}: ${item.name}`,
        });
        await yieldToMain();
        let row;
        try {
          row = await auditFile(item.file, { signal });
        } catch (error) {
          if (error && error.name === "AbortError") throw error;
          row = {
            name: item.name,
            sizeKB: item.size ? Math.round((item.size / 1024) * 10) / 10 : 0,
            version: "",
            pages: 0,
            sizeLabel: "—",
            mixed: "Không",
            protected: "",
            signature: "Không",
            formFields: "—",
            annots: "—",
            metadata: "—",
            xmp: "Không",
            active: "—",
            status: "Lỗi",
            note: core.toFriendlyError(error).message || "Lỗi không xác định",
            _keys: [],
          };
        }
        rows.push(row);
        state.results = rows;
        onProgress({
          percent: Math.round(((index + 1) / items.length) * 96),
          label: `Đã kiểm toán ${index + 1}/${items.length} file`,
        });
        await yieldToMain();
      }
      checkAbort(signal);
      state.results = rows;
      renderReport(rows);
      const kpis = computeKpis(rows);
      const csv = buildCsv(rows);
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      return {
        blob,
        filename: "kiem-toan-pdf.csv",
        meta: `${kpis.total} file · ${kpis.pages} trang · ${kpis.mixed} trộn khổ · ${kpis.signed} chữ ký · ${kpis.issues} bảo vệ/lỗi · ${ctx.formatBytes(blob.size)}`,
        toast: `Đã kiểm toán ${kpis.total} file! CSV đã sẵn sàng để tải.`,
      };
    });
  } finally {
    state.running = false;
    ctx.hideProgress(TOOL);
    if (state.results.length) renderReport(state.results);
    renderQueue();
    updateButtons();
  }
}

async function exportReport(kind) {
  if (state.running || !ctx.ensureIdle()) return;
  if (!state.results.length) {
    ctx.showToast("Hãy chạy kiểm toán trước khi xuất báo cáo.", "info");
    return;
  }
  const rows = state.results.slice();
  await ctx.runJob(TOOL, async () => {
    if (kind === "html") {
      const blob = new Blob([auditReportHtml(rows)], { type: "text/html;charset=utf-8" });
      return {
        blob,
        filename: "bao-cao-kiem-toan-pdf.html",
        meta: `${rows.length} file · báo cáo HTML độc lập (in PDF bằng Ctrl+P) · ${ctx.formatBytes(blob.size)}`,
        toast: "Đã tạo báo cáo HTML! Mở bằng trình duyệt rồi Ctrl+P để lưu PDF.",
      };
    }
    const blob = new Blob([buildCsv(rows)], { type: "text/csv;charset=utf-8" });
    return {
      blob,
      filename: "kiem-toan-pdf.csv",
      meta: `${rows.length} file · CSV UTF-8 BOM · ${ctx.formatBytes(blob.size)}`,
      toast: "Đã tạo file CSV kiểm toán!",
    };
  });
}

/* ------------------------------- Init -------------------------------- */

export function canGenerate(tool) {
  return tool === TOOL && state.items.length > 0 && !state.running;
}

export function init(api) {
  ctx = api;
  const input = document.getElementById("audit-input");
  if (input) {
    ctx.bindDropzone(TOOL, input, (files) => addFiles(files), "audit");
  }

  const runButton = scope(TOOL, '[data-action="audit-run"]');
  if (runButton) runButton.addEventListener("click", runAudit);
  const cancelButton = scope(TOOL, '[data-action="audit-cancel"]');
  if (cancelButton) cancelButton.addEventListener("click", () => ctx.cancelJob());
  const clearButton = scope(TOOL, '[data-action="audit-clear"]');
  if (clearButton) clearButton.addEventListener("click", clearQueue);
  const prevButton = scope(TOOL, '[data-action="audit-page-prev"]');
  const nextButton = scope(TOOL, '[data-action="audit-page-next"]');
  if (prevButton) {
    prevButton.addEventListener("click", () => {
      if (state.page > 0) {
        state.page -= 1;
        renderTable(state.results);
      }
    });
  }
  if (nextButton) {
    nextButton.addEventListener("click", () => {
      const total = Math.ceil(state.results.length / PAGE_SIZE);
      if (state.page < total - 1) {
        state.page += 1;
        renderTable(state.results);
      }
    });
  }
  const csvButton = scope(TOOL, '[data-action="audit-export-csv"]');
  if (csvButton) csvButton.addEventListener("click", () => exportReport("csv"));
  const htmlButton = scope(TOOL, '[data-action="audit-export-html"]');
  if (htmlButton) htmlButton.addEventListener("click", () => exportReport("html"));

  const list = scope(TOOL, '[data-role="audit-list"]');
  if (list) {
    list.addEventListener("click", (event) => {
      const button = event.target && event.target.closest ? event.target.closest("[data-audit-remove]") : null;
      if (button) removeItem(button.dataset.auditRemove);
    });
  }

  renderQueue();
  updateButtons();
}
