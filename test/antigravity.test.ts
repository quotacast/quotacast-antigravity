import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { findAntigravityTranscripts, readAntigravityHistory } from '../src/antigravity.ts';
import { antigravityProjectTable, burnSummary } from '../src/burn.ts';
import { costUSD } from '../src/pricing.ts';
import { digests } from '../src/records.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

const iso = (day: number, min: number, sec = 0) =>
  new Date(Date.UTC(2026, 11, day, 10, min, sec)).toISOString();

let brainRoot = '';
const convPriced = '11111111-aaaa-4000-8000-000000000001';
const convUnpriced = '22222222-bbbb-4000-8000-000000000002';

async function writeTranscript(convId: string, rawLines: string[], fileName = 'transcript.jsonl') {
  const logsDir = path.join(brainRoot, convId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(path.join(logsDir, fileName), rawLines.join('\n') + '\n', 'utf8');
}

before(async () => {
  brainRoot = await mkdtemp(path.join(tmpdir(), 'quotacast-ag-'));

  // Hội thoại 1: mô hình có giá công khai (gemini-2.5-flash), 2 lệnh, 1 lượt ngoài lệnh, 1 dòng trùng, 1 dòng hỏng, ký tự U+2028.
  const pricedRows = [
    // Lượt trước USER_INPUT đầu tiên -> tính vào outside.
    JSON.stringify({
      step_index: 0,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(10, 0, 0),
      model: 'gemini-2.5-flash',
      input_tokens: 1000,
      cache_read_tokens: 0,
      output_tokens: 100,
    }),
    // Lệnh 1 (có ký tự U+2028 trong nội dung, nhắc 1 file, không được giữ văn bản).
    JSON.stringify({
      step_index: 1,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: iso(10, 1, 0),
      content: 'NOI-DUNG-BI-MAT-AG\u2028sửa file src/app.ts giúp tôi',
    }),
    // Bước 1 của lệnh 1 (ghi 2 lần cùng step_index -> khử trùng lặp, giữ output lớn hơn).
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'RUNNING',
      created_at: iso(10, 1, 10),
      model: 'gemini-2.5-flash',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 100,
      thinking: 'SUY-NGHI-BI-MAT-1',
      tool_calls: [{ name: 'read_file', arguments: { secret: 'THAM-SO-BI-MAT' } }],
    }),
    JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(10, 1, 20),
      model: 'gemini-2.5-flash',
      input_tokens: 10_000,
      cache_read_tokens: 0,
      output_tokens: 400,
      thinking: 'SUY-NGHI-BI-MAT-1',
      tool_calls: [
        { name: 'read_file', arguments: { secret: 'THAM-SO-BI-MAT' } },
        { name: 'edit_file', arguments: { secret: 'THAM-SO-BI-MAT-2' } },
      ],
    }),
    // Dòng GENERIC và nguồn khác MODEL phải bị bỏ qua.
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: iso(10, 1, 25),
      content: 'KET-QUA-CONG-CU-BI-MAT',
      input_tokens: 999_999,
      output_tokens: 999_999,
    }),
    JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(10, 1, 26),
      model: 'gemini-2.5-flash',
      input_tokens: 888_888,
      output_tokens: 888_888,
    }),
    // Bước 2 của lệnh 1 (2 phút sau khi gửi lệnh).
    JSON.stringify({
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(10, 3, 0),
      model: 'gemini-2.5-flash',
      input_tokens: 4_000,
      cache_read_tokens: 10_000,
      output_tokens: 600,
    }),
    // Dòng JSON hỏng -> tăng badLines, không crash.
    '{dong-json-hong-BI-MAT',
    // Lệnh 2 (ngày hôm sau -> tổng 2 ngày hoạt động).
    JSON.stringify({
      step_index: 6,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: iso(11, 5, 0),
      content: 'please inspect error TS2345 in main.ts',
    }),
    JSON.stringify({
      step_index: 7,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(11, 7, 0),
      model: 'gemini-2.5-flash',
      input_tokens: 6_000,
      cache_read_tokens: 14_000,
      output_tokens: 500,
    }),
  ];
  await writeTranscript(convPriced, pricedRows, 'transcript.jsonl');

  // File transcript_full.jsonl và file .jsonl khác ở cùng thư mục PHẢI bị bỏ qua hoàn toàn.
  await writeTranscript(
    convPriced,
    [
      JSON.stringify({
        step_index: 99,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: iso(10, 9, 0),
        model: 'gemini-2.5-pro',
        input_tokens: 5_000_000,
        cache_read_tokens: 0,
        output_tokens: 5_000_000,
      }),
    ],
    'transcript_full.jsonl',
  );
  await writeFile(path.join(brainRoot, convPriced, 'stray.jsonl'), '{"type":"PLANNER_RESPONSE"}\n', 'utf8');

  // Hội thoại 2: mô hình chưa có trong bảng giá (không được tự đoán giá).
  const unpricedRows = [
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: iso(11, 20, 0),
      content: 'BI-MAT-HOI-THOAI-2',
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: iso(11, 21, 0),
      model: 'gemini-unreleased-mystery',
      input_tokens: 12_000,
      cache_read_tokens: 8_000,
      output_tokens: 1_000,
    }),
  ];
  await writeTranscript(convUnpriced, unpricedRows, 'transcript.jsonl');
});

after(async () => {
  await rm(brainRoot, { recursive: true, force: true });
});

test('antigravity: chỉ quét file transcript.jsonl đúng vị trí và hỗ trợ đường dẫn tùy chỉnh', async () => {
  const all = await findAntigravityTranscripts(brainRoot);
  assert.deepEqual(
    all.map((t) => [t.conversationId, path.basename(t.file)]),
    [
      [convPriced, 'transcript.jsonl'],
      [convUnpriced, 'transcript.jsonl'],
    ],
  );

  // Đường dẫn trỏ thẳng vào thư mục hội thoại.
  const byConvDir = await findAntigravityTranscripts(path.join(brainRoot, convPriced));
  assert.equal(byConvDir.length, 1);
  assert.equal(byConvDir[0]!.conversationId, convPriced);

  // Đường dẫn trỏ thẳng vào thư mục logs.
  const byLogsDir = await findAntigravityTranscripts(path.join(brainRoot, convPriced, '.system_generated', 'logs'));
  assert.equal(byLogsDir.length, 1);
  assert.equal(byLogsDir[0]!.conversationId, convPriced);

  // Đường dẫn trỏ thẳng vào file transcript.jsonl được nhận; transcript_full.jsonl bị từ chối.
  const byFile = await findAntigravityTranscripts(path.join(brainRoot, convPriced, '.system_generated', 'logs', 'transcript.jsonl'));
  assert.equal(byFile.length, 1);
  const byFull = await findAntigravityTranscripts(path.join(brainRoot, convPriced, '.system_generated', 'logs', 'transcript_full.jsonl'));
  assert.equal(byFull.length, 0);

  // Thư mục không tồn tại -> rỗng, không ném lỗi.
  assert.deepEqual(await findAntigravityTranscripts(path.join(brainRoot, 'khong-ton-tai')), []);
});

test('antigravity: trích xuất đúng token, tách lệnh theo USER_INPUT, khử trùng lặp và không đọc transcript_full.jsonl', async () => {
  const report = await readAntigravityHistory(brainRoot);
  assert.equal(report.files, 2);
  assert.equal(report.badLines, 1);
  assert.equal(report.duplicateLines, 1);
  assert.equal(report.projects.length, 2);

  // Kiểm tra hội thoại có giá công khai.
  const p1 = report.projects.find((p) => p.key === convPriced)!;
  assert.equal(p1.commands.length, 2);
  assert.equal(p1.outside.turns, 1);
  assert.equal(p1.outside.input, 1000);
  assert.equal(p1.outside.output, 100);

  const [cmd1, cmd2] = p1.commands;
  assert.equal(cmd1!.steps.length, 2);
  assert.equal(cmd1!.totals.input, 14_000);
  assert.equal(cmd1!.totals.read, 10_000);
  assert.equal(cmd1!.totals.output, 1_000);
  assert.equal(cmd1!.totals.toolCalls, 2);
  assert.equal(cmd1!.steps[0]!.context, 10_000);
  assert.equal(cmd1!.steps[1]!.context, 14_000);
  assert.equal(cmd1!.signals.files, 1);
  assert.equal(cmd1!.signals.lang, 'vi');

  assert.equal(cmd2!.steps.length, 1);
  assert.equal(cmd2!.totals.input, 6_000);
  assert.equal(cmd2!.totals.read, 14_000);
  assert.equal(cmd2!.totals.output, 500);
  assert.equal(cmd2!.signals.hasLog, true);
  assert.equal(cmd2!.signals.lang, 'en');

  // Tổng các lệnh + ngoài lệnh == tổng dự án, không bị lẫn dữ liệu từ transcript_full.jsonl.
  assert.equal(p1.totals.input, 1_000 + 14_000 + 6_000);
  assert.equal(p1.totals.read, 24_000);
  assert.equal(p1.totals.output, 1_600);
  assert.equal(p1.totals.unpricedTurns, 0);
  assert.ok(!report.models.has('gemini-2.5-pro'), 'transcript_full.jsonl không được phép đọc');

  // Không có dữ liệu bí mật nào lọt vào Report hoặc Digest.
  const serialized = JSON.stringify({ projects: report.projects, digests: digests(report) });
  for (const secret of ['NOI-DUNG-BI-MAT-AG', 'SUY-NGHI-BI-MAT', 'THAM-SO-BI-MAT', 'KET-QUA-CONG-CU-BI-MAT', 'BI-MAT-HOI-THOAI-2']) {
    assert.ok(!serialized.includes(secret), `lộ nội dung: ${secret}`);
  }
});

test('antigravity: bảng giá Gemini tính đúng USD và không tự đoán giá mô hình lạ', async () => {
  const u = { input: 1_000_000, output: 1_000_000, write5m: 0, write1h: 0, read: 1_000_000, webSearches: 0 };
  // gemini-2.5-flash: input 0.3, read 0.03, output 2.5
  assert.ok(Math.abs(costUSD('gemini-2.5-flash', u, false)! - (0.3 + 0.03 + 2.5)) < 1e-9);
  // gemini-2.5-pro <= 200k vs > 200k (1M + 1M > 200k -> long tier: 2.5 + 0.25 + 15)
  assert.ok(Math.abs(costUSD('gemini-2.5-pro', u, false)! - (2.5 + 0.25 + 15)) < 1e-9);
  const shortU = { input: 100_000, output: 100_000, write5m: 0, write1h: 0, read: 50_000, webSearches: 0 };
  assert.ok(Math.abs(costUSD('gemini-2.5-pro', shortU, false)! - (0.125 + 0.00625 + 1.0)) < 1e-9);
  // Mô hình chưa có trong bảng giá -> null, không đoán.
  assert.equal(costUSD('gemini-unreleased-mystery', u, false), null);
  assert.equal(costUSD('gemini-4-neon-high', u, false), null);

  const report = await readAntigravityHistory(brainRoot);
  const p2 = report.projects.find((p) => p.key === convUnpriced)!;
  assert.equal(p2.totals.unpricedTurns, 1);
  assert.equal(p2.totals.usd, 0);
  assert.equal(p2.commands[0]!.steps[0]!.usd, null);
});

test('antigravity: lõi burn rate tái sử dụng digests/typical và hiển thị rõ mô hình chưa có giá', async () => {
  // Kiểm tra trên riêng hội thoại có giá.
  const pricedOnly = await readAntigravityHistory(path.join(brainRoot, convPriced));
  const bPriced = burnSummary(pricedOnly);
  assert.equal(bPriced.commands, 2);
  assert.equal(bPriced.activeDays, 2);
  assert.equal(bPriced.totalTokens, 21_000 + 24_000 + 1_600);
  assert.equal(bPriced.tokensPerDay, bPriced.totalTokens / 2);
  assert.ok(bPriced.usdPerDay !== null && bPriced.usdPerDay > 0);
  assert.equal(bPriced.usdPartial, false);
  // Lệnh 1: 2 phút (25k token), Lệnh 2: 2 phút (20.5k token) -> 4 phút, 45.5k token -> 11375 token/phút.
  assert.ok(Math.abs(bPriced.activeMinutes - 4) < 1e-6);
  assert.ok(Math.abs(bPriced.tokensPerMin! - 45_500 / 4) < 1e-6);
  assert.equal(bPriced.typical!.n, 1.5);
  assert.equal(bPriced.typical!.delta, 4_000);
  assert.equal(bPriced.unpricedModels.length, 0);

  // Kiểm tra trên riêng hội thoại chưa có giá -> báo rõ chưa có giá, không đoán USD.
  const unpricedOnly = await readAntigravityHistory(path.join(brainRoot, convUnpriced));
  const bUnpriced = burnSummary(unpricedOnly);
  assert.equal(bUnpriced.usdPerDay, null);
  assert.equal(bUnpriced.usdPerCommand, null);
  assert.deepEqual(bUnpriced.unpricedModels, ['gemini-unreleased-mystery']);
  const text = antigravityProjectTable(unpricedOnly);
  assert.match(text, /chưa có giá/i);
  assert.match(text, /Chưa có giá cho: gemini-unreleased-mystery/);
  assert.match(text, /log không có % hạn mức/);
});

test('cli: Antigravity là nguồn mặc định cho du-an, lenh, mo-hinh, quota và không rò nội dung', () => {
  const agOverview = execFileSync(process.execPath, [cli, '--dir', brainRoot], { encoding: 'utf8' });
  assert.match(agOverview, /Nguồn dữ liệu: Antigravity/);
  assert.match(agOverview, /Tốc độ tiêu thụ \(burn rate\):/);
  assert.match(agOverview, /Chưa có giá cho: gemini-unreleased-mystery/);
  assert.ok(!agOverview.includes('NOI-DUNG-BI-MAT-AG'));
  assert.ok(!agOverview.includes('SUY-NGHI-BI-MAT'));

  const agCmd = execFileSync(process.execPath, [cli, 'lenh', '11111111', '--dir', brainRoot], { encoding: 'utf8' });
  assert.match(agCmd, /Tốc độ tiêu thụ \(burn rate\):/);
  assert.ok(!agCmd.includes('NOI-DUNG-BI-MAT-AG'));

  const agModels = execFileSync(process.execPath, [cli, 'mo-hinh', '--dir', brainRoot], { encoding: 'utf8' });
  assert.match(agModels, /gemini-2\.5-flash/);
  assert.match(agModels, /gemini-unreleased-mystery/);

  const emptyStore = path.join(brainRoot, 'kho-rong');
  const agQuota = execFileSync(process.execPath, [cli, 'quota', '--kho', emptyStore], { encoding: 'utf8' });
  assert.match(agQuota, /agy usage --json/);
});

test('cli: --help và lỗi tham số hỗ trợ đúng en (mặc định) và vi (qua cấu hình)', async () => {
  const enStore = await mkdtemp(path.join(tmpdir(), 'tf-cli-lang-en-'));
  const viStore = await mkdtemp(path.join(tmpdir(), 'tf-cli-lang-vi-'));
  try {
    await writeFile(path.join(viStore, 'cau-hinh.json'), JSON.stringify({ ngon_ngu: 'vi' }), 'utf8');

    // 1. --help: mặc định en, đổi cấu hình sang vi thì in HELP_VI.
    const helpEn = execFileSync(process.execPath, [cli, '--help', '--kho', enStore], { encoding: 'utf8' });
    assert.match(helpEn, /^quotacast-antigravity: token usage & quota forecast/);
    assert.match(helpEn, /log-quota\s+record % quota from stdin/);

    const helpVi = execFileSync(process.execPath, [cli, '--help', '--kho', viStore], { encoding: 'utf8' });
    assert.match(helpVi, /^quotacast-antigravity: bảng chi phí token/);
    assert.match(helpVi, /log-quota\s+ghi % hạn mức từ stdin/);

    // 2. Sai cờ / lỗi parseArgs (khối catch ngoài cùng): Error: vs Lỗi:.
    const badFlagEn = spawnSync(process.execPath, [cli, '--kho', enStore, '--unknown-flag'], { encoding: 'utf8' });
    assert.equal(badFlagEn.status, 1);
    assert.match(badFlagEn.stderr, /^Error: /);

    const badFlagVi = spawnSync(process.execPath, [cli, '--kho', viStore, '--unknown-flag'], { encoding: 'utf8' });
    assert.equal(badFlagVi.status, 1);
    assert.match(badFlagVi.stderr, /^Lỗi: /);

    // 3. Lệnh không hợp lệ -> in bảng help đúng ngôn ngữ.
    const badCmdEn = spawnSync(process.execPath, [cli, 'khong-ton-tai', '--kho', enStore], { encoding: 'utf8' });
    assert.equal(badCmdEn.status, 1);
    assert.match(badCmdEn.stderr, /^quotacast-antigravity: token usage & quota forecast/);

    const badCmdVi = spawnSync(process.execPath, [cli, 'khong-ton-tai', '--kho', viStore], { encoding: 'utf8' });
    assert.equal(badCmdVi.status, 1);
    assert.match(badCmdVi.stderr, /^quotacast-antigravity: bảng chi phí token/);
  } finally {
    await rm(enStore, { recursive: true, force: true });
    await rm(viStore, { recursive: true, force: true });
  }
});
