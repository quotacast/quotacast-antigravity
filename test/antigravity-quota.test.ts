import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  agQuotaReport,
  agStoreFile,
  currentAgBucket,
  currentAgGroups,
  parseAgUsage,
  readAgSamples,
  saveAgSample,
} from '../src/antigravity-quota.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const NOW = new Date('2026-12-13T17:10:00Z');
const futureIso = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000).toISOString();

function mockAgyJson(opts: {
  gemini5hRem?: number;
  gemini5hReset?: string;
  geminiWeekRem?: number;
  geminiWeekReset?: string;
  third5hRem?: number;
  third5hReset?: string;
  thirdWeekRem?: number;
  thirdWeekReset?: string;
  status?: string;
} = {}) {
  const {
    gemini5hRem = 0.9338128566741943,
    gemini5hReset = futureIso(3),
    geminiWeekRem = 0.9071133136749268,
    geminiWeekReset = futureIso(160),
    third5hRem = 1,
    third5hReset,
    thirdWeekRem = 1,
    thirdWeekReset,
    status = 'SUCCESS',
  } = opts;
  return JSON.stringify({
    conversation_id: 'SECRET-CONV-ID',
    user_email: 'secret@example.com',
    status,
    response: 'SECRET-RESPONSE-TEXT',
    command: {
      name: 'usage',
      data: {
        description: 'Quota description',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: geminiWeekRem,
                ...(geminiWeekReset !== undefined && { reset_time: geminiWeekReset }),
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: gemini5hRem,
                ...(gemini5hReset !== undefined && { reset_time: gemini5hReset }),
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: thirdWeekRem,
                ...(thirdWeekReset !== undefined && { reset_time: thirdWeekReset }),
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: third5hRem,
                ...(third5hReset !== undefined && { reset_time: third5hReset }),
              },
            ],
          },
        ],
      },
    },
  });
}

async function withStore(run: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tf-ag-quota-'));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('agy quota: đổi remaining_fraction sang % đã dùng giữ số thực, xử lý cả 2 nhóm và thiếu reset_time', () => {
  const sample = parseAgUsage('\uFEFF' + mockAgyJson(), NOW);
  assert.ok(sample);
  assert.equal(sample.provider, 'antigravity');
  assert.equal(sample.time, NOW.toISOString());
  assert.equal(sample.groups.length, 2);

  const gemini = sample.groups[0]!;
  assert.equal(gemini.name, 'Gemini Models');
  assert.ok(Math.abs(gemini.fiveHour!.used - (1 - 0.9338128566741943) * 100) < 1e-12);
  assert.ok(Math.abs(gemini.weekly!.used - (1 - 0.9071133136749268) * 100) < 1e-12);
  assert.equal(gemini.fiveHour!.resetsAt, Math.floor(Date.parse(futureIso(3)) / 1000));
  assert.equal(gemini.weekly!.resetsAt, Math.floor(Date.parse(futureIso(160)) / 1000));

  const third = sample.groups[1]!;
  assert.equal(third.name, 'Claude and GPT models');
  assert.equal(third.fiveHour!.used, 0);
  assert.equal(third.fiveHour!.resetsAt, undefined);
  assert.equal(third.weekly!.used, 0);
  assert.equal(third.weekly!.resetsAt, undefined);

  // Không giữ bất kỳ trường tự do / email / id hội thoại nào.
  const raw = JSON.stringify(sample);
  assert.ok(!raw.includes('SECRET'));
  assert.ok(!raw.includes('example.com'));
});

test('agy quota: JSON hỏng, status lỗi, hoặc thiếu dữ liệu hợp lệ thì trả về null', () => {
  for (const bad of [
    '',
    'không phải json',
    'null',
    '{}',
    '{"status":"SUCCESS","command":{"data":{"groups":[]}}}',
    mockAgyJson({ status: 'ERROR' }),
    JSON.stringify({
      status: 'SUCCESS',
      command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 1.5 }] }] } },
    }),
    JSON.stringify({
      status: 'SUCCESS',
      command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: -0.1 }] }] } },
    }),
    JSON.stringify({
      status: 'SUCCESS',
      command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: '0.5' }] }] } },
    }),
  ]) {
    assert.equal(parseAgUsage(bad, NOW), null, bad);
  }
});

test('agy quota: lưu tách biệt han-muc-antigravity.jsonl, khử trùng lặp, giữ tăng nhỏ dạng số thực và bỏ cửa sổ hết hạn', () => withStore(async (dir) => {
  // Tạo sẵn file hạn mức khác trong cùng kho để đảm bảo tuyệt đối không bị sửa hay trộn lẫn.
  const otherFile = path.join(dir, 'other-quota.jsonl');
  const otherLine = '{"time":"2026-12-13T10:00:00.000Z","fiveHour":{"used":42,"resetsAt":1800000000}}\n';
  writeFileSync(otherFile, otherLine, 'utf8');

  const s1 = parseAgUsage(mockAgyJson({ gemini5hRem: 0.9338, gemini5hReset: futureIso(2) }), NOW)!;
  assert.equal(await saveAgSample(dir, s1), true);
  // Gửi lại y hệt -> không ghi trùng.
  assert.equal(await saveAgSample(dir, s1), false);
  // Số cũ hơn (remaining lớn hơn -> used nhỏ hơn) không ghi đè.
  const stale = parseAgUsage(mockAgyJson({ gemini5hRem: 0.95, gemini5hReset: futureIso(2) }), NOW)!;
  assert.equal(await saveAgSample(dir, stale), false);
  // Tăng nhỏ theo số thực (0.9338 -> 0.9312) -> ghi mới!
  const s2 = parseAgUsage(mockAgyJson({ gemini5hRem: 0.9312, gemini5hReset: futureIso(2) }), new Date(NOW.getTime() + 60_000))!;
  assert.equal(await saveAgSample(dir, s2), true);
  // Nhóm thứ 2 kích hoạt đồng hồ reset (trước đó không có reset_time) -> ghi mới!
  const s3 = parseAgUsage(mockAgyJson({ gemini5hRem: 0.9312, gemini5hReset: futureIso(2), third5hRem: 0.98, third5hReset: futureIso(5) }), new Date(NOW.getTime() + 120_000))!;
  assert.equal(await saveAgSample(dir, s3), true);

  const saved = await readAgSamples(dir);
  assert.equal(saved.length, 3);
  assert.ok(Math.abs(currentAgBucket(saved, 'Gemini Models', 'fiveHour', NOW)!.used - (1 - 0.9312) * 100) < 1e-9);
  assert.ok(Math.abs(currentAgBucket(saved, 'Claude and GPT models', 'fiveHour', NOW)!.used - 2) < 1e-9);

  // Sau khi cửa sổ 5h của Gemini (2h) hết hạn -> trả về undefined, trong khi cửa sổ 5h của nhóm 3p (5h) vẫn còn.
  const later = new Date(NOW.getTime() + 3 * 3_600_000);
  assert.equal(currentAgBucket(saved, 'Gemini Models', 'fiveHour', later), undefined);
  assert.ok(currentAgBucket(saved, 'Claude and GPT models', 'fiveHour', later));

  // File khác trong kho không bị chạm tới.
  assert.equal(readFileSync(otherFile, 'utf8'), otherLine);
}));

test('agy quota: bỏ qua dòng ghi dở trong han-muc-antigravity.jsonl', () => withStore(async (dir) => {
  const valid = parseAgUsage(mockAgyJson(), NOW)!;
  writeFileSync(agStoreFile(dir), `${JSON.stringify(valid)}\n{"provider":"antigravity","time":\n`, 'utf8');
  const samples = await readAgSamples(dir);
  assert.equal(samples.length, 1);
  assert.equal(currentAgGroups(samples, NOW).length, 2);
}));

test('cli: pipe agy usage --json vào log-quota rồi xem bằng quota', () => withStore((dir) => {
  const emptyBrain = path.join(dir, 'brain-rong');
  const run = (args: string[], stdin?: string) =>
    execFileSync(process.execPath, [cli, ...args, '--kho', dir, '--dir', emptyBrain], {
      ...(stdin !== undefined && { input: stdin }),
      encoding: 'utf8',
    });

  // Chưa có mốc nào -> hướng dẫn pipe lệnh agy usage --json (mặc định tiếng Anh).
  const emptyOut = run(['quota']);
  assert.match(emptyOut, /No Antigravity quota numbers recorded yet/);
  assert.match(emptyOut, /agy usage --json \| node src\/cli\.ts log-quota/);

  // Pipe JSON giả lập có hạn mức thật (reset ở tương lai so với Date.now()).
  const fut5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const futWk = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
  const payload = mockAgyJson({
    gemini5hRem: 0.9338128566741943,
    gemini5hReset: fut5h,
    geminiWeekRem: 0.9071133136749268,
    geminiWeekReset: futWk,
    third5hRem: 1,
    thirdWeekRem: 1,
  });

  const logLine = run(['log-quota'], payload).trim();
  assert.equal(logLine.split('\n').length, 1);
  assert.match(logLine, /^Gemini: 5h 6\.6% \(resets \d\d:\d\d\) · week 9\.3% · \(need more % samples to forecast next task\)$/);
  assert.ok(!logLine.includes('Claude'), 'nhóm 0% được tự động ẩn');
  assert.ok(existsSync(agStoreFile(dir)));

  // File lưu trên đĩa không chứa thông tin nhạy cảm.
  const storedText = readFileSync(agStoreFile(dir), 'utf8');
  assert.ok(!storedText.includes('SECRET'));
  assert.ok(!storedText.includes('example.com'));

  // Lệnh quota hiển thị đủ 2 nhóm, % 5 giờ, % tuần và giờ reset.
  const report = run(['quota']);
  assert.match(report, /Gemini Models:/);
  assert.match(report, /5-hour limit: 6\.6% used, 93\.4% left, resets \d{4}-\d{2}-\d{2} \d\d:\d\d/);
  assert.match(report, /Weekly limit: 9\.3% used, 90\.7% left, resets \d{4}-\d{2}-\d{2} \d\d:\d\d/);
  assert.match(report, /Claude and GPT models:/);
  assert.match(report, /0% used, 100% left \(reset timer not started\)/);

  // Pipe rác vào log-quota vẫn thoát bình thường và hiện lại số gần nhất đã lưu.
  const badLine = run(['log-quota'], '{hong-json').trim();
  assert.match(badLine, /Gemini: 5h 6\.6%/);

  // Kiểm tra cả ngôn ngữ tiếng Việt và tiếng Anh qua hàm report.
  const sample = parseAgUsage(payload, new Date())!;
  assert.match(agQuotaReport([sample], new Date(), 'en'), /Antigravity quota \(by model group\):/);
  assert.match(agQuotaReport([sample], new Date(), 'vi'), /Hạn mức Antigravity \(theo nhóm mô hình\):/);
  assert.match(agQuotaReport([sample], new Date(), 'vi'), /Hạn mức 5 giờ: đã dùng 6,6%, còn 93,4%/);
}));

test('cli log-quota biên: stdin rỗng/lỗi, --kho lồng cấp mới, chống lặp, đổi cửa sổ 5h (40% -> 3%) và thiếu bucket', () => withStore((root) => {
  const emptyBrain = path.join(root, 'no-brain');
  const nestedStore = path.join(root, 'new-dir', 'nested-kho');
  const runLog = (store: string, stdin: string) =>
    spawnSync(process.execPath, [cli, 'log-quota', '--kho', store, '--dir', emptyBrain], {
      input: stdin,
      encoding: 'utf8',
    });

  // 1. Stdin rỗng, JSON sai cú pháp, thiếu groups trên kho mới chưa tồn tại -> thoát 0, không tạo file rác.
  for (const bad of ['', '{broken-json', '{"status":"SUCCESS","command":{"data":{}}}']) {
    const r = runLog(nestedStore, bad);
    assert.equal(r.status, 0, `phải thoát 0 với input: ${bad}`);
    assert.match(r.stdout.trim(), /^Antigravity: no quota data yet \(pipe:/);
    assert.equal(existsSync(agStoreFile(nestedStore)), false, 'không được tạo file rác khi input không hợp lệ');
  }

  // 2. Pipe hợp lệ (chỉ có 1 nhóm, thiếu bucket weekly và thiếu reset_time) -> tự tạo thư mục --kho lồng cấp và ghi đúng 1 dòng.
  const fut5hWin1 = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const oneGroupNoWeekly = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.6 }] }],
      },
    },
  });
  const rFirst = runLog(nestedStore, oneGroupNoWeekly);
  assert.equal(rFirst.status, 0);
  assert.match(rFirst.stdout.trim(), /^Gemini: 5h 40% · \(need more % samples to forecast next task\)$/);
  assert.equal(existsSync(agStoreFile(nestedStore)), true);
  assert.equal(readFileSync(agStoreFile(nestedStore), 'utf8').trim().split('\n').length, 1);

  // 3. Ghi mẫu có reset_time ở cửa sổ 1 (40%), rồi lặp lại y hệt -> không ghi trùng.
  const win1Payload = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.6, reset_time: fut5hWin1 }] }],
      },
    },
  });
  assert.equal(runLog(nestedStore, win1Payload).status, 0);
  assert.equal(readFileSync(agStoreFile(nestedStore), 'utf8').trim().split('\n').length, 2);
  assert.equal(runLog(nestedStore, win1Payload).status, 0);
  assert.equal(readFileSync(agStoreFile(nestedStore), 'utf8').trim().split('\n').length, 2, 'lặp cùng payload không được ghi trùng');

  // 4. Đổi sang cửa sổ 5h mới (resetsAt lớn hơn, % tụt từ 40% xuống 3%) -> phải ghi nhận dòng mới và hiện 3%.
  const fut5hWin2 = new Date(Date.now() + 7 * 3_600_000).toISOString();
  const win2Payload = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.97, reset_time: fut5hWin2 }] }],
      },
    },
  });
  const rRollover = runLog(nestedStore, win2Payload);
  assert.equal(rRollover.status, 0);
  assert.match(rRollover.stdout.trim(), /^Gemini: 5h 3% \(resets \d\d:\d\d\) · \(need more % samples to forecast next task\)$/);
  assert.equal(readFileSync(agStoreFile(nestedStore), 'utf8').trim().split('\n').length, 3);
}));

test('cli quota biên: kho rỗng, 1 nhóm thiếu weekly vs 2 nhóm đầy đủ ở cả en và vi', () => withStore((root) => {
  const enStore = path.join(root, 'en-store');
  const viStore = path.join(root, 'vi-store');
  mkdirSync(viStore, { recursive: true });
  writeFileSync(path.join(viStore, 'cau-hinh.json'), JSON.stringify({ ngon_ngu: 'vi' }), 'utf8');

  const runQuota = (store: string) =>
    execFileSync(process.execPath, [cli, 'quota', '--kho', store], { encoding: 'utf8' });

  // 1. Kho rỗng: en (mặc định) và vi (qua cau-hinh.json).
  assert.match(runQuota(enStore), /No Antigravity quota numbers recorded yet/);
  assert.match(runQuota(viStore), /Chưa ghi được số hạn mức Antigravity nào/);

  // 2. Chỉ 1 nhóm và thiếu bucket weekly -> hiện đúng thông báo thiếu cửa sổ tuần, không crash.
  const fut5h = new Date(Date.now() + 3 * 3_600_000).toISOString();
  const oneGroup = parseAgUsage(JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: fut5h }] }],
      },
    },
  }), new Date())!;
  mkdirSync(enStore, { recursive: true });
  writeFileSync(agStoreFile(enStore), `${JSON.stringify(oneGroup)}\n`, 'utf8');
  writeFileSync(agStoreFile(viStore), `${JSON.stringify(oneGroup)}\n`, 'utf8');

  const oneEn = runQuota(enStore);
  assert.match(oneEn, /Gemini Models:/);
  assert.match(oneEn, /5-hour limit: 12% used, 88% left/);
  assert.match(oneEn, /Weekly limit: no number for the current window/);
  assert.ok(!oneEn.includes('Claude and GPT models'));

  const oneVi = runQuota(viStore);
  assert.match(oneVi, /Hạn mức Antigravity \(theo nhóm mô hình\):/);
  assert.match(oneVi, /Hạn mức 5 giờ: đã dùng 12%, còn 88%/);
  assert.match(oneVi, /Hạn mức tuần : chưa có số cho cửa sổ hiện tại/);
  assert.ok(!oneVi.includes('Claude and GPT models'));

  // 3. Đủ 2 nhóm (Gemini Models + Claude and GPT models) ở cả en và vi.
  const futWk = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
  const twoGroups = parseAgUsage(mockAgyJson({
    gemini5hRem: 0.85,
    gemini5hReset: fut5h,
    geminiWeekRem: 0.75,
    geminiWeekReset: futWk,
    third5hRem: 0.92,
    third5hReset: fut5h,
    thirdWeekRem: 0.9,
    thirdWeekReset: futWk,
  }), new Date())!;
  writeFileSync(agStoreFile(enStore), `${JSON.stringify(twoGroups)}\n`, 'utf8');
  writeFileSync(agStoreFile(viStore), `${JSON.stringify(twoGroups)}\n`, 'utf8');

  const twoEn = runQuota(enStore);
  assert.match(twoEn, /Gemini Models:[\s\S]*5-hour limit: 15% used, 85% left/);
  assert.match(twoEn, /Claude and GPT models:[\s\S]*5-hour limit: 8% used, 92% left/);

  const twoVi = runQuota(viStore);
  assert.match(twoVi, /Gemini Models:[\s\S]*Hạn mức 5 giờ: đã dùng 15%, còn 85%/);
  assert.match(twoVi, /Claude and GPT models:[\s\S]*Hạn mức 5 giờ: đã dùng 8%, còn 92%/);
}));
