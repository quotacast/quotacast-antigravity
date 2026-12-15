import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readAntigravityHistory } from '../src/antigravity.ts';
import { agStoreFile, parseAgUsage, readAgSamples, saveAgSample } from '../src/antigravity-quota.ts';
import { agIntervals, forecastAgNext, learnAgConversion } from '../src/antigravity-status.ts';
import { BENCH_MARKER_FILE, isBenchEnv, isBenchName, isBenchRecord } from '../src/bench.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BASE = Date.parse('2026-12-04T08:00:00Z');
const atMin = (m: number) => new Date(BASE + m * 60_000).toISOString();

test('bench: nhận diện đúng tên hội thoại/phiên bench và biến môi trường, không bắt nhầm dự án thật', () => {
  for (const name of ['tf-bench', 'bench', 'bench-1A', 'bench-2A', 'bench-1T', 'bench-2T', 'plugin-test', 'C--Users-x-bench-1A', 'C--work-tf-bench']) {
    assert.equal(isBenchName(name), true, `phải nhận diện bench: ${name}`);
  }
  for (const real of ['quotacast-antigravity', 'token-forecast', 'du-an-mau', 'v119-work', 'conv-mock-001', 'benchmark-app']) {
    assert.equal(isBenchName(real), false, `không được bắt nhầm dự án thật: ${real}`);
  }
  assert.equal(isBenchEnv({ QUOTACAST_BENCH: '1' }), true);
  assert.equal(isBenchEnv({ QUOTACAST_BENCH: 'true' }), true);
  assert.equal(isBenchEnv({ QUOTACAST_BENCH: '0' }), false);
  assert.equal(isBenchEnv({}), false);
  assert.equal(isBenchRecord({ project: 'quotacast-antigravity', session: 's1' }), false);
  assert.equal(isBenchRecord({ project: 'quotacast-antigravity', session: 's1', bench: true }), true);
});

test('bench (Antigravity): hội thoại gắn .quotacast-bench hoặc tên bench-* không làm lệch forecastAgNext', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-bench-ag-'));
  try {
    const writeConv = async (convId: string, startMin: number, count: number, stepsPerCmd: number, c0: number, marker = false) => {
      const convDir = path.join(root, convId);
      const logsDir = path.join(convDir, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      if (marker) await writeFile(path.join(convDir, BENCH_MARKER_FILE), 'bench\n', 'utf8');
      const rows: string[] = [];
      let idx = 0;
      for (let i = 0; i < count; i++) {
        const m = startMin + i * 5;
        rows.push(JSON.stringify({ step_index: idx++, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: atMin(m), content: 'kiểm tra giúp tôi' }));
        for (let k = 0; k < stepsPerCmd; k++) {
          rows.push(JSON.stringify({
            step_index: idx++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
            created_at: atMin(m + k * 0.1 + 0.05), model: 'gemini-4-neon-high',
            input_tokens: k === 0 ? c0 : 2000,
            cache_read_tokens: k === 0 ? 0 : c0 + (k - 1) * 2000,
            output_tokens: 400,
          }));
        }
      }
      await writeFile(path.join(logsDir, 'transcript.jsonl'), rows.join('\n') + '\n', 'utf8');
    };

    // Lịch sử thật: 10 lệnh nhẹ (C₀ = 15k, N = 2).
    await writeConv('11111111-real-0001', 0, 10, 2, 15_000, false);
    const conv = { method: 'rough' as const, points: 3, perMillionTokens: 1.0 };
    const cleanReport = await readAntigravityHistory(root);
    const fcClean = forecastAgNext(cleanReport, 'Gemini Models', conv, new Date(atMin(100)), 20, { conversationId: 'conv-new' })!;

    // Thêm 2 hội thoại bench cực nặng (1 bằng tên bench-1A, 1 bằng file .quotacast-bench).
    await writeConv('bench-1A', 1, 15, 30, 500_000, false);
    await writeConv('22222222-marked-bench', 2, 15, 25, 450_000, true);

    const mixedReport = await readAntigravityHistory(root);
    const fcMixed = forecastAgNext(mixedReport, 'Gemini Models', conv, new Date(atMin(100)), 20, { conversationId: 'conv-new' })!;

    assert.equal(fcMixed.c0, fcClean.c0);
    assert.equal(fcMixed.commands, fcClean.commands);
    assert.equal(fcMixed.lo, fcClean.lo);
    assert.equal(fcMixed.hi, fcClean.hi);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bench (hạn mức): mốc hạn mức gắn bench:true bị loại khỏi lịch sử thật Antigravity', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'tf-bench-quota-'));
  try {
    const now = new Date(BASE);
    const resetSec = Math.floor((BASE + 4 * 3_600_000) / 1000);
    const resetIso = new Date(resetSec * 1000).toISOString();

    const makeAg = (rem: number) => JSON.stringify({
      status: 'SUCCESS',
      command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: rem, reset_time: resetIso }] }] } },
    });
    const ag1 = parseAgUsage(makeAg(0.95), now)!;
    const agBench = parseAgUsage(makeAg(0.10), new Date(BASE + 30_000), { bench: true })!;
    const ag2 = parseAgUsage(makeAg(0.94), new Date(BASE + 120_000))!;
    await saveAgSample(store, ag1);
    await saveAgSample(store, agBench);
    await saveAgSample(store, ag2);

    const agReal = await readAgSamples(store);
    assert.equal(agReal.length, 2);
    assert.equal((await readAgSamples(store, { includeBench: true })).length, 3);

    const turns = [{
      time: new Date(BASE + 60_000).toISOString(), usd: 0, key: 'k1', sessionId: 's1', commandId: 'c1',
      model: 'gemini-4-neon-high', usage: { input: 100_000, output: 10_000, write5m: 0, write1h: 0, read: 890_000, webSearches: 0 },
    }];
    const spans = agIntervals([ag1, agBench, ag2], turns, 'Gemini Models');
    assert.equal(spans.length, 1);
    assert.ok(Math.abs(spans[0]!.rise - 1.0) < 1e-6);
    const conv = learnAgConversion(spans);
    assert.equal(conv.method, 'rough');
    if (conv.method === 'rough') assert.ok(Math.abs(conv.perMillionTokens - 1.0) < 1e-6);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});

test('bien-so --tu: lọc đúng lệnh mới theo mốc thời gian và bỏ qua hội thoại bench trên Antigravity', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-ag-tu-root-'));
  const store = await mkdtemp(path.join(tmpdir(), 'tf-ag-tu-store-'));
  try {
    const writeConv = async (convId: string, startMin: number, count: number) => {
      const logsDir = path.join(root, convId, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      const rows: string[] = [];
      let idx = 0;
      for (let i = 0; i < count; i++) {
        const m = startMin + i * 2;
        rows.push(JSON.stringify({ step_index: idx++, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: atMin(m), content: 'check module' }));
        for (let k = 0; k < 3; k++) {
          rows.push(JSON.stringify({
            step_index: idx++, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
            created_at: atMin(m + k * 0.2 + 0.1), model: 'gemini-4-neon-high',
            input_tokens: k === 0 ? 15_000 : 2_000,
            cache_read_tokens: k === 0 ? 0 : 15_000 + (k - 1) * 2_000,
            output_tokens: 400,
          }));
        }
      }
      await writeFile(path.join(logsDir, 'transcript.jsonl'), rows.join('\n') + '\n', 'utf8');
    };

    // 34 lệnh thật (phút 0..66) + 5 lệnh bench cực nặng (phút 70..78).
    await writeConv('11111111-real-tu', 0, 34);
    await writeConv('bench-1A', 70, 5);

    const resetSec = Math.floor((BASE + 4 * 3_600_000) / 1000);
    const makeSample = (min: number, used: number) => ({
      provider: 'antigravity',
      time: atMin(min),
      groups: [{ name: 'Gemini Models', fiveHour: { id: 'gemini-5h', window: '5h', used, resetsAt: resetSec } }],
    });
    await writeFile(agStoreFile(store), `${JSON.stringify(makeSample(0, 10))}\n${JSON.stringify(makeSample(65, 16))}\n`, 'utf8');

    const cutoff = atMin(62); // chỉ giữ 3 lệnh thật cuối (phút 62, 64, 66)
    const out = execFileSync(process.execPath, [cli, 'bien-so', '--kho', store, '--dir', root, '--tu', cutoff], { encoding: 'utf8' });
    assert.match(out, /Antigravity \(Gemini Models\)/);
    assert.match(out, /Tiến độ chấm mù: 3\/20 lệnh ok, 1\/30 khoảng sạch/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});
