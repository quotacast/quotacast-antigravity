import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readAntigravityHistory } from '../src/antigravity.ts';
import { agStoreFile, type AgQuotaSample } from '../src/antigravity-quota.ts';
import { BENCH_MARKER_FILE } from '../src/bench.ts';
import { DEFAULTS } from '../src/config.ts';
import {
  diagnoseHistory,
  formatDiagnosis,
  formatReviewLine,
  reviewLastCommand,
} from '../src/diagnose.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

interface StepSpec {
  inTok: number;
  readTok: number;
  outTok: number;
  toolNames?: string[];
  status?: string;
}

interface CmdSpec {
  offsetMin: number;
  model?: string;
  steps: StepSpec[];
  systemErrors?: number;
}

async function writeConv(
  root: string,
  baseMs: number,
  convId: string,
  cmds: CmdSpec[],
  marker = false,
) {
  const convDir = path.join(root, convId);
  const logsDir = path.join(convDir, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  if (marker) await writeFile(path.join(convDir, BENCH_MARKER_FILE), 'bench\n', 'utf8');
  const rows: string[] = [];
  let idx = 0;
  for (const c of cmds) {
    const startMs = baseMs + c.offsetMin * 60_000;
    rows.push(JSON.stringify({
      step_index: idx++,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(startMs).toISOString(),
      content: 'SECRET-PROMPT-SHOULD-NEVER-APPEAR',
    }));
    c.steps.forEach((s, k) => {
      rows.push(JSON.stringify({
        step_index: idx++,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: s.status ?? 'DONE',
        created_at: new Date(startMs + (k + 1) * 10_000).toISOString(),
        model: c.model ?? 'gemini-4-neon-high',
        input_tokens: s.inTok,
        cache_read_tokens: s.readTok,
        output_tokens: s.outTok,
        ...(s.toolNames?.length
          ? { tool_calls: s.toolNames.map((name) => ({ name, args: { secret: 'SECRET-ARG-TOKEN' } })) }
          : {}),
      }));
    });
    for (let e = 0; e < (c.systemErrors ?? 0); e++) {
      rows.push(JSON.stringify({
        step_index: idx++,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        status: 'ERROR',
        created_at: new Date(startMs + (c.steps.length + e + 1) * 10_000).toISOString(),
        content: 'SECRET-ERROR-DETAILS',
      }));
    }
  }
  await writeFile(path.join(logsDir, 'transcript.jsonl'), rows.join('\n') + '\n', 'utf8');
}

function makeSample(timeMs: number, used5h: number, reset5hSec: number): AgQuotaSample {
  return {
    provider: 'antigravity',
    time: new Date(timeMs).toISOString(),
    groups: [
      {
        name: 'Gemini Models',
        fiveHour: { id: 'gemini-5h', window: '5h', used: used5h, resetsAt: reset5hSec },
        weekly: { id: 'gemini-weekly', window: 'weekly', used: used5h * 0.5, resetsAt: reset5hSec + 86_400 },
      },
    ],
  };
}

test('diagnose: phát hiện nhiều phiên song song, xếp hạng thủ phạm, tự lùi 5h -> 7d và hoạt động ngay khi chưa có mốc agy', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-diag-parallel-'));
  try {
    // Mốc now = hiện tại, mọi lệnh nằm cách đây 10 giờ (ngoài cửa sổ 5h, trong cửa sổ 7d).
    const now = new Date('2026-12-15T18:00:00Z');
    const baseMs = now.getTime() - 10 * 3_600_000;

    // Phiên 1 (nặng nhất, đang active, phình C0 = 300k, chạy chồng lấn thời gian với phiên 2).
    await writeConv(root, baseMs, '11111111-heavy-conv', [
      {
        offsetMin: 0,
        steps: Array.from({ length: 16 }, (_, k) => ({
          inTok: k === 0 ? 300_000 : 2_000,
          readTok: k === 0 ? 0 : 300_000 + k * 2_000,
          outTok: 500,
        })),
      },
      {
        offsetMin: 20,
        steps: [
          { inTok: 320_000, readTok: 0, outTok: 400, toolNames: ['read_file'], status: 'RUNNING' },
        ],
      },
    ]);

    // Phiên 2 (nhẹ, chạy xen kẽ giữa phút 5..15 -> chồng lấn phiên 1).
    await writeConv(root, baseMs, '22222222-light-conv', [
      { offsetMin: 5, steps: [{ inTok: 15_000, readTok: 0, outTok: 300 }] },
      { offsetMin: 15, steps: [{ inTok: 2_000, readTok: 15_000, outTok: 300 }] },
    ]);

    // Phiên 3 (nhỏ, chạy ở phút 60, không chồng lấn).
    await writeConv(root, baseMs, '33333333-fresh-conv', [
      { offsetMin: 60, steps: [{ inTok: 16_000, readTok: 0, outTok: 200 }] },
    ]);

    const report = await readAntigravityHistory(root);

    // 1. Chưa có mốc agy nào (ngày đầu cài): tự lùi 5h -> 7d, vẫn xếp hạng & ước tính token tiết kiệm theo capC0 >= 50k.
    const day1 = diagnoseHistory(report, [], DEFAULTS, now);
    assert.equal(day1.windowKind, '7d');
    assert.equal(day1.fellBackFrom5h, true);
    assert.equal(day1.conversionMethod, 'none');
    assert.equal(day1.totalPct, null);
    assert.equal(day1.capC0, 50_000);
    assert.equal(day1.conversations.length, 3);
    assert.equal(day1.overlappingPairs, 1);
    assert.equal(day1.activeCount, 1);
    assert.equal(day1.conversations[0]!.shortId, '11111111');
    assert.equal(day1.conversations[0]!.state, 'active');
    assert.ok(day1.conversations[0]!.causes.includes('bloated_c0'));
    assert.ok(day1.conversations[0]!.savedTokens > 3_000_000);

    const outEn = formatDiagnosis(day1, 'en');
    assert.match(outEn, /last 7d \(no commands in 5h window\)/);
    assert.match(outEn, /1 overlapping pair, 1 active/);
    assert.match(outEn, /if kept ≤ 50k/);
    assert.ok(!outEn.includes('SECRET'));

    const outVi = formatDiagnosis(day1, 'vi');
    assert.match(outVi, /7 ngày gần nhất \(cửa sổ 5h chưa có lệnh\)/);
    assert.match(outVi, /nếu giữ C₀ ≤ 50k/);

    // 2. Khi có 2 mốc agy (rough) phủ lên phiên nặng -> tự nâng cấp sang đơn vị % hạn mức 5h.
    const reset5h = Math.floor((baseMs + 4 * 3_600_000) / 1000);
    const samples = [
      makeSample(baseMs - 60_000, 10.0, reset5h),
      makeSample(baseMs + 30 * 60_000, 22.0, reset5h),
    ];
    const calibrated = diagnoseHistory(report, samples, DEFAULTS, now);
    assert.equal(calibrated.conversionMethod, 'rough');
    assert.ok(calibrated.totalPct !== null && calibrated.totalPct > 0);
    assert.ok(calibrated.conversations[0]!.savedPct !== null && calibrated.conversations[0]!.savedPct > 0);

    const calEn = formatDiagnosis(calibrated, 'en');
    assert.match(calEn, /of 5h quota, rough/);
    assert.match(calEn, /Est\. 5h/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('diagnose: nhận diện đủ 4 nguyên nhân (bloated C₀, cache miss, long run, tool loop) và lọc sạch bench', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-diag-causes-'));
  try {
    const now = new Date('2026-12-15T18:00:00Z');
    const baseMs = now.getTime() - 2 * 3_600_000; // nằm gọn trong cửa sổ 5h

    // Phiên A: bình thường (làm nền C0 ~ 15k).
    await writeConv(root, baseMs, 'aaaa1111-normal', [
      { offsetMin: 0, steps: [{ inTok: 15_000, readTok: 0, outTok: 200 }, { inTok: 1_000, readTok: 15_000, outTok: 200 }] },
      { offsetMin: 5, steps: [{ inTok: 1_000, readTok: 16_000, outTok: 200 }] },
      { offsetMin: 10, steps: [{ inTok: 1_000, readTok: 17_000, outTok: 200 }] },
    ]);

    // Phiên B: tool_loop (5 bước liên tiếp gọi cùng tên tool + 2 systemErrors).
    await writeConv(root, baseMs, 'bbbb2222-loop', [
      {
        offsetMin: 15,
        steps: Array.from({ length: 5 }, (_, k) => ({
          inTok: k === 0 ? 18_000 : 1_500,
          readTok: k === 0 ? 0 : 18_000 + k * 1_500,
          outTok: 300,
          toolNames: ['run_command'],
        })),
        systemErrors: 2,
      },
    ]);

    // Phiên C: cache_miss (bước 1 ngữ cảnh 120k, bước 2 bị mất cache phải gửi lại 120k input) + long_run (18 bước).
    await writeConv(root, baseMs, 'cccc3333-miss-long', [
      {
        offsetMin: 25,
        steps: Array.from({ length: 18 }, (_, k) => ({
          inTok: k === 0 || k === 5 ? 120_000 : 2_000,
          readTok: k === 0 || k === 5 ? 0 : 120_000 + k * 1_000,
          outTok: 400,
        })),
      },
    ]);

    // Phiên D & E: bench (1 theo tên bench-1A, 1 theo file .quotacast-bench) -> phải bị loại mặc định!
    await writeConv(root, baseMs, 'bench-1A', [
      { offsetMin: 40, steps: [{ inTok: 500_000, readTok: 0, outTok: 5_000 }] },
    ]);
    await writeConv(root, baseMs, 'dddd4444-marked', [
      { offsetMin: 45, steps: [{ inTok: 450_000, readTok: 0, outTok: 5_000 }] },
    ], true);

    const report = await readAntigravityHistory(root);
    const res = diagnoseHistory(report, [], DEFAULTS, now);
    assert.equal(res.windowKind, '5h');
    assert.equal(res.conversations.length, 3, 'phải loại cả 2 hội thoại bench mặc định');

    const convB = res.conversations.find((c) => c.shortId === 'bbbb2222')!;
    assert.equal(convB.maxToolStreak, 5);
    assert.equal(convB.systemErrors, 2);
    assert.ok(convB.causes.includes('tool_loop'));

    const convC = res.conversations.find((c) => c.shortId === 'cccc3333')!;
    assert.ok(convC.cacheMisses >= 1);
    assert.ok(convC.causes.includes('bloated_c0') || convC.causes.includes('cache_miss') || convC.causes.includes('long_run'));
    assert.ok(convC.maxN === 18);

    const withBench = diagnoseHistory(report, [], DEFAULTS, now, { includeBench: true });
    assert.equal(withBench.conversations.length, 5, 'includeBench=true phải tính gộp cả 2 phiên bench');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('review & statusline/log-quota --tip: im lặng khi lệnh bình thường, báo đúng 1 dòng khi bất thường (en & vi) và giữ sàn chống phiền', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-review-root-'));
  const enStore = await mkdtemp(path.join(tmpdir(), 'tf-review-en-'));
  const viStore = await mkdtemp(path.join(tmpdir(), 'tf-review-vi-'));
  try {
    await writeFile(path.join(viStore, 'cau-hinh.json'), JSON.stringify({ ngon_ngu: 'vi' }), 'utf8');
    const nowMs = Date.now();
    const baseMs = nowMs - 90 * 60_000;
    const reset5h = Math.floor((nowMs + 3 * 3_600_000) / 1000);

    // 7 lệnh lịch sử nhẹ (~100k token mỗi lệnh -> ~1% mỗi lệnh khi rough = 10% / 1M tok).
    const normalCmds: CmdSpec[] = Array.from({ length: 7 }, (_, i) => ({
      offsetMin: i * 5,
      steps: [
        { inTok: 15_000, readTok: 0, outTok: 300 },
        { inTok: 2_000, readTok: 80_000, outTok: 300 },
      ],
    }));

    // Hội thoại 1: lệnh cuối cùng vẫn bình thường (~100k token ~ 1.0%).
    await writeConv(root, baseMs, '1111aaaa-normal', normalCmds);
    const s1 = makeSample(baseMs - 60_000, 10.0, reset5h);
    const s2 = makeSample(baseMs + 40 * 60_000, 17.0, reset5h); // ~700k tok -> 7% (~10% / 1M tok)
    const sampleText = `${JSON.stringify(s1)}\n${JSON.stringify(s2)}\n`;
    await writeFile(agStoreFile(enStore), sampleText, 'utf8');
    await writeFile(agStoreFile(viStore), sampleText, 'utf8');

    // 1. Lệnh bình thường: statusline --tip giữ ĐÚNG 1 dòng; review báo normal/bình thường.
    const slNormalTip = execFileSync(process.execPath, [cli, 'statusline', '--tip', '--kho', enStore, '--dir', root], { encoding: 'utf8' }).trim();
    assert.equal(slNormalTip.split('\n').length, 1, 'lệnh bình thường thì --tip phải im lặng (đúng 1 dòng)');

    const revNormalEn = execFileSync(process.execPath, [cli, 'review', '--kho', enStore, '--dir', root], { encoding: 'utf8' }).trim();
    assert.match(revNormalEn, /^\[quotacast\] Last task \(1111aaaa\): .+ \(normal · /);

    const revNormalVi = execFileSync(process.execPath, [cli, 'sau-lenh', '--kho', viStore, '--dir', root], { encoding: 'utf8' }).trim();
    assert.match(revNormalVi, /^\[quotacast\] Lệnh vừa xong \(1111aaaa\): .+ \(bình thường · /);

    // 2. Thêm hội thoại phình từ nền 15k lên 260k (cache ấm) ở lệnh cuối (16 bước -> đốt > 4M token >> sàn 3% và >> 2.5x p50).
    await writeConv(root, baseMs, '2222bbbb-spike', [
      { offsetMin: 42, steps: [{ inTok: 15_000, readTok: 0, outTok: 300 }] },
      {
        offsetMin: 50,
        steps: Array.from({ length: 16 }, (_, k) => ({
          inTok: 2_000,
          readTok: 258_000 + k * 2_000,
          outTok: 500,
        })),
      },
    ]);

    // Không bật --tip -> VẪN ĐÚNG 1 dòng (tương thích ngược tuyệt đối!).
    const slNoTip = execFileSync(process.execPath, [cli, 'statusline', '--kho', enStore, '--dir', root], { encoding: 'utf8' }).trim();
    assert.equal(slNoTip.split('\n').length, 1);

    // Bật --tip -> 2 dòng (dòng 2 là cảnh báo + gợi ý giữ C0 <= 50k).
    const slTipEn = execFileSync(process.execPath, [cli, 'statusline', '--tip', '--kho', enStore, '--dir', root], { encoding: 'utf8' }).trim();
    const linesEn = slTipEn.split('\n');
    assert.equal(linesEn.length, 2);
    assert.match(linesEn[1]!, /^\[quotacast\] ⚠ Last task \(2222bbbb\) burned ~.+% \(.+× median\) — bloated C₀ \(260k\) \+ long run \(16 steps\)\. Tip: start a new conversation \(~.+% saved if kept ≤ 50k\)\.$/);

    const slTipVi = execFileSync(process.execPath, [cli, 'statusline', '--tip', '--kho', viStore, '--dir', root], { encoding: 'utf8' }).trim();
    const linesVi = slTipVi.split('\n');
    assert.equal(linesVi.length, 2);
    assert.match(linesVi[1]!, /^\[quotacast\] ⚠ Lệnh vừa xong \(2222bbbb\) tiêu ~.+% \(gấp .+× mức giữa\) — C₀ phình \(260k\) \+ nhiều bước \(16 bước\)\. Gợi ý: mở hội thoại mới \(tiết kiệm ~.+% nếu giữ C₀ ≤ 50k\)\.$/);

    // Kiểm tra log-quota --tip qua stdin cũng thêm đúng dòng cảnh báo thứ 2.
    const pipePayload = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [{
            name: 'Gemini Models',
            buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.72, reset_time: new Date(reset5h * 1000).toISOString() }],
          }],
        },
      },
    });
    const logTipOut = execFileSync(process.execPath, [cli, 'log-quota', '--tip', '--kho', enStore, '--dir', root], {
      input: pipePayload,
      encoding: 'utf8',
    }).trim();
    assert.equal(logTipOut.split('\n').length, 2);
    assert.match(logTipOut.split('\n')[1]!, /^\[quotacast\] ⚠ Last task \(2222bbbb\)/);

    // Kiểm tra lệnh diagnose (và alias benh) + lỗi --window không hợp lệ ở cả en và vi.
    const diagEn = execFileSync(process.execPath, [cli, 'diagnose', '--window', '7d', '--kho', enStore, '--dir', root], { encoding: 'utf8' });
    assert.match(diagEn, /\[quotacast\] Diagnostics · last 7d/);
    const diagVi = execFileSync(process.execPath, [cli, 'benh', '--window', '7d', '--kho', viStore, '--dir', root], { encoding: 'utf8' });
    assert.match(diagVi, /\[quotacast\] Chẩn đoán · 7 ngày gần nhất/);

    const badWinEn = spawnSync(process.execPath, [cli, 'diagnose', '--window', '99d', '--kho', enStore, '--dir', root], { encoding: 'utf8' });
    assert.equal(badWinEn.status, 1);
    assert.match(badWinEn.stderr, /Invalid window: 99d/);
    const badWinVi = spawnSync(process.execPath, [cli, 'diagnose', '--window', '99d', '--kho', viStore, '--dir', root], { encoding: 'utf8' });
    assert.equal(badWinVi.status, 1);
    assert.match(badWinVi.stderr, /Cửa sổ không hợp lệ: 99d/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(enStore, { recursive: true, force: true });
    await rm(viStore, { recursive: true, force: true });
  }
});

test('review: sàn chống phiền (< 3% không báo dù gấp > 2.5x p50) và fallback < 5 lệnh (C₀ >= 200k hoặc N >= 20)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-review-floor-'));
  try {
    const now = new Date('2026-12-15T18:00:00Z');
    const baseMs = now.getTime() - 60 * 60_000;
    const reset5h = Math.floor((now.getTime() + 3 * 3_600_000) / 1000);

    // 6 lệnh siêu nhỏ (~20k token -> ~0.1%) + 1 lệnh cuối ~100k token (~0.5% = 5x median nhưng < sàn 3.0%).
    const cmds: CmdSpec[] = [
      ...Array.from({ length: 6 }, (_, i) => ({ offsetMin: i * 3, steps: [{ inTok: 20_000, readTok: 0, outTok: 200 }] })),
      { offsetMin: 25, steps: [{ inTok: 20_000, readTok: 80_000, outTok: 500 }] },
    ];
    await writeConv(root, baseMs, 'tiny1111', cmds);
    const report = await readAntigravityHistory(root);
    // ~220k tok -> 1.1% (rough = 5% / 1M tok -> lệnh cuối ~0.5% < 3.0%).
    const samples = [makeSample(baseMs - 60_000, 10.0, reset5h), makeSample(baseMs + 30 * 60_000, 11.1, reset5h)];
    const revTiny = reviewLastCommand(report, samples, DEFAULTS, now)!;
    assert.equal(revTiny.abnormal, false, 'dưới sàn 3.0% tuyệt đối không báo động gây phiền');
    assert.equal(formatReviewLine(revTiny, 'en', { onlyIfAbnormal: true }), null);

    // Fallback khi < 5 lệnh lịch sử và chưa có mốc agy: lệnh C0 = 220k phải bật abnormal!
    const rootSmall = await mkdtemp(path.join(tmpdir(), 'tf-review-small-'));
    try {
      await writeConv(rootSmall, baseMs, 'cold9999', [
        { offsetMin: 0, steps: [{ inTok: 220_000, readTok: 0, outTok: 500 }] },
      ]);
      const smallReport = await readAntigravityHistory(rootSmall);
      const revSmall = reviewLastCommand(smallReport, [], DEFAULTS, now)!;
      assert.equal(revSmall.abnormal, true, '< 5 lệnh với C₀ >= 200k phải bật cảnh báo fallback');
      const line = formatReviewLine(revSmall, 'en', { onlyIfAbnormal: true })!;
      assert.match(line, /^\[quotacast\] ⚠ Last task \(cold9999\)/);
    } finally {
      await rm(rootSmall, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
