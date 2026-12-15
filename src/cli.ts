#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { agQuotaReport, parseAgUsage, readAgSamples, saveAgSample, type AgQuotaSample } from './antigravity-quota.ts';
import { agStatusLineFull, agWalkForward, agWalkForwardText, type AgStatusOptions } from './antigravity-status.ts';
import { defaultAntigravityDir, readAntigravityHistory } from './antigravity.ts';
import { antigravityProjectTable, burnRateLines } from './burn.ts';
import { DEFAULTS, readConfig } from './config.ts';
import { ALIASES, runControl } from './control.ts';
import {
  diagnoseHistory,
  formatDiagnosis,
  formatReviewLine,
  reviewLastCommand,
  type WindowMode,
} from './diagnose.ts';
import { tuning } from './forecast.ts';
import { commandTable, modelTable } from './format.ts';
import type { Lang } from './messages.ts';
import { defaultStoreDir, learnReport } from './store.ts';

const HELP = `quotacast-antigravity: token usage & quota forecast from local Antigravity history (read-only, local-only)

  du-an              burn rate & cost by conversation (default)
  lenh <id>          cost per command for a conversation
  mo-hinh            full token totals by model, for cross-checking
  quota              % of usage limit by model group recorded most recently (alias: han-muc)
  log-quota          record % quota from stdin (pipe agy usage --json) (alias: ghi-han-muc)
  statusline         print 1-line status bar (quota + next-task / in-run forecast)
  diagnose           rank parallel sessions, root causes & estimated quota savings (alias: benh)
  review             check the most recent completed command for abnormal burn (alias: sau-lenh)
  quy-doi            instructions for token-to-% conversion calibration
  hoc                scan local history and save numeric session digests to store
  bien-so            walk-forward forecast evaluation (--tu, --den set time window)
  config [k=v]       view or change settings, e.g. language=vi, big-command=0.25 (alias: cau-hinh)

  --dir <path>           Antigravity brain history directory (default ~/.gemini/antigravity/brain)
  --conversation <id>    current conversation id (for statusline/log-quota/review)
  --prompt <text>        current prompt text for language detection (or QUOTACAST_PROMPT env)
  --window <5h|7d|all>   time window for diagnose (default: 5h, falls back to 7d if 5h is empty)
  --tip                  append a 1-line warning to statusline/log-quota if last task was abnormal
  --bench                tag benchmark session (or QUOTACAST_BENCH=1) to exclude from real history
  --gom-bench            include benchmark data in bien-so / diagnose / review
  --so <n>               number of recent commands to show (default 20, 0 = all)
  --kho <path>           local store directory (default ~/.token-forecast)`;

const HELP_VI = `quotacast-antigravity: bảng chi phí token & dự báo hạn mức từ lịch sử Antigravity (chỉ đọc, chạy trên máy)

  du-an              tốc độ tiêu thụ & chi phí theo hội thoại (mặc định)
  lenh <id>          chi phí theo từng lệnh của một hội thoại
  mo-hinh            số đầy đủ theo mô hình, để đối chiếu
  quota              % hạn mức theo nhóm mô hình đã ghi gần nhất (tên phụ: han-muc)
  log-quota          ghi % hạn mức từ stdin (pipe agy usage --json) (tên phụ: ghi-han-muc)
  statusline         xem nhanh thanh trạng thái 1 dòng (hạn mức + dự báo lệnh tới / đang chạy)
  diagnose           bắt bệnh nhiều phiên song song, nguyên nhân đốt hạn mức & tiết kiệm ước tính (tên phụ: benh)
  review             kiểm tra lệnh vừa hoàn thành gần nhất xem có đốt bất thường không (tên phụ: sau-lenh)
  quy-doi            hướng dẫn hiệu chuẩn quy đổi token sang % hạn mức 5 giờ
  hoc                đọc toàn bộ lịch sử cục bộ, ghi bản tóm tắt (chỉ số) vào kho
  bien-so            đánh giá walk-forward dự báo trên dữ liệu mới (--tu, --den đổi khoảng thời gian)
  config [k=v]       xem hoặc đổi cấu hình, ví dụ language=vi, big-command=0.25 (tên phụ: cau-hinh)

  --dir <thư mục>        thư mục lịch sử Antigravity brain (mặc định ~/.gemini/antigravity/brain)
  --conversation <id>    mã hội thoại hiện tại (dùng cho statusline/log-quota/review)
  --prompt <chuỗi>       lời giao việc hiện tại để trích ngôn ngữ (hoặc biến môi trường QUOTACAST_PROMPT)
  --window <5h|7d|all>   cửa sổ thời gian cho diagnose (mặc định: 5h, tự lùi 7d nếu 5h chưa có lệnh)
  --tip                  thêm 1 dòng cảnh báo cho statusline/log-quota nếu lệnh vừa xong bất thường
  --bench                gắn thẻ phiên bài test (hoặc QUOTACAST_BENCH=1) để tách khỏi lịch sử thật
  --gom-bench            tính gộp cả dữ liệu bài test khi chạy bien-so / diagnose / review
  --so <n>               số lệnh gần nhất cần hiện (mặc định 20, 0 = tất cả)
  --kho <thư mục>        nơi lưu số hạn mức (mặc định ~/.token-forecast)`;

let currentLang: Lang = DEFAULTS.ngon_ngu;
const msg = (vi: string, en: string, lang: Lang = currentLang) => (lang === 'vi' ? vi : en);
const helpOf = (lang: Lang = currentLang) => (lang === 'vi' ? HELP_VI : HELP);

function earlyStoreFromArgv(argv: string[]): string {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--kho' && argv[i + 1]) return argv[i + 1]!;
    if (arg.startsWith('--kho=') && arg.length > 6) return arg.slice(6);
  }
  return defaultStoreDir();
}

const MAX_STDIN = 5 * 1024 * 1024;

async function readStdin(): Promise<string> {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > MAX_STDIN) throw new Error('stdin too large');
  }
  return text;
}

/** Ghi hạn mức Antigravity từ đầu ra JSON của `agy usage --json` pipe qua stdin (không gọi mạng). */
async function recordAgLimits(
  store: string,
  brainDir: string,
  options: AgStatusOptions,
  bench = false,
  showTip = false,
): Promise<number> {
  let raw = '';
  try { raw = await readStdin(); } catch { /* đầu vào quá lớn: bỏ qua */ }
  const now = new Date();
  const config = await readConfig(store);
  const sample = parseAgUsage(raw, now, { bench });
  let samples: AgQuotaSample[] = sample ? [sample] : [];
  let failed = false;
  try {
    if (sample) await saveAgSample(store, sample);
    const saved = await readAgSamples(store);
    samples = saved.length ? saved : samples;
  } catch { failed = true; }
  const report = await readAntigravityHistory(brainDir).catch(() => null);
  const suffix = failed ? (config.ngon_ngu === 'vi' ? ' (không ghi được file)' : ' (cannot write file)') : '';
  console.log(`${agStatusLineFull(samples, report, config, now, options).line}${suffix}`);
  if (showTip && report) {
    const tipLine = formatReviewLine(
      reviewLastCommand(report, samples, config, now, {
        ...(options.conversationId && { conversationId: options.conversationId }),
        ...(options.includeBench && { includeBench: true }),
      }),
      config.ngon_ngu,
      { onlyIfAbnormal: true },
    );
    if (tipLine) console.log(tipLine);
  }
  return 0;
}

/** Xem nhanh thanh trạng thái 1 dòng của Antigravity từ các mốc đã lưu và transcript cục bộ. */
async function showAgStatusLine(
  store: string,
  brainDir: string,
  options: AgStatusOptions,
  showTip = false,
): Promise<number> {
  const now = new Date();
  const [config, samples, report] = await Promise.all([
    readConfig(store),
    readAgSamples(store),
    readAntigravityHistory(brainDir).catch(() => null),
  ]);
  console.log(agStatusLineFull(samples, report, config, now, options).line);
  if (showTip && report) {
    const tipLine = formatReviewLine(
      reviewLastCommand(report, samples, config, now, {
        ...(options.conversationId && { conversationId: options.conversationId }),
        ...(options.includeBench && { includeBench: true }),
      }),
      config.ngon_ngu,
      { onlyIfAbnormal: true },
    );
    if (tipLine) console.log(tipLine);
  }
  return 0;
}

async function main(): Promise<number> {
  currentLang = (await readConfig(earlyStoreFromArgv(process.argv)).catch(() => DEFAULTS)).ngon_ngu;
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      conversation: { type: 'string' },
      prompt: { type: 'string' },
      window: { type: 'string' },
      tip: { type: 'boolean' },
      bench: { type: 'boolean' },
      'gom-bench': { type: 'boolean' },
      so: { type: 'string' },
      kho: { type: 'string' },
      tu: { type: 'string' },
      den: { type: 'string' },
      'khong-hieu-chinh': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const store = values.kho ?? defaultStoreDir();
  currentLang = (await readConfig(store).catch(() => DEFAULTS)).ngon_ngu;
  if (values.bench) process.env.QUOTACAST_BENCH = '1';
  const includeBench = values['gom-bench'] === true;
  const showTip = values.tip === true;
  const [typed = 'du-an', name] = positionals;
  const command = Object.hasOwn(ALIASES, typed) ? ALIASES[typed]! : typed;
  const limit = Number(values.so ?? 20);
  if (values.help) { console.log(helpOf()); return 0; }
  if (values.window !== undefined && !['5h', '7d', 'all'].includes(values.window)) {
    console.error(msg(
      `Cửa sổ không hợp lệ: ${values.window}. Hỗ trợ: 5h, 7d, all.`,
      `Invalid window: ${values.window}. Supported: 5h, 7d, all.`,
    ));
    return 1;
  }
  if (!['du-an', 'lenh', 'mo-hinh', 'quota', 'log-quota', 'statusline', 'diagnose', 'review', 'quy-doi', 'hoc', 'bien-so', 'config'].includes(command) ||
      !Number.isInteger(limit) || limit < 0 ||
      (command === 'lenh' && !name)) {
    console.error(helpOf());
    return 1;
  }

  const agPrompt = values.prompt ?? process.env.QUOTACAST_PROMPT;
  const agStatusOpts: AgStatusOptions = {
    ...(values.conversation && { conversationId: values.conversation }),
    ...(agPrompt && { prompt: agPrompt }),
    ...(includeBench && { includeBench: true }),
  };
  const dir = values.dir ?? defaultAntigravityDir();

  if (command === 'log-quota') return recordAgLimits(store, dir, agStatusOpts, values.bench === true, showTip);
  if (command === 'statusline') return showAgStatusLine(store, dir, agStatusOpts, showTip);
  if (command === 'diagnose') {
    const now = new Date();
    const [config, samples, report] = await Promise.all([
      readConfig(store),
      readAgSamples(store),
      readAntigravityHistory(dir),
    ]);
    if (report.projects.length === 0) {
      console.error(msg(`Không tìm thấy lịch sử trong: ${dir}`, `No history found in: ${dir}`));
      return 1;
    }
    const winMode = (values.window as WindowMode | undefined) ?? 'auto';
    const res = diagnoseHistory(report, samples, config, now, {
      window: winMode,
      ...(values.tu && { since: values.tu }),
      ...(values.den && { until: values.den }),
      includeBench,
    });
    console.log(formatDiagnosis(res, config.ngon_ngu));
    return 0;
  }
  if (command === 'review') {
    const now = new Date();
    const [config, samples, report] = await Promise.all([
      readConfig(store),
      readAgSamples(store),
      readAntigravityHistory(dir),
    ]);
    if (report.projects.length === 0) {
      console.error(msg(`Không tìm thấy lịch sử trong: ${dir}`, `No history found in: ${dir}`));
      return 1;
    }
    const rev = reviewLastCommand(report, samples, config, now, {
      ...(values.conversation && { conversationId: values.conversation }),
      includeBench,
    });
    console.log(formatReviewLine(rev, config.ngon_ngu)!);
    return 0;
  }
  if (command === 'quota') {
    const config = await readConfig(store);
    console.log(agQuotaReport(await readAgSamples(store), new Date(), config.ngon_ngu));
    return 0;
  }
  if (command === 'quy-doi') {
    console.log(msg(
      'Hãy ghi mốc bằng `agy usage --json | node src/cli.ts log-quota` và xem thanh trạng thái quy đổi bằng `node src/cli.ts statusline`.',
      'Record quota samples with `agy usage --json | node src/cli.ts log-quota` and view conversion status with `node src/cli.ts statusline`.',
    ));
    return 0;
  }
  if (command === 'config') {
    const result = await runControl([command, ...positionals.slice(1)], store);
    (result.ok ? console.log : console.error)(result.text);
    return result.ok ? 0 : 1;
  }
  if (command === 'bien-so') {
    if (values['khong-hieu-chinh']) tuning.calibrate = false;
    const [config, samples, report] = await Promise.all([
      readConfig(store),
      readAgSamples(store),
      readAntigravityHistory(dir),
    ]);
    if (report.projects.length === 0) {
      console.error(msg(`Không tìm thấy lịch sử trong: ${dir}`, `No history found in: ${dir}`));
      return 1;
    }
    const res = agWalkForward(report, samples, {
      ...(values.tu && { since: values.tu }),
      ...(values.den && { until: values.den }),
      minGroup: config.nhom_toi_thieu,
      includeBench,
      config,
    });
    console.log(agWalkForwardText(res));
    return 0;
  }
  if (command === 'hoc') {
    const list = await learnReport(await readAntigravityHistory(dir), store);
    const count = list.reduce((a, d) => a + d.records.length, 0);
    console.log(msg(
      `Đã ghi ${list.length} phiên, ${count} lệnh vào ${store}.`,
      `Saved ${list.length} sessions, ${count} commands to ${store}.`,
    ));
    return 0;
  }

  const report = await readAntigravityHistory(dir);
  if (report.projects.length === 0) {
    console.error(msg(`Không tìm thấy lịch sử trong: ${dir}`, `No history found in: ${dir}`));
    return 1;
  }
  if (command === 'du-an') console.log(antigravityProjectTable(report));
  else if (command === 'mo-hinh') console.log(modelTable(report));
  else {
    const wanted = name!.toLowerCase();
    const exactMatch = report.projects.filter((p) => p.key.toLowerCase() === wanted || p.name.toLowerCase() === wanted);
    const matches = exactMatch.length ? exactMatch : report.projects.filter((p) => p.key.toLowerCase().includes(wanted));
    if (matches.length !== 1) {
      console.error(matches.length
        ? msg('Nhiều hội thoại khớp, hãy ghi rõ hơn:', 'Multiple conversations match, please be more specific:')
        : msg('Không có hội thoại này. Các hội thoại:', 'Conversation not found. Available conversations:'));
      for (const p of matches.length ? matches : report.projects) console.error(`  ${p.key}`);
      return 1;
    }
    const target = matches[0]!;
    const singleReport = { ...report, projects: [target], totals: target.totals };
    console.log([commandTable(report, target, limit), '', ...burnRateLines(singleReport)].join('\n'));
  }
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`${msg('Lỗi', 'Error')}: ${(error as Error).message}`);
  process.exitCode = 1;
}
