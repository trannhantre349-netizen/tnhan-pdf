import * as core from "./pdf-core.js";

/* ==========================================================================
   Mật khẩu PDF (đặt / gỡ mật khẩu mở file) bằng qpdf-wasm.
   - Bộ xử lý tải theo yêu cầu (lazy-load), lưu trong cache riêng của SW.
   - Mọi xử lý diễn ra cục bộ: file + mật khẩu chỉ nằm trong MEMFS của wasm,
     được xóa sạch trong finally; mật khẩu không bao giờ bị ghi log.
   ========================================================================== */

const ENGINE_JS = "./vendor/qpdf.js";
const ENGINE_WASM = "./vendor/qpdf.wasm";

/* Đường dẫn file tạm trong MEMFS của wasm. */
const FS_IN = "/tnhan-input.pdf";
const FS_OUT = "/tnhan-output.pdf";
const FS_PW = "/tnhan-password.txt";

const PROTECT_NAME = "tai-lieu-bao-mat";
const REMOVE_NAME = "tai-lieu-go-mat-khau";

let ctx = null;

const state = {
  file: null,
  bytes: null,
  handle: null,
  numPages: 0,
  token: 0,
};

let previewSeq = 0;

/* Trạng thái nạp bộ xử lý: idle -> loading -> ready | failed */
let engineState = "idle";
let engineModule = null;
let enginePromise = null;
let engineFailure = null;

/* Ghi đè console để bắt stdout/stderr của qpdf mà không in ra ngoài. */
let savedLog = null;
let savedWarn = null;

/* ------------------------------- Helpers ------------------------------- */

function $(selector, root = document) {
  return root.querySelector(selector);
}

function panel() {
  return document.getElementById("panel-crypto");
}

function scope(selector) {
  const node = panel();
  return node ? node.querySelector(selector) : null;
}

function setRole(name, text) {
  const node = scope(`[data-role="${name}"]`);
  if (node) node.textContent = String(text == null ? "" : text);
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
  const value = Math.max(0, Math.min(100, percent));
  onProgress({ percent: value, label });
}

function baseFromName(name, suffix) {
  const cleaned = core.sanitizeBaseName(ctx.removeExtension(name || ""), "tai-lieu");
  return `${cleaned}-${suffix}`;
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

function setLoadingView(text) {
  const drop = document.getElementById("crypto-dropzone-wrap");
  const loading = document.getElementById("crypto-loading");
  const workspace = document.getElementById("crypto-workspace");
  if (drop) drop.hidden = true;
  if (workspace) workspace.hidden = true;
  if (loading) loading.hidden = false;
  setRole("crypto-loading-text", text);
}

function setWorkspaceView() {
  const drop = document.getElementById("crypto-dropzone-wrap");
  const loading = document.getElementById("crypto-loading");
  const workspace = document.getElementById("crypto-workspace");
  if (drop) drop.hidden = true;
  if (loading) loading.hidden = true;
  if (workspace) workspace.hidden = false;
}

function restoreDropzoneView() {
  const drop = document.getElementById("crypto-dropzone-wrap");
  const loading = document.getElementById("crypto-loading");
  const workspace = document.getElementById("crypto-workspace");
  if (loading) loading.hidden = true;
  if (workspace) workspace.hidden = true;
  if (drop) drop.hidden = false;
}

function setDocBar(file, numPages) {
  setRole("doc-name", file.name || "tai-lieu.pdf");
  setRole("doc-detail", numPages ? `${numPages} trang · ${ctx.formatBytes(file.size)}` : ctx.formatBytes(file.size));
}

function showLoadError(message) {
  ctx.setError("crypto-load", message);
  ctx.showToast(message, "error");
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

function currentMode() {
  const node = document.querySelector('input[name="crypto-mode"]:checked');
  return node && node.value === "remove" ? "remove" : "protect";
}

function valOf(selector) {
  const node = $(selector);
  return node ? node.value : "";
}

/* --------------------------- Bộ xử lý qpdf-wasm --------------------------- */

function hasWebAssembly() {
  return typeof WebAssembly === "object" && WebAssembly !== null && typeof WebAssembly.instantiate === "function";
}

function patchConsole() {
  if (!savedWarn) savedWarn = console.warn.bind(console);
  if (!savedLog) savedLog = console.log.bind(console);
  const sink = [];
  const collect = (...args) => {
    let text = "";
    try {
      text = args.map((value) => (typeof value === "string" ? value : String(value))).join(" ");
    } catch (error) {
      text = "";
    }
    if (text) sink.push(text);
  };
  // Không chuyển tiếp ra console để tránh lộ nội dung nhạy cảm (mật khẩu).
  console.warn = collect;
  console.log = collect;
  return sink;
}

function restoreConsole() {
  if (savedWarn) console.warn = savedWarn;
  if (savedLog) console.log = savedLog;
}

function loadEngineScript() {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.Module === "function") {
      resolve();
      return;
    }
    const script = document.createElement("script");
    script.src = ENGINE_JS;
    script.async = true;
    script.addEventListener("load", () => resolve());
    script.addEventListener("error", () =>
      reject(userError("Không tải được bộ xử lý mã hóa PDF. Hãy kiểm tra kết nối mạng rồi thử lại."))
    );
    document.head.appendChild(script);
  });
}

function normalizeEngineError(error) {
  if (error && error.name === "UserFacingError") return error;
  return userError(
    "Không khởi động được bộ xử lý mã hóa PDF trên trình duyệt này. Hãy cập nhật trình duyệt (hoặc dùng Chrome / Edge / Safari mới hơn) rồi thử lại."
  );
}

function updateEngineHint() {
  const hint = scope('[data-role="crypto-engine-hint"]');
  if (!hint) return;
  if (engineState === "ready") {
    hint.textContent = "Bộ xử lý mã hóa đã sẵn sàng. Mọi xử lý diễn ra trên máy của bạn.";
  } else if (engineState === "loading") {
    hint.textContent = "Đang tải bộ xử lý mã hóa (chỉ tải một lần)…";
  } else if (engineState === "failed") {
    hint.textContent = (engineFailure && engineFailure.message) || "Không tải được bộ xử lý mã hóa.";
  } else {
    hint.textContent = "Bộ xử lý mã hóa sẽ tự tải một lần khi bạn mở công cụ này.";
  }
}

function ensureEngine() {
  if (engineModule) return Promise.resolve(engineModule);
  if (enginePromise) return enginePromise;
  engineState = "loading";
  updateEngineHint();
  enginePromise = (async () => {
    if (!hasWebAssembly()) {
      throw userError(
        "Trình duyệt này không hỗ trợ WebAssembly nên không thể xử lý mật khẩu PDF. Hãy cập nhật trình duyệt rồi thử lại."
      );
    }
    await loadEngineScript();
    const factory = globalThis.Module;
    if (typeof factory !== "function") {
      throw userError("Không nạp được bộ xử lý mã hóa PDF. Hãy tải lại trang rồi thử lại.");
    }
    // locateFile trả đường dẫn tương đối để chạy đúng cả khi deploy ở subpath.
    const config = { locateFile: () => ENGINE_WASM };
    patchConsole();
    try {
      const ready = factory(config);
      await ready;
    } catch (error) {
      throw normalizeEngineError(error);
    } finally {
      restoreConsole();
    }
    if (typeof config.callMain !== "function" || !config.FS) {
      throw userError("Bộ xử lý mã hóa PDF không sẵn sàng. Hãy tải lại trang rồi thử lại.");
    }
    engineModule = config;
    engineState = "ready";
    engineFailure = null;
    updateEngineHint();
    return config;
  })();
  enginePromise = enginePromise.catch((error) => {
    engineState = "failed";
    engineFailure = error;
    enginePromise = null;
    engineModule = null;
    updateEngineHint();
    throw error;
  });
  return enginePromise;
}

function fsExists(fs, path) {
  try {
    const data = fs.readFile(path);
    return Boolean(data) && data.length > 0;
  } catch (error) {
    return false;
  }
}

function cleanupMemfs(fs) {
  [FS_IN, FS_OUT, FS_PW].forEach((path) => {
    try {
      fs.unlink(path);
    } catch (error) {
      // File chưa tồn tại thì bỏ qua.
    }
  });
}

function describeFailure(lines, mode) {
  const text = lines.join(" ").toLowerCase();
  if (text.includes("invalid password") || text.includes("password")) {
    return mode === "remove"
      ? "Mật khẩu không đúng. Hãy kiểm tra lại mật khẩu gốc của file rồi thử lại."
      : "Không đặt được mật khẩu cho file này. Hãy thử lại.";
  }
  if (text.includes("not a pdf") || text.includes("is not a pdf") || text.includes("unable to find trailer")) {
    return "File đã chọn không đúng định dạng PDF hoặc đã bị hỏng.";
  }
  return mode === "remove"
    ? "Không gỡ được mật khẩu. Hãy kiểm tra lại file và mật khẩu gốc."
    : "Không đặt được mật khẩu cho file này.";
}

function encodePassword(password) {
  return new TextEncoder().encode(password);
}

function hasAscii(bytes, marker) {
  const limit = bytes.length - marker.length;
  outer: for (let i = 0; i <= limit; i += 1) {
    for (let j = 0; j < marker.length; j += 1) {
      if (bytes[i + j] !== marker.charCodeAt(j)) continue outer;
    }
    return true;
  }
  return false;
}

/*
 * Chạy qpdf trong MEMFS. `buildArgs()` dựng mảng tham số (đường dẫn MEMFS),
 * `password` (nếu có) được ghi ra file và truyền bằng --password-file.
 * Trả về Uint8Array của file kết quả (đã copy ra khỏi heap).
 */
async function runQpdf({ inputBytes, password, buildArgs, mode, signal }) {
  const module = await ensureEngine();
  checkAbort(signal);
  const fs = module.FS;
  let lines = [];
  cleanupMemfs(fs);
  try {
    fs.writeFile(FS_IN, inputBytes.slice());
    if (password != null) fs.writeFile(FS_PW, encodePassword(password));
    checkAbort(signal);

    const args = buildArgs();
    const sink = patchConsole();
    try {
      module.callMain(args);
    } catch (error) {
      // callMain có thể throw khi wasm dừng; thành/bại xác định bằng file kết quả.
    } finally {
      restoreConsole();
      lines = sink;
    }

    if (!fsExists(fs, FS_OUT)) {
      throw userError(describeFailure(lines, mode));
    }
    return fs.readFile(FS_OUT).slice();
  } finally {
    cleanupMemfs(fs);
    if (lines) lines.length = 0;
  }
}

async function protectPdf(inputBytes, password, { signal, onProgress } = {}) {
  report(onProgress, 12, "Đang nạp bộ xử lý mã hóa…");
  const out = await runQpdf({
    inputBytes,
    password,
    mode: "protect",
    signal,
    buildArgs: () => ["--encrypt", password, password, "256", "--", FS_IN, FS_OUT],
  });
  checkAbort(signal);
  report(onProgress, 82, "Đang kiểm tra file kết quả…");
  if (!hasAscii(out, "/Encrypt")) {
    throw userError("Không xác nhận được file đã được mã hóa. Hãy thử lại.");
  }
  return out;
}

async function removePdfPassword(inputBytes, password, { signal, onProgress } = {}) {
  report(onProgress, 12, "Đang nạp bộ xử lý mã hóa…");
  const out = await runQpdf({
    inputBytes,
    password,
    mode: "remove",
    signal,
    buildArgs: () => [`--password-file=${FS_PW}`, "--decrypt", FS_IN, FS_OUT],
  });
  checkAbort(signal);
  report(onProgress, 82, "Đang kiểm tra file kết quả…");
  if (hasAscii(out, "/Encrypt")) {
    throw userError("File vẫn còn được mã hóa. Hãy kiểm tra lại mật khẩu gốc.");
  }
  // Mở thử bằng trình đọc PDF để chắc chắn file đã gỡ mật khẩu thành công.
  const handle = await core.loadPdfDocument(out);
  try {
    if (!handle.doc.numPages) throw userError("File kết quả không có trang nào.");
  } finally {
    await core.destroyPdfDocument(handle);
  }
  return out;
}

/* ------------------------------ Xem trước ------------------------------ */

async function renderPreview(pageNumber) {
  const st = state;
  if (!st.handle) return;
  const token = st.token;
  const seq = previewSeq + 1;
  previewSeq = seq;
  const box = $("#crypto-preview");
  if (box) {
    const oldCanvas = box.querySelector("canvas");
    if (oldCanvas) freeCanvas(oldCanvas);
    box.replaceChildren(ctx.createEl("span", "thumb-placeholder", `Đang tải trang ${pageNumber}…`));
  }
  try {
    const canvas = await core.renderPdfPageToCanvas(st.handle.doc, pageNumber, {
      maxWidth: 460,
      maxHeight: 620,
      scaleCap: 1.3,
    });
    if (token !== st.token || seq !== previewSeq || !st.handle) {
      freeCanvas(canvas);
      return;
    }
    const currentBox = $("#crypto-preview");
    if (currentBox) currentBox.replaceChildren(canvas);
  } catch (error) {
    if (token === st.token && seq === previewSeq) {
      const currentBox = $("#crypto-preview");
      if (currentBox && !currentBox.querySelector("canvas")) {
        currentBox.replaceChildren(
          ctx.createEl("span", "thumb-placeholder", "Không xem trước được trang này")
        );
      }
    }
  }
}

/* -------------------------------- Giao diện -------------------------------- */

function updateMatchHint() {
  const hint = scope('[data-role="crypto-match-hint"]');
  if (!hint) return;
  const mode = currentMode();
  const pw = valOf("#crypto-password");
  const pw2 = valOf("#crypto-password2");
  const mismatch = mode === "protect" && pw2.length > 0 && pw !== pw2;
  hint.hidden = !mismatch;
}

function updateCryptoUi() {
  const mode = currentMode();
  const protect = mode === "protect";
  const confirmField = $("#crypto-confirm-field");
  if (confirmField) confirmField.hidden = !protect;

  const nameField = $("#crypto-name-field");
  if (nameField) nameField.hidden = !protect;

  const passwordLabel = scope('[data-role="crypto-password-label"]');
  if (passwordLabel) passwordLabel.textContent = protect ? "Mật khẩu mở file" : "Mật khẩu gốc của file";

  const heading = scope('[data-role="crypto-heading"]');
  if (heading) heading.textContent = protect ? "Đặt mật khẩu mở file" : "Gỡ mật khẩu mở file";

  const subheading = scope('[data-role="crypto-subheading"]');
  if (subheading) {
    subheading.textContent = protect
      ? "Người mở file sẽ phải nhập đúng mật khẩu bạn đặt. Mật khẩu không được lưu lại."
      : "Công cụ chỉ gỡ mật khẩu khi bạn biết đúng mật khẩu gốc; không bẻ khóa mật khẩu.";
  }

  const actionLabel = scope('[data-role="crypto-action-label"]');
  if (actionLabel) actionLabel.textContent = protect ? "Đặt mật khẩu" : "Gỡ mật khẩu";

  const passwordInput = $("#crypto-password");
  if (passwordInput) {
    passwordInput.placeholder = protect ? "Nhập mật khẩu mở file" : "Nhập mật khẩu gốc của file";
  }

  const summary = scope('[data-role="crypto-summary"]');
  if (summary) {
    if (!state.bytes) {
      summary.textContent = "Chưa có PDF nào được chọn.";
    } else if (protect) {
      summary.textContent = `${state.numPages ? `${state.numPages} trang · ` : ""}Đặt mật khẩu để yêu cầu mở file khi xuất PDF mới.`;
    } else {
      summary.textContent = `${state.numPages ? `${state.numPages} trang · ` : ""}Gỡ mật khẩu cần đúng mật khẩu gốc của file.`;
    }
  }

  updateMatchHint();
  ctx.refreshGenerateButtons();
}

function applyDefaultName() {
  const nameInput = $("#crypto-name");
  if (!nameInput) return;
  const current = nameInput.value.trim();
  if (!current || current === PROTECT_NAME || current === REMOVE_NAME || current === "tai-lieu-bao-mat") {
    nameInput.value = currentMode() === "protect" ? PROTECT_NAME : REMOVE_NAME;
  }
}

function resetPasswordFields() {
  const pw = $("#crypto-password");
  const pw2 = $("#crypto-password2");
  if (pw) {
    pw.value = "";
    pw.type = "password";
  }
  if (pw2) {
    pw2.value = "";
    pw2.type = "password";
  }
  const toggle = scope('[data-action="crypto-toggle-pw"]');
  if (toggle) {
    toggle.textContent = "Hiện";
    toggle.setAttribute("aria-pressed", "false");
    toggle.setAttribute("aria-label", "Hiện mật khẩu");
  }
}

function resetCryptoForm() {
  const protectRadio = document.querySelector('input[name="crypto-mode"][value="protect"]');
  if (protectRadio) protectRadio.checked = true;
  resetPasswordFields();
  const nameInput = $("#crypto-name");
  if (nameInput) nameInput.value = PROTECT_NAME;
  const hint = scope('[data-role="crypto-match-hint"]');
  if (hint) hint.hidden = true;
}

function disposeCryptoPdf() {
  const st = state;
  const handle = st.handle;
  st.handle = null;
  st.file = null;
  st.bytes = null;
  st.numPages = 0;
  previewSeq += 1;
  if (handle) core.destroyPdfDocument(handle);
}

async function handleCryptoFile(file) {
  if (!file) return;
  ctx.clearError("crypto");
  ctx.clearError("crypto-load");
  const invalid = pdfValidationMessage(file);
  if (invalid) {
    showLoadError(invalid);
    return;
  }
  if (!(await passesPdfHeader(file))) {
    showLoadError("File đã chọn không đúng định dạng PDF.");
    return;
  }

  const st = state;
  const token = st.token + 1;
  st.token = token;
  ctx.clearResult("crypto");
  ctx.hideProgress("crypto");
  disposeCryptoPdf();
  setLoadingView(`Đang đọc “${file.name}” và chuẩn bị trang xem trước…`);
  updateCryptoUi();

  let handle = null;
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (token !== st.token) return;
    st.file = file;
    st.bytes = bytes;
    st.numPages = 0;
    try {
      handle = await core.loadPdfDocument(bytes);
    } catch (error) {
      // PDF đang được bảo vệ mật khẩu thì không xem trước được — vẫn cho phép gỡ.
      handle = null;
    }
    if (token !== st.token) {
      if (handle) await core.destroyPdfDocument(handle);
      return;
    }
    if (handle) {
      if (!handle.doc.numPages) throw userError("PDF không có trang nào.");
      st.numPages = handle.doc.numPages;
    }

    // Chỉ xóa mật khẩu đã nhập, giữ nguyên chế độ người dùng đang chọn.
    resetPasswordFields();
    const matchHint = scope('[data-role="crypto-match-hint"]');
    if (matchHint) matchHint.hidden = true;
    applyDefaultName();

    setDocBar(file, st.numPages);
    setRole("crypto-pages", st.numPages ? `${st.numPages}` : "—");
    setRole("crypto-size", ctx.formatBytes(file.size));

    setWorkspaceView();
    const previewBox = $("#crypto-preview");
    if (previewBox) {
      previewBox.replaceChildren(
        ctx.createEl(
          "span",
          "thumb-placeholder",
          handle ? "Đang tải…" : "PDF đang được bảo vệ — không xem trước được, nhưng vẫn có thể gỡ mật khẩu."
        )
      );
    }

    if (handle) {
      st.handle = handle;
      handle = null;
      const info = await core.getPdfPageInfo(st.handle.doc, 1);
      if (token !== st.token) return;
      setRole("crypto-page-size", `${Math.round((info.width * 25.4) / 72)} × ${Math.round((info.height * 25.4) / 72)} mm`);
      updateCryptoUi();
      await renderPreview(1);
    } else {
      setRole("crypto-page-size", "—");
      updateCryptoUi();
    }

    if (file.size >= ctx.LIMITS.warnFile) {
      ctx.showToast(
        `PDF khá lớn (${ctx.formatBytes(file.size)}). Bộ xử lý mã hóa có thể cần thêm thời gian và bộ nhớ.`,
        "warn"
      );
    }
  } catch (error) {
    if (handle) {
      await core.destroyPdfDocument(handle);
      handle = null;
    }
    if (token !== st.token) return;
    disposeCryptoPdf();
    restoreDropzoneView();
    showLoadError(core.toFriendlyError(error).message);
    updateCryptoUi();
  }
}

/* ------------------------------ Tác vụ chính ------------------------------ */

async function generateCrypto() {
  const mode = currentMode();
  const protect = mode === "protect";
  const passwordInput = $("#crypto-password");
  const password = passwordInput ? passwordInput.value : "";
  const confirm = valOf("#crypto-password2");

  if (password.length < 1) {
    ctx.setError("crypto", protect ? "Hãy nhập mật khẩu để đặt cho file PDF." : "Hãy nhập mật khẩu gốc của file.");
    if (passwordInput) passwordInput.focus();
    return;
  }
  if (protect && password !== confirm) {
    ctx.setError("crypto", "Hai mật khẩu không khớp nhau.");
    const confirmInput = $("#crypto-password2");
    if (confirmInput) confirmInput.focus();
    return;
  }
  const bytes = state.bytes;
  if (!bytes) {
    ctx.setError("crypto", "Hãy chọn một file PDF trước.");
    return;
  }

  const base = core.sanitizeBaseName(
    (valOf("#crypto-name") || "").trim() || (protect ? PROTECT_NAME : REMOVE_NAME),
    protect ? PROTECT_NAME : REMOVE_NAME
  );
  const filename = `${base}.pdf`;
  const sourceName = state.file ? state.file.name : "";

  await ctx.runJob("crypto", async ({ signal, onProgress }) => {
    report(onProgress, 4, "Đang chuẩn bị…");
    const outBytes = protect
      ? await protectPdf(bytes, password, { signal, onProgress })
      : await removePdfPassword(bytes, password, { signal, onProgress });
    checkAbort(signal);
    report(onProgress, 92, "Đang đóng gói file…");
    const blob = new Blob([outBytes], { type: "application/pdf" });
    return {
      blob,
      filename,
      meta: protect
        ? "Đã đặt mật khẩu mở file · mở PDF sẽ cần nhập mật khẩu"
        : "Đã gỡ mật khẩu · mở PDF không cần mật khẩu",
      toast: protect
        ? `Đã đặt mật khẩu cho “${sourceName || filename}”.`
        : `Đã gỡ mật khẩu cho “${sourceName || filename}”.`,
    };
  });
}

/* ------------------------------- Exports ------------------------------- */

export function canGenerate(tool) {
  if (tool !== "crypto") return false;
  return Boolean(state.bytes);
}

export function resetAll() {
  state.token += 1;
  disposeCryptoPdf();
  resetCryptoForm();
  restoreDropzoneView();
  ctx.clearError("crypto");
  ctx.clearError("crypto-load");
  const input = $("#crypto-input");
  if (input) input.value = "";
  const previewBox = $("#crypto-preview");
  if (previewBox) previewBox.replaceChildren(ctx.createEl("span", "thumb-placeholder", "Đang tải trang xem trước…"));
  setRole("crypto-pages", "—");
  setRole("crypto-size", "—");
  setRole("crypto-page-size", "—");
  updateCryptoUi();
}

export async function loadResultFile(tool, file) {
  if (tool !== "crypto") return false;
  // Chuyền file trong RAM: không giữ lại mật khẩu nào từ phiên trước.
  resetCryptoForm();
  await handleCryptoFile(file);
  return true;
}

export function init(api) {
  ctx = api;
  bindUi();
}

function bindUi() {
  const input = $("#crypto-input");
  if (input) {
    ctx.bindDropzone("crypto", input, (files) => {
      handleCryptoFile(files[0]).catch((error) => {
        showLoadError(core.toFriendlyError(error).message);
      });
    });
  }

  const replace = scope('[data-action="crypto-replace"]');
  if (replace) {
    replace.addEventListener("click", () => {
      if (input && ctx.ensureIdle()) input.click();
    });
  }

  const settings = $("#crypto-settings");
  if (settings) {
    const onChange = () => updateCryptoUi();
    settings.addEventListener("input", onChange);
    settings.addEventListener("change", onChange);
  }

  document.querySelectorAll('input[name="crypto-mode"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      applyDefaultName();
      updateCryptoUi();
    });
  });

  const toggle = scope('[data-action="crypto-toggle-pw"]');
  if (toggle) {
    toggle.addEventListener("click", () => {
      const passwordInput = $("#crypto-password");
      if (!passwordInput) return;
      const show = passwordInput.type === "password";
      passwordInput.type = show ? "text" : "password";
      toggle.textContent = show ? "Ẩn" : "Hiện";
      toggle.setAttribute("aria-pressed", String(show));
      toggle.setAttribute("aria-label", show ? "Ẩn mật khẩu" : "Hiện mật khẩu");
    });
  }

  const generateButton = scope('[data-action="generate"][data-tool="crypto"]');
  if (generateButton) {
    generateButton.addEventListener("click", () => {
      generateCrypto().catch((error) => {
        ctx.setError("crypto", core.toFriendlyError(error).message);
      });
    });
  }

  // Lazy-load: chỉ tải bộ xử lý khi người dùng thực sự mở tab Mật khẩu.
  const tabButton = document.getElementById("tab-crypto");
  if (tabButton) {
    tabButton.addEventListener("click", () => {
      ensureEngine().catch(() => {
        // Lỗi sẽ được báo rõ khi người dùng bấm chạy.
      });
    });
  }
  const cryptoPanel = panel();
  if (cryptoPanel && !cryptoPanel.hidden) {
    ensureEngine().catch(() => {
      // Trang được mở sẵn ở tab Mật khẩu.
    });
  }

  resetCryptoForm();
  updateEngineHint();
  updateCryptoUi();
}
