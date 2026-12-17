# quotacast-antigravity — Bản kế hoạch & tổng quan bàn giao

Tài liệu dành cho người đọc lần đầu, đối tác kỹ thuật hoặc AI agent ở phiên mới. Chi tiết công thức, kiến trúc và danh sách lệnh nằm tại [docs/02-ky-thuat.md](02-ky-thuat.md).

> **Lưu ý tên gọi & kho lưu trữ:** Tên gói là **`quotacast-antigravity`** (mã nguồn mở Apache-2.0, tách riêng cho Antigravity CLI). Các định danh lưu trữ cục bộ cũ được giữ nguyên để tương thích ngược và bảo toàn dữ liệu hiệu chuẩn trên máy: biến môi trường `TOKEN_FORECAST_DIR`, thư mục kho `~/.token-forecast` và file hạn mức `han-muc-antigravity.jsonl`.

## 1. Thông số nhanh từ mã nguồn

<!-- AUTO:START:project-meta -->
| Thông số | Giá trị hiện tại trong mã nguồn |
| --- | --- |
| Tên gói & giấy phép | `quotacast-antigravity` · Apache-2.0 |
| Phiên bản trên `package.json` | `0.2.0` |
| Yêu cầu Node.js | `>=22.18` (chạy thẳng TypeScript, không cần build) |
| Thư viện chạy kèm (runtime deps) | `0` (zero runtime dependencies) |
| Nền tảng hỗ trợ | Antigravity CLI (chỉ đọc cục bộ, 0 lời gọi mạng) |
| Quy mô mã nguồn | `26` file trong `src/` · `10` file test trong `test/` |
| Bảng giá API công khai (`src/pricing.ts`) | `21` mô hình (mô hình ngoài bảng trả `null`, hiển thị `?`) |
<!-- AUTO:END:project-meta -->

## 2. Vấn đề & giải pháp

Người dùng AI coding agent trên Antigravity thường không biết lệnh sắp gửi sẽ tiêu bao nhiêu phần hạn mức 5 giờ / tuần. Khi hạn mức cạn giữa chừng, công việc bị gián đoạn đột ngột.

**`quotacast-antigravity`** là công cụ CLI **100% local-first** (không gọi mạng, không tự gọi `agy`, không đọc API key, 0 thư viện ngoài lúc chạy) tập trung vào **quyền kiểm soát của người dùng** với 2 nhịp cốt lõi:

1. **Nhịp 1 — Dự báo khoảng trước khi chạy:** dựa trên ngữ cảnh nền hiện tại (`C₀`) của hội thoại và lịch sử lệnh cũ của chính người dùng, đưa ra một **khoảng** `%` hạn mức 5 giờ (ví dụ `next ~1.2–9.5% · left after ~56–65%`), tuyệt đối không đưa một con số giả chính xác.
2. **Nhịp 2 — Cập nhật trong lúc chạy:** từ bước 2 trở đi, thay ước lượng bằng tốc độ phình ngữ cảnh (`Δ`), đầu ra (`o`) và phần đã tiêu **thật** của lệnh đó để thu hẹp khoảng và cảnh báo nếu việc đang phình lớn hơn dự tính (`⚠ growing` / `⚠ phình`).

## 3. Trạng thái thực tế trên Antigravity CLI

| Hạng mục | Trạng thái hiện tại |
|---|---|
| Đọc `transcript.jsonl` cục bộ & tính burn rate | **Đã xong** (`src/antigravity.ts`, `src/burn.ts`, `src/format.ts`) |
| Nhận `%` hạn mức thật (số thực `remaining_fraction`) | **Đã xong** (pipe `agy usage --json` vào `log-quota`, lưu `han-muc-antigravity.jsonl`) |
| Quy đổi token → `%` hạn mức (`rough` → `weights` 4 loại token) | **Đã xong** (`src/antigravity-status.ts`, `src/percent.ts`) |
| Dự báo khoảng Nhịp 1 (`C₀` theo `conversationId`, `lang`, `widening` 3 nhánh) | **Đã xong** (`src/forecast.ts`, `src/antigravity-status.ts`) |
| Cập nhật Nhịp 2 (`running`) & cảnh báo phình (`isBloated`) | **Đã xong tầng CLI 0 token** (`transcript.jsonl` flush từng bước; UI thời gian thực trong IDE chờ hỗ trợ thanh trạng thái / vá `user_markdown`) |
| Thanh trạng thái 1 dòng & song ngữ `en` (mặc định) / `vi` | **Đã xong** (`statusline`, `quota`, `log-quota`, `config`) |
| Bắt bệnh nhiều phiên song song & báo động sau lệnh | **Đã xong** (`src/diagnose.ts`: `diagnose`/`benh`, `review`/`sau-lenh`, `--tip` chống phiền, chạy ngay khi chưa có mốc `agy`) |
| Tách dữ liệu bài test (`bench`) khỏi lịch sử thật | **Đã xong** (`src/bench.ts`, `.quotacast-bench`, `--bench`, `QUOTACAST_BENCH=1`) |

## 4. Kết quả đo thực tế & giới hạn cần biết

Mọi con số dưới đây là số đo thật trên **1 người dùng, 1 máy Windows** (đã loại sạch dữ liệu bench):

- **Chấm mù Antigravity sau mốc `8e7a61b` (`2026-12-13T21:33:16Z`, chốt ngày `2026-12-15`, nhóm `Gemini Models`):**
  - *Quy đổi `%` hạn mức:* đã đạt **`30 / 30` khoảng sạch** (tự chuyển từ `rough` sang `weights` — học trọng số riêng cho 4 loại token).
  - *Nhịp 1 — Trước khi chạy (**`22 / 20` lệnh `ok`**):* trúng **95,5%** (0,0% dưới, 4,5% vượt), độ rộng trung vị **11,0×** (trên tập `≥ 3` bước — `n = 20`: trúng **95,0%**, độ rộng trung vị **9,1×**).
  - *Nhịp 2 — Sau bước 3 (**`20` lệnh**):* trúng **80,0%** (5,0% dưới, 15,0% vượt), độ rộng trung vị **5,0×**; cảnh báo phình kích hoạt **0/22** lệnh.
  - *Quyết định chốt cho `v0.2.0`:* **giữ nguyên hoàn toàn lõi dự báo** (`forecast()`, `widening()`, `running()`) vì cả Nhịp 1 lẫn Nhịp 2 đều vượt/đạt mục tiêu khi đủ `30/30` khoảng sạch `weights`.
  - *Lệnh chạy lại bảng chấm mù:* `node src/cli.ts bien-so --tu 2026-12-13T21:33:16Z`.

**Giới hạn bắt buộc phải ghi rõ khi bàn giao:**
1. Mẫu đo còn nhỏ (1 người dùng, 1 máy Windows, chủ yếu nhóm `Gemini Models`), chưa kiểm chứng trên nhóm `Claude and GPT models` hoặc trên máy macOS/Linux thật.
2. Khoảng dự báo vẫn phù hợp để phân loại *nhỏ / vừa / lớn* hơn là báo giá chính xác.
3. Hiện chạy ở tầng CLI 0 token; chưa tích hợp thanh trạng thái trực tiếp vào giao diện IDE.

## 5. Lộ trình phát triển

- **Đã xong (`v0.2.0` + tách repo độc lập `quotacast-antigravity` + nâng cấp chẩn đoán `v0.3`):** đọc `transcript.jsonl`, burn rate, nhận hạn mức số thực từ `agy usage --json` qua `stdin`, quy đổi token → `%` (`rough` → `weights` 4 loại token), Nhịp 1 (`C₀ / lang / widening` 3 nhánh) & lõi Nhịp 2 (`running()` + `isBloated`), CLI mặc định Antigravity song ngữ `en`/`vi`, cơ chế tách `bench`, cơ chế `docs:sync`, hoàn tất chấm mù `30/30` khoảng sạch (`95,5%` Nhịp 1 / `80,0%` Nhịp 2), bổ sung `diagnose` (`benh`) bắt bệnh nhiều phiên song song và `review` (`sau-lenh`) / `--tip` báo động + gợi ý tiết kiệm sau lệnh.
- **Ưu tiên tiếp theo:** kiểm chứng thêm trên nhóm `Claude and GPT models` và trên máy macOS/Linux thật; theo dõi khả năng gắn hiển thị Nhịp 2 thời gian thực 0 token khi IDE hỗ trợ thanh trạng thái hoặc vá lỗi `metadata.user_markdown`.

## 6. Cách bên thứ 3 tự kiểm chứng nhanh

Không cần tài khoản AI hay dữ liệu cá nhân; toàn bộ test chạy bằng dữ liệu mẫu giả lập:

```bash
node --version          # yêu cầu >= 22.18
npm test                # chạy toàn bộ unit test + kiểm tra đồng bộ docs + kiểm tra 0 mã gọi mạng
node scripts/sync-docs.ts --check
```

Để đọc thẳng công thức chi tiết (không qua tóm tắt):
- Công thức & biến số lõi: [docs/phuong-phap.md](phuong-phap.md), [docs/bien-so.md](bien-so.md), [docs/02-ky-thuat.md](02-ky-thuat.md).
