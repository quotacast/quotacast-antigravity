# quotacast-antigravity — Phụ lục kỹ thuật

Tài liệu kỹ thuật dành cho kỹ sư và AI agent làm việc trực tiếp trên repo `quotacast-antigravity`. Đọc [docs/01-ke-hoach.md](01-ke-hoach.md) trước để nắm bối cảnh sản phẩm.

> **Quy tắc nguồn chuẩn:** Mọi khối nằm giữa `<!-- AUTO:START:... -->` và `<!-- AUTO:END:... -->` được sinh trực tiếp từ mã nguồn qua `npm run docs:sync` và được kiểm tra tự động trong `npm test`. Khi đối chiếu công thức nghiên cứu chi tiết, xem thêm [docs/phuong-phap.md](phuong-phap.md) và [docs/bien-so.md](bien-so.md).

## 1. Kiến trúc & danh sách module (`src/`)

Mã nguồn viết bằng TypeScript thuần chuẩn ESM (`erasableSyntaxOnly`, chạy thẳng trên Node.js `>= 22.18` không cần bước biên dịch, 0 runtime dependencies). Mọi file nguồn đặt phẳng trong `src/` (được kiểm soát bởi test kiểm tra không có mã gọi mạng trong `test/security.test.ts`).

<!-- AUTO:START:src-files -->
| File (`src/`) | Vai trò |
| --- | --- |
| `actions.ts` | Đọc một lần dùng công cụ thành CON TRỎ: đường dẫn file, khoảng dòng, tên lệnh, thành công hay lỗi. |
| `alerts.ts` | Khi nào thì lên tiếng. Ngưỡng nằm trong file cấu hình; nhích vài % thì im lặng. |
| `antigravity-quota.ts` | Hạn mức Antigravity đọc từ JSON của `agy usage --json` do người dùng pipe vào stdin. |
| `antigravity-status.ts` | Quy đổi token → % hạn mức 5 giờ và thanh trạng thái 1 dòng cho Antigravity. |
| `antigravity.ts` | Đọc lịch sử cục bộ của Antigravity (chỉ đọc transcript.jsonl, không mạng, không giữ nội dung). |
| `auto-label.ts` | SỰ THẬT đo được của một lệnh, lấy từ log sau khi lệnh xong. Không gọi mô hình, không tốn token. |
| `autostart.ts` | Quản lý chạy ngầm & tự khởi động Windows (Current User, Startup VBS + PID lock, 0 thư viện ngoài, không cần Admin). |
| `backtest.ts` | Chạy thử dự báo trên lịch sử cũ. Chỉ làm việc với con số. Phương pháp: docs/phuong-phap.md. |
| `bench.ts` | Nhận diện và tách dữ liệu bài test (bench) khỏi lịch sử thật khi học dự báo. |
| `burn.ts` | Tốc độ tiêu thụ (burn rate) theo token và USD quy đổi. |
| `cli.ts` | Điểm vào dòng lệnh (CLI): phân tích cờ `--dir`, `--conversation`, `--prompt`, `--kho`, `--bench` và điều phối các lệnh Antigravity. |
| `config.ts` | Cấu hình: một file duy nhất trong kho (mặc định ~/.token-forecast/cau-hinh.json). |
| `control.ts` | Lệnh điều khiển cấu hình cục bộ (dùng cho `config` / `cau-hinh`). Chạy hoàn toàn trên máy. |
| `diagnose.ts` | Chẩn đoán nhiều phiên song song, thủ phạm đốt hạn mức & báo động sau lệnh (100% cục bộ, chỉ đọc). |
| `forecast.ts` | Dự báo một lệnh. Chỉ làm việc với con số và mã nhãn; không đọc gì từ lời giao việc. |
| `format.ts` | Định dạng bảng dự án, bảng lệnh và bảng mô hình ra terminal (chỉ số, không nội dung). |
| `labels.ts` | Nhãn [tf] do agent ghi trong câu trả lời. Giữ mã ngắn, thêm vài chữ mô tả nếu agent ghi. |
| `messages.ts` | Mọi thông báo cho người dùng, hai ngôn ngữ. Với người dùng gói, mọi số % là % của TỔNG hạn mức 5 giờ. |
| `percent.ts` | % hạn mức 5 giờ: chuẩn hóa 4 loại token và hồi quy trọng số không âm (nonNegativeFit). |
| `pricing.ts` | Giá API công khai, USD cho 1 triệu token. Dùng để quy đổi, KHÔNG phải tiền gói Pro. |
| `records.ts` | Bản ghi lệnh: chỉ gồm mã, mốc giờ và con số. 4 loại token giữ riêng cho từng bước và từng lệnh. |
| `signals.ts` | Tín hiệu từ lời giao việc. Quy tắc riêng tư: đọc trong bộ nhớ, chỉ trả về CON SỐ và có/không. |
| `store.ts` | Kho của quotacast trên máy (mặc định ~/.token-forecast). Chỉ chứa mã và con số. |
| `types.ts` | Khai báo kiểu dữ liệu cốt lõi (`Usage`, `Totals`, `Step`, `Command`, `Project`, `Report`). |
| `variables.ts` | Biến số biết TRƯỚC khi chạy (docs/bien-so.md, nhóm A), quy thành mã bậc để dùng làm tín hiệu dự báo. |
| `watch.ts` | Theo dõi phiên Antigravity thời gian thực & cảnh báo sớm khi đốt quota bất thường (100% cục bộ, 0 thư viện ngoài). |
<!-- AUTO:END:src-files -->

## 2. Nguồn dữ liệu & đếm token (Antigravity)

Bộ đọc `src/antigravity.ts` xuất ra kiểu báo cáo chuẩn `Report` (`src/types.ts`) để dùng chung lõi tính toán (`records.ts`, `forecast.ts`, `backtest.ts`, `burn.ts`, `format.ts`):

| Khía cạnh | Antigravity CLI |
|---|---|
| Nguồn log cục bộ (chỉ đọc) | `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` |
| File bị bỏ qua có chủ đích | `transcript_full.jsonl`, file `.jsonl` lạ, symlink, thư mục không có quyền đọc |
| Tách ranh giới lệnh | Dòng `type: "USER_INPUT"` |
| Lượt tính token | Dòng `source: "MODEL"`, `type: "PLANNER_RESPONSE"` (khử trùng theo `conversationId + step_index`) |
| 4 loại token giữ riêng | `input_tokens`, `output_tokens`, `cache_read_tokens` (`write5m = write1h = 0`) |
| Nguồn `%` hạn mức | Pipe `agy usage --json` vào `stdin` (`remaining_fraction` số thực 0..1 → `used = (1 - remaining_fraction) * 100`) |
| Kho lưu mốc hạn mức | `~/.token-forecast/han-muc-antigravity.jsonl` (chia theo nhóm `Gemini Models` và `Claude and GPT models`) |
| Bảng giá API (`src/pricing.ts`) | Giữ cả mô hình Gemini lẫn Claude (phục vụ nhóm `Claude and GPT models` và `BASE_MODEL` của `percent.ts`); mô hình ngoài bảng trả `null`, hiển thị `?`/`+`, quy đổi `%` chạy trực tiếp từ token không cần USD |

## 3. Công thức lõi, hằng số & ngưỡng cảnh báo

### Công thức chi phí một lệnh (`docs/phuong-phap.md`)

```text
chi phí ≈ giá_đọc_đệm × (N × C₀ + Δ × N(N − 1) / 2)
        + giá_đầu_ra  × (N × o)
        + phần ghi đệm / đầu vào mới
```

- **`C₀` (biết trước):** ngữ cảnh bước đầu của lệnh. Trong hội thoại đang chạy (`--conversation <id>`) lấy `endContext` của bước cuối lệnh trước; hội thoại mới tinh lấy trung vị đầu phiên `startStats` (tuyệt đối không kế thừa `endContext` của hội thoại dài khác).
- **`N, Δ, o` (phải dự báo):** số bước, tốc độ tăng ngữ cảnh mỗi bước, đầu ra mỗi bước — lấy trung vị (`typical`) của nhóm lịch sử đã lọc theo `PROVEN = ['lang']`.
- **Khoảng 80% & hiệu chỉnh:** tính tỷ số sai số thực tế / công thức theo thứ tự thời gian (không nhìn trước tương lai) trên toàn bộ lịch sử học được đã lọc sạch bench, lấy phân vị `p10–p90`, áp dụng `WIDE` khi ít dữ liệu (`< MIN_ALL` lệnh hoặc chưa đủ tỷ số), và áp dụng hệ số nới bất đối xứng `widening(ratios) -> { lo, hi }` theo đúng tổng mục tiêu `target = 0,8` (`budget = 0,2`, `half = 0,1`): (1) tổng trượt `loMiss + hiMiss <= 0,2` → `{ 1, 1 }`; (2) chỉ 1 đuôi vượt `0,1` → đuôi kia giữ `1`, đuôi vượt lấy `quantile(needs, min(1, target + otherMiss))`; (3) cả 2 đuôi vượt `0,1` → mỗi đuôi lấy `quantile(needs, 1 - half)`, áp `[lo / kLo, hi * kHi]`.
- **Cập nhật trong lúc chạy (`running`, từ bước 2):** cố định phần đã tiêu làm sàn, thay `Δ` và `o` bằng số đo thật của lệnh, ước lượng số bước còn lại từ các lệnh cũ đã đi quá bước hiện tại. Đường dẫn Antigravity gọi trực tiếp `running(..., { tokenOnly: true })` (tính trực tiếp trên 4 loại token, không cần giá USD) và `isBloated()` từ `src/alerts.ts`, nhận diện lệnh đang chạy từ `transcript.jsonl` (mỗi `PLANNER_RESPONSE` được ghi ra đĩa ngay giữa phiên).

<!-- AUTO:START:forecast-constants -->
#### Hằng số lõi dự báo, quy đổi & bộ nhãn

| Hằng số / tập mã | Giá trị | Nguồn |
| --- | --- | --- |
| `MIN_ANY` | 5 | `src/forecast.ts` — dưới mức này chỉ có mức tối thiểu |
| `MIN_GROUP` | 20 | `src/forecast.ts` — số lệnh tối thiểu để dùng nhóm riêng |
| `MIN_ALL` | 30 | `src/forecast.ts` — dưới mức này khoảng bị nới rộng |
| `WIDE` | lo = 0.25, hi = 6 | `src/forecast.ts` — hệ số nới tối thiểu khi ít dữ liệu |
| `CALIBRATION` | recent = 30, target = 0.8, cap = 4, minRatios = 10 | `src/forecast.ts` — hiệu chỉnh `widening(ratios)` bất đối xứng `{ lo, hi }` (3 nhánh theo tổng mục tiêu `target`) |
| `PROVEN` | `lang` | `src/variables.ts` — tín hiệu đã chứng minh được phép lọc nhóm |
| `MIN_ROUGH` / `MIN_WEIGHTS` | 5 / 30 | `src/percent.ts` — số khoảng sạch cho quy đổi thô / hồi quy 4 loại token |
| `TYPES` (ý định) | `question`, `explore`, `change`, `fix`, `build`, `ops`, `run-plan` | `src/labels.ts` |
| `TOPICS` (chủ đề) | `measure`, `forecast`, `hooks`, `display`, `docs`, `bench`, `new` | `src/labels.ts` |
| `INTERACTIONS` (kiểu tương tác) | `directive`, `feedback-loop`, `task-iteration`, `learning`, `validation` | `src/labels.ts` |

#### Ngưỡng cảnh báo & cấu hình mặc định (`src/config.ts`)

| Khóa CLI (`config`) | Khóa lưu JSON | Mặc định |
| --- | --- | --- |
| `language` | `ngon_ngu` | `"en"` |
| `big-command` | `nguong_lenh_lon` | `0.25` |
| `battery` | `muc_pin` | `[20,10]` |
| `bloat-points` | `phinh_diem` | `3` |
| `bloat-ratio` | `phinh_ty_le` | `0.25` |
| `group-min` | `nhom_toi_thieu` | `20` |
| `save-text` | `luu_chu` | `true` |
<!-- AUTO:END:forecast-constants -->

## 4. Danh sách lệnh CLI & cờ tham số

<!-- AUTO:START:cli-commands -->
#### Lệnh dòng lệnh (`node src/cli.ts <lệnh>`)

| Lệnh | Tác dụng |
| --- | --- |
| `du-an` | tốc độ tiêu thụ & chi phí theo hội thoại (mặc định) |
| `lenh <id>` | chi phí theo từng lệnh của một hội thoại |
| `mo-hinh` | số đầy đủ theo mô hình, để đối chiếu |
| `quota` | % hạn mức theo nhóm mô hình đã ghi gần nhất (tên phụ: han-muc) |
| `log-quota` | ghi % hạn mức từ stdin (pipe agy usage --json) (tên phụ: ghi-han-muc) |
| `statusline` | xem nhanh thanh trạng thái 1 dòng (hạn mức + dự báo lệnh tới / đang chạy) |
| `diagnose` | bắt bệnh nhiều phiên song song, nguyên nhân đốt hạn mức & tiết kiệm ước tính (tên phụ: benh) |
| `review` | kiểm tra lệnh vừa hoàn thành gần nhất xem có đốt bất thường không (tên phụ: sau-lenh) |
| `watch` | theo dõi phiên đang chạy thời gian thực & báo động sớm (tên phụ: theo-doi) |
| `enable` | bật tự khởi động cùng Windows & chạy ngầm watch --alert ngay |
| `disable` | dừng watch --alert chạy ngầm & gỡ tự khởi động Windows |
| `status` | xem trạng thái tiến trình watch chạy ngầm & tự khởi động Windows |
| `quy-doi` | hướng dẫn hiệu chuẩn quy đổi token sang % hạn mức 5 giờ |
| `hoc` | đọc toàn bộ lịch sử cục bộ, ghi bản tóm tắt (chỉ số) vào kho |
| `bien-so` | đánh giá walk-forward dự báo trên dữ liệu mới (--tu, --den đổi khoảng thời gian) |
| `config [k=v]` | xem hoặc đổi cấu hình, ví dụ language=vi, big-command=0.25 (tên phụ: cau-hinh) |

#### Cờ dòng lệnh

| Cờ | Tác dụng |
| --- | --- |
| `--dir <thư mục>` | thư mục lịch sử Antigravity brain (mặc định ~/.gemini/antigravity/brain) |
| `--conversation <id>` | mã hội thoại hiện tại (dùng cho statusline/log-quota/review) |
| `--prompt <chuỗi>` | lời giao việc hiện tại để trích ngôn ngữ (hoặc biến môi trường QUOTACAST_PROMPT) |
| `--window <5h\|7d\|all>` | cửa sổ thời gian cho diagnose (mặc định: 5h, tự lùi 7d nếu 5h chưa có lệnh) |
| `--tip` | thêm 1 dòng cảnh báo cho statusline/log-quota nếu lệnh vừa xong bất thường |
| `--alert` | bật âm thanh + thông báo góc màn hình Windows cho lệnh watch |
| `--lang <en\|vi>` | ngôn ngữ hiển thị thẻ cảnh báo cho watch/enable (mặc định en, hoặc QUOTACAST_LANG) |
| `--interval <ms>` | chu kỳ quét log (ms) cho watch (mặc định 1500, tối thiểu 500) |
| `--max-burn <pct>` | ngưỡng % hạn mức đốt trong 1 lượt cho watch (mặc định 5) |
| `--max-steps <n>` | ngưỡng dự phòng số bước gọi tool khi chưa có hệ số % (mặc định 12) |
| `--max-c0 <n>` | ngưỡng ngữ cảnh C0 cảnh báo cho watch (mặc định 400000) |
| `--max-streak <n>` | ngưỡng số lần lặp cùng 1 tool liên tiếp cho watch (mặc định 3) |
| `--bench` | gắn thẻ phiên bài test (hoặc QUOTACAST_BENCH=1) để tách khỏi lịch sử thật |
| `--gom-bench` | tính gộp cả dữ liệu bài test khi chạy bien-so / diagnose / review |
| `--so <n>` | số lệnh gần nhất cần hiện (mặc định 20, 0 = tất cả) |
| `--kho <thư mục>` | nơi lưu số hạn mức (mặc định ~/.token-forecast) |

Tên phụ tiếng Việt (`ALIASES`): `cau-hinh` → `config` · `han-muc` → `quota` · `ghi-han-muc` → `log-quota` · `benh` → `diagnose` · `sau-lenh` → `review` · `theo-doi` → `watch`.
<!-- AUTO:END:cli-commands -->

## 5. Riêng tư & bảo mật

1. **Chỉ trên máy (100% local-first):** bản tóm tắt theo phiên (`~/.token-forecast/phien/*.json`), mốc hạn mức (`han-muc-antigravity.jsonl`) và cấu hình (`cau-hinh.json`). Không bao giờ lưu nội dung câu lệnh, câu trả lời hay mã nguồn; `config save-text=off` xóa cả tên phiên, recap và mô tả ngắn.
2. **Dữ liệu test giả lập:** chỉ tạo trong `tmpdir`; tuyệt đối không đưa log thật vào repo.
3. **Kiểm chứng tự động 0 mã gọi mạng:** `test/security.test.ts` quét toàn bộ file trong `src/` và khẳng định không tồn tại `fetch(`, `node:http(s)`, `node:net`, `node:dgram`, `node:tls`, `XMLHttpRequest` hay `WebSocket(`. Công cụ không tự gọi `agy`; người dùng chủ động pipe đầu ra `agy usage --json` vào `stdin`.

## 6. Nhật ký quyết định kỹ thuật quan trọng

| Quyết định | Lý do & bằng chứng đo được |
|---|---|
| **Không đoán giá API cho mô hình lạ** | Tránh sai số âm thầm; `costUSD()` trả `null`, hiển thị `?`/`+` và cảnh báo rõ tên mô hình chưa có giá. Quy đổi `%` cho Antigravity tính thẳng từ 4 loại token, không phụ thuộc USD; giữ cả bảng giá Claude và Gemini trong `src/pricing.ts` để phục vụ nhóm `Claude and GPT models` và chuẩn hóa `BASE_MODEL`. |
| **Dùng `remaining_fraction` số thực của `agy usage --json` qua `stdin`** | Log cục bộ Antigravity không lưu `%` hạn mức; `agy usage --json` trả số thực chính xác 16 chữ số theo từng nhóm (`Gemini Models`, `Claude and GPT models`). Nhận qua `stdin` giữ công cụ 100% không gọi mạng và cho phép hiệu chuẩn `rough` ngay từ 1 khoảng sạch (lên `nonNegativeFit` 4 loại token từ 30 khoảng sạch). |
| **Tách `C₀` theo `conversationId`** | Nếu không truyền `--conversation`, một hội thoại mới tinh sẽ bị kế thừa `endContext` lớn của hội thoại dài khác. Đã bổ sung `--conversation` + `--prompt` (hoặc `QUOTACAST_PROMPT`) để hội thoại mới luôn dùng `startStats`. |
| **Tách dữ liệu bài test (`bench`) theo cờ/file/thư mục** | Tách mặc định trong `src/bench.ts` qua `QUOTACAST_BENCH=1`, `--bench`, file `.quotacast-bench` và tên thư mục bench chuẩn để dữ liệu bài test không làm lệch `startStats`/`typical`/`widening`. |
| **Chốt `widening` bất đối xứng `{ lo, hi }` theo 3 nhánh (tổng mục tiêu `0,8`)** | 3 nhánh khép kín theo tổng mục tiêu `target = 0,8`: tổng trượt `≤ 20%` giữ `{ 1, 1 }`, lệch 1 đuôi lấy `target + otherMiss`, lệch cả 2 đuôi lấy `1 - half`. Chấm mù sau mốc `8e7a61b` đạt **95,5%** Nhịp 1 (22 lệnh `ok`, rộng 11,0×) và **80,0%** Nhịp 2 sau bước 3 (20 lệnh, rộng 5,0×) khi đủ `30/30` khoảng sạch `weights`. |
| **Giữ Nhịp 2 (`running()` + `isBloated`) ở tầng CLI 0 token** | Đã xác minh `transcript.jsonl` flush từng bước `PLANNER_RESPONSE` ra đĩa ngay giữa phiên; nối trực tiếp `running(..., { tokenOnly: true })` và `isBloated()` trong `src/antigravity-status.ts`. Do backend Antigravity App tới bản `2.40.0` còn lỗi `proto_utils.go` với `metadata.user_markdown`, giữ Nhịp 2 chạy ở tầng CLI 0 token thay vì tiêm `systemMessage`. |
| **Chuẩn hóa CLI song ngữ (`en` mặc định / `vi`) & giữ kho `~/.token-forecast`** | `src/cli.ts` đọc sớm `ngon_ngu` (mặc định `en`, hỗ trợ `vi`) cho `--help`, lỗi tham số và khối `catch` (`Error:` / `Lỗi:`), còn `scripts/sync-docs.ts` ưu tiên đọc `HELP_VI` để giữ `docs/02-ky-thuat.md` đồng nhất tiếng Việt. Giữ nguyên `~/.token-forecast`, `TOKEN_FORECAST_DIR` và `han-muc-antigravity.jsonl` để không mất dữ liệu hiệu chuẩn cũ. |
| **Chẩn đoán nhiều phiên song song (`diagnose`) & báo động sau lệnh (`review` / `--tip`)** | `src/diagnose.ts` tái sử dụng trực tiếp `startStats()`, `typical()`, `agToPercent()` và `report.cacheMisses` (không sửa `src/forecast.ts`). Ước tính tiết kiệm dùng mốc trần thực tế `capC0 = max(3 × baselineC0, 50k)` (fallback sang token khi chưa có mốc `agy`); báo động sau lệnh chỉ bật khi vượt đồng thời `max(2,5 × p50, p90)` và sàn `≥ 3,0%` (hoặc `≥ 2M` token) để tránh làm phiền, giữ nguyên hợp đồng 1 dòng mặc định cho `statusline`/`log-quota`. |
