# quotacast-antigravity

> **100% cục bộ. Không có mã gọi mạng.** Mọi thứ chạy hoàn toàn trên máy bạn — câu lệnh, mã nguồn và kết quả không bao giờ bị lưu hay gửi ra ngoài. **0 dòng mã gọi mạng trong `src/`**, được kiểm chứng tự động bởi [test/security.test.ts](test/security.test.ts#L12-L17) trong mỗi lần chạy `npm test`.

Biết trước khoảng chừng một lệnh Antigravity sẽ tiêu bao nhiêu phần hạn mức 5 giờ, đồng thời theo dõi tốc độ đốt token và mức phình ngay trong lúc chạy từ lịch sử cục bộ. Bản mẫu đầu tiên (**v0.2**) — dự báo là một khoảng rộng trung thực, không phải con số giả chính xác ([xem số đo thật](#độ-chính-xác-số-thật)). · [English](README.md)

## Dùng nhanh (< 1 phút)

Cần **Node.js 22.18+** (chạy thẳng từ mã nguồn TypeScript — không cần bước build, 0 thư viện chạy kèm). `quotacast-antigravity` không tự gọi `agy` và không gọi mạng; bạn chủ động pipe đầu ra của `agy usage --json`.

1. **Ghi mốc hạn mức từ CLI** (pipe `agy usage --json` vào `stdin`):

```bash
agy usage --json | node src/cli.ts log-quota
```

2. **Xem nhanh 1 dòng hạn mức & dự báo lệnh tới:**

```bash
node src/cli.ts statusline
```

3. **Xem chi tiết hạn mức theo nhóm mô hình** (`Gemini Models`, `Claude and GPT models`):

```bash
node src/cli.ts quota
```

4. **Bắt bệnh nhiều phiên song song ngay phút đầu cài** (chạy được ngay cả khi chưa ghi mốc `agy` nào):

```bash
node src/cli.ts diagnose
node src/cli.ts review
```

## Công cụ làm gì

- **Dự báo trước khi chạy (Nhịp 1).** Dựa trên ngữ cảnh nền hiện tại (`C₀`) và lịch sử lệnh Antigravity của chính bạn để xuất khoảng `%` hạn mức 5 giờ (ví dụ `lệnh tới ~1,2–9,5% · còn lại sau đó ~56–65%`). Luôn là khoảng, không bao giờ một con số giả chính xác.
- **Cập nhật trong lúc chạy & cảnh báo phình (Nhịp 2).** Từ bước thứ 2 trở đi, cập nhật khoảng dự báo theo tốc độ phình ngữ cảnh thật (`Δ`) và đầu ra thật (`o`), đồng thời cảnh báo nếu tác vụ đang phình vượt cận trên ban đầu (`⚠ phình`).
- **Bắt bệnh nhiều phiên song song (`diagnose` / `benh`).** Quét toàn bộ hội thoại cục bộ trong cửa sổ 5 giờ hiện tại (tự lùi sang 7 ngày gần nhất nếu 5h trống), phát hiện các cặp phiên chạy song song, xếp hạng phiên đốt nhiều nhất, chỉ rõ nguyên nhân (`C₀ phình`, `mất cache`, `nhiều bước`, `gọi lặp`) và ước tính phần tiết kiệm nếu tách phiên sớm (`C₀ ≤ max(3× nền, 50k)`).
- **Báo động & gợi ý sau lệnh (`review` / `--tip`).** So lệnh vừa hoàn thành gần nhất với mức giữa/p90 của chính bạn kèm sàn chống phiền (`≥ 3%` hạn mức 5h hoặc `≥ 2 tr` token); im lặng với lệnh bình thường và chỉ in 1 dòng gợi ý khi có đột biến (`statusline --tip` / `log-quota --tip`).
- **Bảng tốc độ tiêu thụ (burn rate).** `node src/cli.ts du-an`, `lenh <id>` và `mo-hinh` in tốc độ đốt token theo hội thoại (token/ngày, token/phút, trung vị & p10–p90 mỗi lệnh) kèm giá API tham khảo (mô hình chưa có giá hiện `?`/`+`, tuyệt đối không tự đoán).
- **Tự động hiệu chuẩn quy đổi token → `%`.** Khi chưa đủ 30 khoảng hạn mức sạch, thanh trạng thái gắn nhãn `(thô)` / `(rough)` (tỷ lệ `%` trên mỗi triệu token); đủ 30 khoảng sạch sẽ tự chuyển sang học trọng số riêng cho 4 loại token. Tương tự, nhãn `(ít dữ liệu)` / `(little data)` hiện cho tới khi có đủ 30 lệnh thật.

## Lưu gì trên máy, đọc gì

Mọi dữ liệu nằm trong `~/.token-forecast` trên máy bạn (đổi qua `TOKEN_FORECAST_DIR` hoặc `--kho <thư mục>`). Mốc hạn mức lưu tại `~/.token-forecast/han-muc-antigravity.jsonl`.

| Được lưu trên máy | Không bao giờ lưu, in hay gửi |
|---|---|
| Con số (token, chi phí, số bước, thời gian) | Câu lệnh của bạn |
| Con trỏ hội thoại / lệnh và bản tóm tắt số | Câu trả lời của mô hình |
| Mốc hạn mức (% đã dùng và giờ đặt lại theo nhóm mô hình) | Code và kết quả công cụ |
| Cấu hình cục bộ (`cau-hinh.json`: ngôn ngữ, ngưỡng cảnh báo) | Thông tin đăng nhập, email, API key (không bao giờ đọc) |

- **File lịch sử cục bộ là chỉ đọc.** Công cụ chỉ đọc file `transcript.jsonl` tại `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` (đổi qua `ANTIGRAVITY_BRAIN_DIR` hoặc `--dir <thư mục>`). Không đọc `transcript_full.jsonl` và không sửa, di chuyển hay xóa bất kỳ file log nào.
- **Không gửi gì ra mạng.** `quotacast-antigravity` có **0 dòng mã gọi mạng**.

## Lệnh

Chạy `node src/cli.ts <lệnh>` (hoặc `node dist/cli.js <lệnh>` sau khi chạy `npm run build`).

| Lệnh | Tác dụng |
|---|---|
| `du-an` *(mặc định)* | Bảng tốc độ tiêu thụ & chi phí token theo hội thoại |
| `lenh <id>` | Chi tiết từng lệnh và tốc độ tiêu thụ của một hội thoại |
| `mo-hinh` | Tổng token đầy đủ theo mô hình để đối chiếu |
| `log-quota` *(tên phụ: `ghi-han-muc`)* | Đọc `agy usage --json` từ `stdin`, lưu mốc và in 1 dòng trạng thái (thêm `--tip` để bật cảnh báo sau lệnh) |
| `statusline` | In 1 dòng hạn mức & dự báo lệnh tới / đang chạy (`--conversation`, `--prompt`, `--tip`) |
| `diagnose` *(tên phụ: `benh`)* | Bắt bệnh nhiều phiên song song, nguyên nhân đốt hạn mức & tiết kiệm ước tính (`--window 5h\|7d\|all`, `--tu`, `--den`) |
| `review` *(tên phụ: `sau-lenh`)* | Kiểm tra lệnh vừa hoàn thành gần nhất xem có đốt bất thường + 1 dòng gợi ý tiết kiệm |
| `quota` *(tên phụ: `han-muc`)* | Chi tiết hạn mức 5 giờ & tuần theo nhóm mô hình |
| `bien-so` | Đánh giá walk-forward trên lệnh mới (`--tu`, `--den`, `--gom-bench`) |
| `hoc` | Đọc lịch sử cục bộ và ghi bản tóm tắt số vào kho |
| `config [k=v]` *(tên phụ: `cau-hinh`)* | Xem hoặc đổi cấu hình, ví dụ `language=vi`, `big-command=0.25`, `save-text=off` |

Phiên bài test (bench) có thể tách khỏi lịch sử học thật qua cờ `--bench`, biến `QUOTACAST_BENCH=1`, file đánh dấu `.quotacast-bench` trong thư mục hội thoại, hoặc tên thư mục chuẩn `bench-*`.

## Độ chính xác: số thật

Một người dùng (tác giả), một máy Windows, đánh giá chấm mù walk-forward sau mốc `8e7a61b` (ngày 2026-12-15), đã loại sạch dữ liệu bench.

"Trúng" nghĩa là chi phí thật nằm trong khoảng dự báo. Mục tiêu: khoảng 80%.

**Antigravity (`Gemini Models`):** đã đủ **30/30** khoảng hạn mức sạch (tự chuyển từ chế độ ước lượng thô sang học trọng số riêng cho 4 loại token), giữ nguyên lõi công thức dự báo.

| Phép thử (Antigravity — `Gemini Models`) | Số lệnh | Trúng | Độ rộng thường gặp (cận trên / cận dưới) |
|---|---|---|---|
| Trước khi chạy (lệnh đủ dữ liệu `ok`; 0,0% dưới, 4,5% vượt) | 22 | **95,5%** | 11,0× |
| Trước khi chạy (tập lệnh có ≥ 3 bước) | 20 | **95,0%** | 9,1× |
| Sau bước thứ 3 của lượt chạy (5,0% dưới, 15,0% vượt) | 20 | **80,0%** | 5,0× |

Cảnh báo phình kích hoạt ở **0 / 22** lệnh trong đợt kiểm chứng này.

## Giới hạn đã biết

- Xây và đo trên cách dùng thực tế của một người trên Windows (nhóm `Gemini Models`). Các mô hình, thói quen khác và nhóm `Claude and GPT models` cần gom thêm mẫu hiệu chuẩn riêng.
- Hiện chỉ chạy ở tầng CLI (chưa có plugin thanh trạng thái UI tích hợp trong IDE).
- Số đô la là giá API công khai tham khảo, **không phải** tiền gói thuê bao của bạn; mô hình chưa có giá công khai hiển thị `?`/`+` trong khi dự báo `%` chạy trực tiếp từ 4 loại token.
- Cách xử lý đường dẫn macOS và Linux đã có unit test nhưng chưa kiểm chứng trên máy macOS/Linux thật.

## Phát triển

```bash
npm install
npm run typecheck
npm run build
npm test
```

Test chỉ dùng dữ liệu mẫu giả, không dùng lịch sử thật. Xem [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) và [CHANGELOG.md](CHANGELOG.md).

## Giấy phép

Phát hành theo giấy phép Apache-2.0. Xem chi tiết tại [LICENSE](LICENSE).
