// Phát hiện nhanh chữ ký số / thành phần tự động (JS, OpenAction...) và dọn
// metadata bằng pdf-lib. Mọi kết quả chỉ là CHỈ BÁO PHÁT HIỆN NHANH từ cấu trúc
// file, không phải xác minh mật mã hay đảm bảo an toàn tuyệt đối.

const SIG_BYTE_TOKENS = ["/ByteRange", "/SubFilter"];
const SIG_NAME_TOKENS = ["/Type /Sig", "/Type/Sig"];

const ACTIVE_RULES = [
  { key: "javascript", label: "Cây tên JavaScript (/Names → /JavaScript)", tokens: ["/JavaScript"] },
  { key: "js", label: "Hành động JavaScript (/JS)", tokens: ["/JS"] },
  { key: "openAction", label: "Hành động khi mở tệp (/OpenAction)", tokens: ["/OpenAction"] },
  { key: "aa", label: "Thao tác bổ sung (/AA — Additional Actions)", tokens: ["/AA"] },
  { key: "launch", label: "Khởi chạy chương trình (/Launch)", tokens: ["/Launch"] },
  { key: "embeddedFile", label: "Tệp đính kèm ẩn (/EmbeddedFile)", tokens: ["/EmbeddedFile", "/EmbeddedFiles"] },
];

function isPdfDelimiter(code) {
  return (
    code === 0x00 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0x28 ||
    code === 0x29 ||
    code === 0x3c ||
    code === 0x3e ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x7b ||
    code === 0x7d ||
    code === 0x25 ||
    code === 0x2f
  );
}

// Tìm các đoạn "stream ... endstream" trong chuỗi latin1 (1 byte = 1 ký tự) để
// không đếm nhầm token nằm trong dữ liệu ảnh/nén. Chỉ là ước lượng nhanh.
function streamRanges(text) {
  const ranges = [];
  let pos = 0;
  const n = text.length;
  while (pos + 6 <= n) {
    const i = text.indexOf("stream", pos);
    if (i < 0) break;
    // Bỏ qua "endstream" (chuỗi 'stream' nằm trong 'endstream').
    if (i >= 3 && text.slice(i - 3, i) === "end") {
      pos = i + 6;
      continue;
    }
    // Theo chuẩn PDF, sau keyword 'stream' phải là CRLF hoặc LF/CR.
    let j = i + 6;
    if (text[j] === "\r" && text[j + 1] === "\n") j += 2;
    else if (text[j] === "\n" || text[j] === "\r") j += 1;
    else {
      pos = i + 6;
      continue;
    }
    const e = text.indexOf("endstream", j);
    if (e < 0) {
      ranges.push([i, n]);
      break;
    }
    ranges.push([i, e + 9]);
    pos = e + 9;
  }
  return ranges;
}

// Đếm token trong các đoạn NGOÀI stream; ranh giới đoạn coi như delimiter.
function countTokenOutsideStreams(text, ranges, token) {
  const bounds = [];
  let cursor = 0;
  ranges.forEach(([a, b]) => {
    if (a > cursor) bounds.push([cursor, a]);
    cursor = Math.max(cursor, b);
  });
  if (cursor < text.length) bounds.push([cursor, text.length]);

  let count = 0;
  const tlen = token.length;
  bounds.forEach(([a, b]) => {
    let pos = a;
    while (count < 999) {
      const i = text.indexOf(token, pos);
      if (i < 0 || i + tlen > b) break;
      const before = i === 0 ? 0x20 : text.charCodeAt(i - 1);
      const afterIdx = i + tlen;
      const after = afterIdx >= text.length ? 0x20 : text.charCodeAt(afterIdx);
      const beforeOk = i === a || isPdfDelimiter(before) || before === 0x20;
      const afterOk = afterIdx === b || isPdfDelimiter(after) || after === 0x20;
      if (beforeOk && afterOk) count += 1;
      pos = i + tlen;
    }
  });
  return count;
}

// Quét byte-level (latin1) trên toàn file, bỏ qua vùng stream. Trả về chỉ báo
// nhanh — KHÔNG phải xác minh mật mã chữ ký số.
export function scanPdfBytes(bytes) {
  const empty = {
    signature: { suspected: false, byteRange: 0, subFilter: 0, nameHits: 0 },
    active: [],
    hasFindings: false,
  };
  try {
    if (!bytes || !bytes.byteLength) return empty;
    const text = new TextDecoder("latin1").decode(bytes);
    const ranges = streamRanges(text);

    const byteRange = countTokenOutsideStreams(text, ranges, "/ByteRange");
    const subFilter = countTokenOutsideStreams(text, ranges, "/SubFilter");
    let nameHits = 0;
    SIG_NAME_TOKENS.forEach((token) => {
      nameHits += countTokenOutsideStreams(text, ranges, token);
    });
    const signature = {
      suspected: byteRange > 0 && (nameHits > 0 || subFilter > 0),
      byteRange,
      subFilter,
      nameHits,
    };

    const active = ACTIVE_RULES.map((rule) => {
      let hits = 0;
      rule.tokens.forEach((token) => {
        hits += countTokenOutsideStreams(text, ranges, token);
      });
      return { key: rule.key, label: rule.label, count: hits };
    }).filter((item) => item.count > 0);

    return { signature, active, hasFindings: active.length > 0 };
  } catch (error) {
    return empty;
  }
}

// Đếm một token PDF bất kỳ ngoài vùng stream (dùng cho /Encrypt, /Perms...).
export function countPdfToken(bytes, token) {
  try {
    if (!bytes || !bytes.byteLength || !token) return 0;
    const text = new TextDecoder("latin1").decode(bytes);
    return countTokenOutsideStreams(text, streamRanges(text), token);
  } catch (error) {
    return 0;
  }
}

function deref(doc, object) {
  try {
    if (!object) return null;
    return doc.context.lookup(object);
  } catch (error) {
    return null;
  }
}

function dictHas(dict, name) {
  try {
    return Boolean(dict && typeof dict.has === "function" && dict.has(name));
  } catch (error) {
    return false;
  }
}

// Xác nhận cấu trúc chữ ký số qua pdf-lib: trường /FT /Sig trong AcroForm
// hoặc /Perms trên catalog (DocMDP/UR...). Bổ sung cho chỉ báo byte-level.
export function signatureStructure(doc, lib) {
  const result = { sigFields: 0, perms: false, acroForm: false };
  try {
    if (!doc || !lib) return result;
    const PDFName = lib.PDFName;
    const PDFArray = lib.PDFArray;
    const cat = doc.catalog;
    if (!cat) return result;
    result.perms = dictHas(cat, PDFName.of("Perms"));

    const acro = deref(doc, cat.get(PDFName.of("AcroForm")));
    if (!acro || typeof acro.get !== "function") return result;
    result.acroForm = true;
    const fields = deref(doc, acro.get(PDFName.of("Fields")));
    if (!(fields instanceof PDFArray)) return result;

    const sigName = PDFName.of("Sig");
    const ftName = PDFName.of("FT");
    const kidsName = PDFName.of("Kids");
    const visit = (node, depth) => {
      const obj = deref(doc, node);
      if (!obj || typeof obj.get !== "function" || depth > 6) return;
      try {
        const ft = deref(doc, obj.get(ftName));
        if (ft && typeof ft.toString === "function" && ft.toString() === "/Sig") {
          result.sigFields += 1;
        }
        const kids = deref(doc, obj.get(kidsName));
        if (kids instanceof PDFArray) {
          for (let i = 0; i < kids.size(); i += 1) visit(kids.get(i), depth + 1);
        }
      } catch (error) {
        // Bỏ qua node lỗi, tiếp tục duyệt phần còn lại.
      }
    };
    for (let i = 0; i < fields.size(); i += 1) visit(fields.get(i), 0);
  } catch (error) {
    // Chỉ báo cấu trúc là tùy chọn; lỗi thì trả về kết quả rỗng.
  }
  return result;
}

// Catalog có luồng /Metadata (XMP) hay không.
export function hasXmpMetadata(doc, lib) {
  try {
    if (!doc || !doc.catalog || !lib) return false;
    return dictHas(doc.catalog, lib.PDFName.of("Metadata"));
  } catch (error) {
    return false;
  }
}

// Gỡ các thành phần tự động có thể thực thi: /OpenAction, /AA trên catalog và
// từng trang, /Names → /JavaScript và /EmbeddedFiles. Trả về số mục đã gỡ.
// Chỉ gọi trên PDFDocument đã load bằng pdf-lib — pdf-lib ghi lại xref an toàn.
export function stripActiveContent(doc, lib) {
  const removed = { openAction: 0, aa: 0, javascript: 0, embeddedFiles: 0 };
  try {
    if (!doc || !doc.catalog || !lib) return removed;
    const PDFName = lib.PDFName;
    const cat = doc.catalog;

    const del = (dict, key) => {
      try {
        const name = PDFName.of(key);
        if (dict && typeof dict.delete === "function" && dict.has(name)) {
          dict.delete(name);
          return true;
        }
      } catch (error) {
        // best-effort
      }
      return false;
    };

    if (del(cat, "OpenAction")) removed.openAction += 1;
    if (del(cat, "AA")) removed.aa += 1;

    try {
      const namesObj = deref(doc, cat.get(PDFName.of("Names")));
      if (namesObj && typeof namesObj.delete === "function") {
        if (del(namesObj, "JavaScript")) removed.javascript += 1;
        if (del(namesObj, "EmbeddedFiles")) removed.embeddedFiles += 1;
      }
    } catch (error) {
      // Names không đọc được thì bỏ qua.
    }

    try {
      const pages = doc.getPages();
      pages.forEach((page) => {
        const node = page && page.node;
        if (!node) return;
        if (del(node, "AA")) removed.aa += 1;
        if (del(node, "OpenAction")) removed.openAction += 1;
      });
    } catch (error) {
      // Trang lỗi thì bỏ qua.
    }
  } catch (error) {
    // Trả về phần đã gỡ được.
  }
  return removed;
}

// Xóa toàn bộ trường Info (Title/Author/.../CreationDate/ModDate...) và gỡ
// gói XMP /Metadata trên catalog. Trả về số trường Info đã xóa.
export function clearAllMetadata(doc, lib) {
  let removed = 0;
  try {
    if (!doc || !lib) return removed;
    const info = doc.getInfoDict();
    if (info && typeof info.keys === "function") {
      info.keys().slice().forEach((key) => {
        try {
          info.delete(key);
          removed += 1;
        } catch (error) {
          // best-effort
        }
      });
    }
  } catch (error) {
    // Info dict bất thường thì bỏ qua.
  }
  try {
    if (doc.catalog && lib.PDFName) {
      const name = lib.PDFName.of("Metadata");
      if (doc.catalog.has(name)) doc.catalog.delete(name);
    }
  } catch (error) {
    // XMP gỡ không được cũng không chặn xuất bản sao.
  }
  return removed;
}

// Chỉ báo ngắn gắn vào dòng meta kết quả xuất: nhắc người dùng kiểm tra lại
// khi bản gốc có dấu hiệu chữ ký số.
export function signatureSuffix(bytes) {
  try {
    const scan = scanPdfBytes(bytes);
    return scan.signature.suspected
      ? " · có dấu hiệu chữ ký số (bản sao có thể làm mất hiệu lực)"
      : "";
  } catch (error) {
    return "";
  }
}
