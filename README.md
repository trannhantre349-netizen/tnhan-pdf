# TNhan PDF Offline

Bộ **17 công cụ xử lý PDF cục bộ 100% trên trình duyệt** — không tải file lên
server, không tài khoản, không lưu dữ liệu cá nhân dài hạn. Chạy như PWA offline
sau khi mở lần đầu.

## 17 công cụ

| Tab | Công cụ |
| --- | --- |
| Gộp PDF | Ghép nhiều file, đổi thứ tự trang |
| Sắp xếp &amp; Tách | Xoay, xóa, nhân bản, tách trang thành file riêng |
| Ảnh → PDF | JPG, PNG, WebP thành PDF |
| PDF → Ảnh | Xuất trang ra PNG/JPG, đóng gói ZIP |
| Nén &amp; Trắng đen | JPEG 40–90%, grayscale |
| Dấu &amp; Chữ ký | Chữ, số trang, dấu nhanh, chữ ký PNG |
| Che thông tin | Khoanh đen nội dung, xuất dạng ảnh raster |
| Metadata &amp; Form | Sửa/xóa metadata, flatten form |
| Trộn &amp; Đảo trang | Xen kẽ A/B, đảo ngược trang |
| Cắt lề &amp; Khổ giấy | CropBox mm, đồng bộ A4/Letter |
| Ghép N-up &amp; Chia đôi | 2/4 trang mỗi tờ, cắt đôi trang |
| Trích xuất Text &amp; Ảnh | Lấy văn bản, ảnh gốc thành ZIP |
| So sánh PDF | Hai file song song &amp; chồng lớp đổi màu |
| Mật khẩu PDF | Mở / đặt / gỡ mật khẩu (qpdf-wasm, tải lười) |
| Kiểm toán PDF | Quét hàng loạt, xuất CSV/HTML |
| Lọc trang trắng | Phát hiện và bỏ trang scan trống |
| Chuẩn hóa khổ in | Đồng nhất A4/A3/Letter, giữ tỉ lệ |

## Cách dùng

1. Mở `index.html` (hoặc bản deploy tĩnh / GitHub Pages).
2. Kéo thả hoặc chọn file PDF/ảnh theo từng công cụ.
3. Xem kết quả rồi bấm **Tải xuống** để lưu bản xử lý.
4. Nút **Hướng dẫn** trên thanh công cụ mở sổ tay tổng hợp + bảng chọn nhanh.
5. Điều hướng tab bằng phím mũi tên `←` `→` `↑` `↓` (hoặc `Home`/`End`); mỗi
   công cụ có liên kết hash `#ten-cong-cu` để mở trực tiếp.

## Dùng offline như app

- **Chrome/Edge**: mở site → menu ⋮ → *Cài đặt ứng dụng* (hoặc biểu tượng cài
  đặt trên thanh địa chỉ).
- **Safari iPhone/iPad**: *Chia sẻ → Thêm vào MH chính*.
- Sau khi cache xong, app hoạt động hoàn toàn offline (kể cả nhận file PDF qua
  share-target trên Android). Công cụ **Mật khẩu PDF** tải mô-đun
  `qpdf.wasm` lần đầu sử dụng rồi lưu vào cache riêng.
- Khi có bản mới, service worker tự cập nhật ở lần mở sau; nhấn
  `Ctrl + Shift + R` nếu muốn ép tải lại ngay.

## Hệ sinh thái TNhan

| App | Vai trò |
| --- | --- |
| [TNhan Garden](https://trannhantre349-netizen.github.io/tnhan-garden/) | Nông trại số |
| [TNhan Office](https://trannhantre349-netizen.github.io/tnhan-office/) | 11+ công cụ Office cục bộ |
| [TNhan Rescue](https://trannhantre349-netizen.github.io/tnhan-rescue/) | Sổ tay cứu hộ &amp; lệnh IT |
| [TNhan Lịch](https://trannhantre349-netizen.github.io/tnhan-lich/) | Lịch &amp; sự kiện |

## Cấu trúc

```
index.html                 khung giao diện + CSP + danh mục 17 tab
css/style.css              giao diện sáng/tối, desktop + mobile
js/theme-init.js           đặt theme trước khi vẽ
js/app.js                  UI: tab, kéo thả, tải file, toast, dialog hướng dẫn
js/pdf-core.js             lõi pdf.js (xem trước, trích xuất, render)
js/pdf-tools.js            các công cụ pdf-lib (gộp, tách, nén, dấu…)
js/pdf-extra.js            công cụ nâng cao (trộn, N-up, crop, resize…)
js/pdf-security.js         bảo vệ/flatten form
js/pdf-crypto.js           đặt/gỡ mật khẩu bằng qpdf-wasm
js/pdf-audit.js            kiểm toán hàng loạt, xuất CSV/HTML
manifest.webmanifest       khai báo PWA + share_target/file_handlers
service-worker.js          cache offline, CACHE = "tnhan-pdf-v21"
icons/                     favicon, logo, icon PWA, sticker 13 công cụ
vendor/                    pdf-lib, pdf.js, JSZip, qpdf.wasm (đóng gói cục bộ)
```

## Kỹ thuật

- Zero-CDN, offline-first, Vanilla HTML/CSS/JS; CSP chặt qua `<meta>`
  (`connect-src 'self'`, `worker-src 'self' blob:`).
- Không `innerHTML`, `eval`, `new Function`, inline `style=""`, `on*=`.
- Mọi đường dẫn tương đối (`./`) nên deploy được ở subpath GitHub Pages
  `/tnhan-pdf/`; service worker bỏ qua sớm request không phải GET/http.
- File chia sẻ qua share-target được giữ tạm trong IndexedDB để bảo toàn tên
  tiếng Việt có dấu, rồi xóa ngay sau khi trang đọc xong.
