import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readAntigravityHistory } from '../src/antigravity.ts';
import { agStoreFile, type AgQuotaSample } from '../src/antigravity-quota.ts';
import {
  agIntervals,
  agStatusLineFull,
  agWalkForward,
  forecastAgNext,
  forecastAgRunning,
  learnAgConversion,
  modelGroupName,
} from '../src/antigravity-status.ts';
import { DEFAULTS } from '../src/config.ts';
import { tuning } from '../src/forecast.ts';
import { digests } from '../src/records.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const BASE = Date.parse('2026-12-13T17:00:00Z');
const atMin = (m: number) => new Date(BASE + m * 60_000).toISOString();
const RESET_5H = Math.floor((BASE + 4 * 3_600_000) / 1000);
const RESET_WK = Math.floor((BASE + 6 * 24 * 3_600_000) / 1000);

function sampleAt(min: number, g5h: number, gWk: number, t5h = 0, tWk = 0): AgQuotaSample {
  return {
    provider: 'antigravity',
    time: atMin(min),
    groups: [
      {
        name: 'Gemini Models',
        fiveHour: { id: 'gemini-5h', window: '5h', used: g5h, ...(g5h > 0 && { resetsAt: RESET_5H }) },
        weekly: { id: 'gemini-weekly', window: 'weekly', used: gWk, ...(gWk > 0 && { resetsAt: RESET_WK }) },
      },
      {
        name: 'Claude and GPT models',
        fiveHour: { id: '3p-5h', window: '5h', used: t5h, ...(t5h > 0 && { resetsAt: RESET_5H }) },
        weekly: { id: '3p-weekly', window: 'weekly', used: tWk, ...(tWk > 0 && { resetsAt: RESET_WK }) },
      },
    ],
  };
}

interface MockCommand {
  conv?: string;
  min: number;
  model: string;
  content?: string;
  steps: { inTok: number; readTok: number; outTok: number; toolCalls?: number }[];
}

async function makeMockBrain(
  commands: MockCommand[],
): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-ag-status-'));
  const byConv = new Map<string, MockCommand[]>();
  for (const cmd of commands) {
    const conv = cmd.conv ?? 'conv-mock-001';
    const list = byConv.get(conv) ?? [];
    list.push(cmd);
    byConv.set(conv, list);
  }
  for (const [conv, list] of byConv) {
    const logsDir = path.join(root, conv, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const rows: string[] = [];
    let idx = 0;
    for (const cmd of list) {
      rows.push(JSON.stringify({
        step_index: idx++,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: atMin(cmd.min),
        content: cmd.content ?? 'mock task',
      }));
      cmd.steps.forEach((s, k) => {
        rows.push(JSON.stringify({
          step_index: idx++,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: atMin(cmd.min + k * 0.1 + 0.05),
          model: cmd.model,
          input_tokens: s.inTok,
          cache_read_tokens: s.readTok,
          output_tokens: s.outTok,
          ...(s.toolCalls ? { tool_calls: Array.from({ length: s.toolCalls }, (_, j) => ({ name: `tool_${j}` })) } : {}),
        }));
      });
    }
    await writeFile(path.join(logsDir, 'transcript.jsonl'), rows.join('\n') + '\n', 'utf8');
  }
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('agy status: hiệu chuẩn số thực từ 2 mốc cùng cửa sổ 5h (kể cả mô hình chưa có giá USD) và hiện chuẩn statusline', async () => {
  const mock = await makeMockBrain([
    { min: 2, model: 'gemini-4-neon-high', steps: [{ inTok: 15_000, readTok: 0, outTok: 500 }, { inTok: 5_000, readTok: 15_000, outTok: 500 }] },
    { min: 12, model: 'gemini-4-neon-high', steps: [{ inTok: 100_000, readTok: 400_000, outTok: 5_000 }, { inTok: 95_000, readTok: 395_000, outTok: 5_000 }] },
  ]);
  try {
    const report = await readAntigravityHistory(mock.root);
    const samples = [
      sampleAt(10, 6.618714332580566, 9.288668632507324),
      sampleAt(20, 8.118714332580566, 9.488668632507324),
    ];

    const spans = agIntervals(samples, report.timeline, 'Gemini Models');
    assert.equal(spans.length, 1);
    assert.equal(spans[0]!.clean, true);
    assert.equal(spans[0]!.tokens, 1_000_000);
    assert.ok(Math.abs(spans[0]!.rise - 1.5) < 1e-9);

    const conv = learnAgConversion(spans);
    assert.equal(conv.method, 'rough');
    if (conv.method === 'rough') assert.ok(Math.abs(conv.perMillionTokens - 1.5) < 1e-9);

    const fc = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(21)));
    assert.ok(fc && fc.lo > 0 && fc.hi >= fc.lo);

    const out = agStatusLineFull(samples, report, DEFAULTS, new Date(atMin(21)));
    assert.equal(out.warn, false);
    assert.equal(out.level, 'normal');
    assert.match(out.line, /^Gemini: 5h 8\.1% \(resets \d\d:\d\d\) · week 9\.5% · next ~.+% · left after ~.+% \(little data, rough\)$/);
    const outVi = agStatusLineFull(samples, report, { ...DEFAULTS, ngon_ngu: 'vi' }, new Date(atMin(21)));
    assert.match(outVi.line, /^Gemini: 5h 8,1% \(đặt lại \d\d:\d\d\) · tuần 9,5% · lệnh tới ~.+% · còn lại sau đó ~.+% \(ít dữ liệu, thô\)$/);
    assert.ok(!out.line.includes('Claude'), 'nhóm Claude/GPT ở 0% phải được tự động ẩn');
    assert.equal(out.line.split('\n').length, 1);
  } finally {
    await mock.cleanup();
  }
});

test('agy status (a): hội thoại mới KHÔNG kế thừa C₀ của hội thoại dài khác; bỏ trống --conversation thì fallback hội thoại mới nhất', async () => {
  const mock = await makeMockBrain([
    // Hội thoại dài trải qua nhiều lệnh: mở đầu C₀ = 15.000, dần tăng tới endContext = 200.000 (Δ chỉ 5.000/bước).
    {
      conv: 'conv-long',
      min: 2,
      model: 'gemini-4-neon-high',
      steps: [
        { inTok: 15_000, readTok: 0, outTok: 500 },
        { inTok: 5_000, readTok: 15_000, outTok: 500 },
      ],
    },
    {
      conv: 'conv-long',
      min: 4,
      model: 'gemini-4-neon-high',
      steps: [
        { inTok: 5_000, readTok: 189_000, outTok: 500 },
        { inTok: 5_000, readTok: 194_000, outTok: 1_000 },
      ],
    },
  ]);
  try {
    const report = await readAntigravityHistory(mock.root);
    const conv = { method: 'rough' as const, points: 2, perMillionTokens: 1.0 };

    // 1. Đúng mã hội thoại dài -> lấy endContext = 200.000.
    const fcLong = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(6)), 20, { conversationId: 'conv-long' });
    assert.ok(fcLong);
    assert.equal(fcLong.c0, 200_000);
    assert.equal(fcLong.cold, false);

    // 2. Mã hội thoại mới tinh chưa có lịch sử -> lấy startStats (15.000), cold = true, dự báo nhỏ hơn hẳn hội thoại dài.
    const fcNew = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(6)), 20, { conversationId: 'conv-brand-new' });
    assert.ok(fcNew);
    assert.equal(fcNew.c0, 15_000);
    assert.equal(fcNew.cold, true);
    assert.ok(fcNew.hi < fcLong.hi / 5, 'hội thoại mới không được kế thừa C₀ của hội thoại dài khác');

    // 3. Không truyền conversationId -> giữ fallback hội thoại mới nhất (conv-long).
    const fcFallback = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(6)), 20);
    assert.ok(fcFallback);
    assert.equal(fcFallback.c0, 200_000);
  } finally {
    await mock.cleanup();
  }
});

test('agy status (b): lọc nhóm theo tín hiệu lang từ prompt khi đủ >= 20 lệnh mỗi nhóm', async () => {
  const cmds: MockCommand[] = [];
  // 22 lệnh tiếng Việt: ngắn (2 bước mỗi lệnh).
  for (let i = 0; i < 22; i++) {
    cmds.push({
      conv: `conv-vi-${i}`,
      min: i * 2,
      model: 'gemini-4-neon-high',
      content: 'sửa giúp tôi lỗi nhỏ trong tập tin này',
      steps: [
        { inTok: 15_000, readTok: 0, outTok: 300 },
        { inTok: 2_000, readTok: 15_000, outTok: 300 },
      ],
    });
  }
  // 22 lệnh tiếng Anh: dài (10 bước mỗi lệnh).
  for (let i = 0; i < 22; i++) {
    cmds.push({
      conv: `conv-en-${i}`,
      min: 60 + i * 2,
      model: 'gemini-4-neon-high',
      content: 'please refactor the entire module and verify every test case',
      steps: Array.from({ length: 10 }, (_, k) => ({
        inTok: k === 0 ? 15_000 : 3_000,
        readTok: k === 0 ? 0 : 15_000 + (k - 1) * 3_000,
        outTok: 800,
      })),
    });
  }
  const mock = await makeMockBrain(cmds);
  try {
    const report = await readAntigravityHistory(mock.root);
    const conv = { method: 'rough' as const, points: 5, perMillionTokens: 1.0 };

    const fcVi = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(150)), 20, {
      conversationId: 'conv-new',
      prompt: 'kiểm tra giúp tôi phần định dạng tiếng Việt',
    });
    const fcEn = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(150)), 20, {
      conversationId: 'conv-new',
      prompt: 'please review this typescript architecture carefully',
    });
    assert.ok(fcVi && fcEn);
    assert.deepEqual(fcVi.signals, ['lang']);
    assert.deepEqual(fcEn.signals, ['lang']);
    assert.equal(fcVi.commands, 22);
    assert.equal(fcEn.commands, 22);
    assert.ok(fcEn.hi > fcVi.hi * 3, 'nhóm tiếng Anh (10 bước) phải dự báo lớn hơn hẳn nhóm tiếng Việt (2 bước)');
  } finally {
    await mock.cleanup();
  }
});

test('agy status (c): có áp dụng widening bất đối xứng khi đủ >= 30 lệnh và chỉ trượt một phía', async () => {
  // 45 lệnh: 33 lệnh đầu ổn định (N = 2..3), 12 lệnh cuối tăng dần (N = 6..28) để >20% trượt vượt cận trên và 0% trượt dưới.
  const cmds: MockCommand[] = [];
  for (let i = 0; i < 45; i++) {
    const n = i < 33 ? 2 + (i % 2) : 6 + (i - 33) * 2;
    cmds.push({
      conv: `conv-w-${i}`,
      min: i * 2,
      model: 'gemini-4-neon-high',
      content: 'please run this task',
      steps: Array.from({ length: n }, (_, k) => ({
        inTok: k === 0 ? 15_000 : 2_000,
        readTok: k === 0 ? 0 : 15_000 + (k - 1) * 2_000,
        outTok: 400,
      })),
    });
  }
  const mock = await makeMockBrain(cmds);
  try {
    const report = await readAntigravityHistory(mock.root);
    const conv = { method: 'rough' as const, points: 10, perMillionTokens: 1.0 };

    tuning.calibrate = true;
    const withCal = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(120)), 20, { conversationId: 'conv-new' });
    tuning.calibrate = false;
    const withoutCal = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(120)), 20, { conversationId: 'conv-new' });

    assert.ok(withCal && withoutCal);
    assert.equal(withCal.status, 'ok');
    assert.equal(withCal.widening.lo, 1, 'không trượt dưới nên k.lo phải giữ 1');
    assert.ok(withCal.widening.hi > 1, `kỳ vọng widening.hi > 1, nhận ${withCal.widening.hi}`);
    assert.deepEqual(withoutCal.widening, { lo: 1, hi: 1 });
    assert.equal(withCal.lo, withoutCal.lo, 'không trượt dưới thì cận dưới Antigravity giữ nguyên');
    assert.ok(withCal.hi > withoutCal.hi, 'cận trên sau widening phải rộng hơn trước khi hiệu chỉnh');
  } finally {
    tuning.calibrate = true;
    await mock.cleanup();
  }
});

test('agy status (d): đặt ⚠ đúng từng mục với ngưỡng > nghiêm ngặt, phân biệt warn/alert và gắn đúng nhãn trung thực', async () => {
  // Tạo 1 lệnh 200.000 token giữa phút 10..20.
  const mock = await makeMockBrain([
    { min: 12, model: 'gemini-4-neon-high', steps: [{ inTok: 100_000, readTok: 95_000, outTok: 5_000 }] },
  ]);
  try {
    const report = await readAntigravityHistory(mock.root);

    // 1. Pin yếu (left = 18% <= 20%) chưa hiệu chuẩn -> ⚠ đặt sát 5h, level = 'warn'.
    const lowWarn = agStatusLineFull([sampleAt(10, 82, 40)], report, DEFAULTS, new Date(atMin(11)));
    assert.equal(lowWarn.level, 'warn');
    assert.equal(lowWarn.warn, true);
    assert.match(lowWarn.line, /^Gemini: ⚠ 5h 82% \(resets \d\d:\d\d\) · week 40% · \(need more % samples to forecast next task\)$/);

    // 2. Pin nguy kịch (left = 10% <= 10%) -> level = 'alert', vẫn ⚠ sát 5h.
    const lowAlert = agStatusLineFull([sampleAt(10, 90, 40)], report, DEFAULTS, new Date(atMin(11)));
    assert.equal(lowAlert.level, 'alert');
    assert.match(lowAlert.line, /^Gemini: ⚠ 5h 90%/);

    // 3. Kiểm tra ngưỡng lệnh lớn NGHIÊM NGẶT `hi > 0.25 * left`:
    // Dùng hội thoại mới (`conversationId: 'conv-new'`) nên C₀ = 195k, o = 5k -> tổng công thức = đúng 200k token.
    // Khi used = 28% (left = 72%, 0.25 * left = 18,0%) và rise = 3,0% (25% -> 28%) -> center = 3,0%, WIDE hi = 6 * 3,0% = đúng 18,0%.
    // Vì 18,0 > 18,0 là FALSE (nghiêm ngặt >) -> KHÔNG bật ⚠!
    const exactBoundary = agStatusLineFull(
      [sampleAt(10, 25, 10), sampleAt(20, 28, 12)],
      report,
      DEFAULTS,
      new Date(atMin(21)),
      { conversationId: 'conv-new' },
    );
    assert.equal(exactBoundary.level, 'normal', `tại đúng biên 25% phải không cảnh báo: ${exactBoundary.line}`);
    assert.ok(!exactBoundary.line.includes('⚠'), `không được gắn ⚠ tại đúng biên 25%: ${exactBoundary.line}`);
    assert.match(exactBoundary.line, /left after ~.+% \(little data, rough\)$/);

    // 4. Vượt nhẹ biên (rise = 3,1% -> hi = 18,6% > 18,0%, trong khi left = 72% > 20%) -> chỉ gắn ⚠ sát `next`, KHÔNG gắn trước `5h`, level = 'warn'.
    const bigOnly = agStatusLineFull(
      [sampleAt(10, 24.9, 10), sampleAt(20, 28, 12)],
      report,
      DEFAULTS,
      new Date(atMin(21)),
      { conversationId: 'conv-new' },
    );
    assert.equal(bigOnly.level, 'warn');
    assert.match(bigOnly.line, /^Gemini: 5h 28% \(resets \d\d:\d\d\) · week 12% · ⚠ next ~.+% · left after ~.+% \(little data, rough\)$/);

    // 5. Vượt hẳn phần còn lại (rise = 15% -> hi = 90% > left = 80%) -> level = 'alert', ⚠ sát `next`.
    const overAll = agStatusLineFull(
      [sampleAt(10, 5, 10), sampleAt(20, 20, 12)],
      report,
      DEFAULTS,
      new Date(atMin(21)),
    );
    assert.equal(overAll.level, 'alert');
    assert.match(overAll.line, /· ⚠ next ~/);
  } finally {
    await mock.cleanup();
  }
});

test('agy status: chưa đủ mốc (1 mốc, 0% chênh lệch, hoặc dùng ở ngoài) không tự đoán; ẩn nhóm 0%', async () => {
  const mock = await makeMockBrain([
    { min: 2, model: 'gemini-4-neon-high', steps: [{ inTok: 15_000, readTok: 0, outTok: 500 }] },
  ]);
  try {
    const report = await readAntigravityHistory(mock.root);

    const oneSample = [sampleAt(10, 8.2, 9.4)];
    assert.equal(learnAgConversion(agIntervals(oneSample, report.timeline, 'Gemini Models')).method, 'none');
    const out1 = agStatusLineFull(oneSample, report, DEFAULTS, new Date(atMin(11)));
    assert.equal(out1.level, 'normal');
    assert.match(out1.line, /^Gemini: 5h 8\.2% \(resets \d\d:\d\d\) · week 9\.4% · \(need more % samples to forecast next task\)$/);

    assert.equal(learnAgConversion(agIntervals([sampleAt(10, 8.2, 9.4), sampleAt(20, 8.2, 9.4)], report.timeline, 'Gemini Models')).method, 'none');

    const extSpans = agIntervals([sampleAt(10, 8.2, 9.4), sampleAt(20, 10.5, 9.8)], report.timeline, 'Gemini Models');
    assert.equal(extSpans.length, 1);
    assert.equal(extSpans[0]!.external, true);
    assert.equal(extSpans[0]!.clean, false);
    assert.equal(learnAgConversion(extSpans).method, 'none');

    const allZero = agStatusLineFull([sampleAt(10, 0, 0, 0, 0)], null, DEFAULTS, new Date(atMin(11)));
    assert.match(allZero.line, /all groups 0%/);

    const both = agStatusLineFull([sampleAt(10, 12.4, 20.1, 3.5, 5.0)], null, DEFAULTS, new Date(atMin(11)));
    assert.match(both.line, /^Gemini: 5h 12\.4% .+ \| Claude\/GPT: 5h 3\.5% /);
    assert.equal(modelGroupName('gemini-4-neon-high'), 'Gemini Models');
    assert.equal(modelGroupName('claude-sonnet-5-5'), 'Claude and GPT models');
    assert.equal(modelGroupName('unknown-local'), '');
  } finally {
    await mock.cleanup();
  }
});

test('agy status: 30 khoảng sạch chuyển sang nonNegativeFit (weights) và CLI statusline hỗ trợ --conversation và --prompt', async () => {
  const intervals = Array.from({ length: 30 }, (_, i) => ({
    resetsAt: RESET_5H,
    from: BASE + i * 60_000,
    to: BASE + (i + 1) * 60_000,
    rise: 0.5 + (i % 3) * 0.25,
    mix: { read: 500_000, write: 0, input: 100_000 * ((i % 3) + 1), output: 10_000 },
    tokens: 510_000 + 100_000 * ((i % 3) + 1),
    external: false,
    clean: true,
  }));
  const conv = learnAgConversion(intervals);
  assert.equal(conv.method, 'weights');
  assert.equal(conv.points, 30);

  const nowMs = Date.now();
  const store = await mkdtemp(path.join(tmpdir(), 'tf-ag-cli-sl-'));
  const brain = await mkdtemp(path.join(tmpdir(), 'tf-ag-cli-br-'));
  try {
    const logsDir = path.join(brain, 'conv-cli-long', '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const t1 = new Date(nowMs - 10 * 60_000).toISOString();
    const tTurn1 = new Date(nowMs - 6 * 60_000).toISOString();
    const tTurn2 = new Date(nowMs - 5 * 60_000).toISOString();
    const t2 = new Date(nowMs - 1 * 60_000).toISOString();
    const resetFuture = Math.floor((nowMs + 3 * 3_600_000) / 1000);

    await writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: tTurn1, content: 'test' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: tTurn1, model: 'gemini-4-neon-high', input_tokens: 15_000, cache_read_tokens: 0, output_tokens: 1_000 }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: tTurn2, model: 'gemini-4-neon-high', input_tokens: 35_000, cache_read_tokens: 250_000, output_tokens: 2_000 }),
      ].join('\n') + '\n',
      'utf8',
    );
    const s1: AgQuotaSample = {
      provider: 'antigravity',
      time: t1,
      groups: [
        { name: 'Gemini Models', fiveHour: { id: 'gemini-5h', window: '5h', used: 5.0, resetsAt: resetFuture }, weekly: { id: 'gemini-weekly', window: 'weekly', used: 8.0, resetsAt: resetFuture + 86400 } },
        { name: 'Claude and GPT models', fiveHour: { id: '3p-5h', window: '5h', used: 0 }, weekly: { id: '3p-weekly', window: 'weekly', used: 0 } },
      ],
    };
    const s2: AgQuotaSample = {
      provider: 'antigravity',
      time: t2,
      groups: [
        { name: 'Gemini Models', fiveHour: { id: 'gemini-5h', window: '5h', used: 5.8, resetsAt: resetFuture }, weekly: { id: 'gemini-weekly', window: 'weekly', used: 8.1, resetsAt: resetFuture + 86400 } },
        { name: 'Claude and GPT models', fiveHour: { id: '3p-5h', window: '5h', used: 0 }, weekly: { id: '3p-weekly', window: 'weekly', used: 0 } },
      ],
    };
    await writeFile(agStoreFile(store), `${JSON.stringify(s1)}\n${JSON.stringify(s2)}\n`, 'utf8');

    const lineLong = execFileSync(
      process.execPath,
      [cli, 'statusline', '--kho', store, '--dir', brain, '--conversation', 'conv-cli-long', '--prompt', 'sửa lỗi giúp tôi'],
      { encoding: 'utf8' },
    ).trim();
    const lineNew = execFileSync(
      process.execPath,
      [cli, 'statusline', '--kho', store, '--dir', brain, '--conversation', 'conv-brand-new', '--prompt', 'sửa lỗi giúp tôi'],
      { encoding: 'utf8' },
    ).trim();

    assert.match(lineLong, /^Gemini: 5h 5\.8% \(resets \d\d:\d\d\) · week 8\.1% · next ~.+% · left after ~.+% \(little data, rough\)$/);
    assert.match(lineNew, /^Gemini: 5h 5\.8% \(resets \d\d:\d\d\) · week 8\.1% · next ~.+% · left after ~.+% \(little data, rough\)$/);
    assert.notEqual(lineLong, lineNew, 'hội thoại mới tinh phải có khoảng dự báo khác hội thoại dài');
    assert.ok(!lineLong.includes('Claude'));
  } finally {
    await rm(store, { recursive: true, force: true });
    await rm(brain, { recursive: true, force: true });
  }
});

test('agy Nhịp 2: nhận diện lệnh đang chạy, cập nhật dự báo sau bước 2–3, bật isBloated và hiển thị đủ en / vi', async () => {
  const cmds: MockCommand[] = [];
  // 32 lệnh lịch sử hoàn chỉnh (N = 2..4 bước, mỗi bước nhỏ ~10k–25k token).
  for (let i = 0; i < 32; i++) {
    const n = 2 + (i % 3);
    cmds.push({
      conv: `conv-hist-${i}`,
      min: i * 2,
      model: 'gemini-4-neon-high',
      content: 'please check this small file',
      steps: Array.from({ length: n }, (_, k) => ({
        inTok: k === 0 ? 15_000 : 2_000,
        readTok: k === 0 ? 0 : 15_000 + (k - 1) * 2_000,
        outTok: 500,
      })),
    });
  }
  // 1 lệnh đang chạy dở ở hội thoại mục tiêu (3 bước đều có tool_calls, chưa có lượt chốt toolCalls = 0).
  cmds.push({
    conv: 'conv-live-normal',
    min: 70,
    model: 'gemini-4-neon-high',
    content: 'please inspect the codebase carefully',
    steps: [
      { inTok: 15_000, readTok: 0, outTok: 500, toolCalls: 1 },
      { inTok: 2_000, readTok: 15_000, outTok: 500, toolCalls: 1 },
      { inTok: 2_000, readTok: 17_000, outTok: 500, toolCalls: 1 },
    ],
  });
  // 1 lệnh đang chạy bị phình đột biến (ngữ cảnh nhảy lên ~3.000.000 token -> vượt cận trên ban đầu >= 3 điểm %).
  cmds.push({
    conv: 'conv-live-bloated',
    min: 72,
    model: 'gemini-4-neon-high',
    content: 'please inspect the codebase carefully',
    steps: [
      { inTok: 15_000, readTok: 0, outTok: 500, toolCalls: 1 },
      { inTok: 1_500_000, readTok: 15_000, outTok: 5_000, toolCalls: 1 },
      { inTok: 1_500_000, readTok: 1_515_000, outTok: 5_000, toolCalls: 1 },
    ],
  });

  const mock = await makeMockBrain(cmds);
  try {
    const report = await readAntigravityHistory(mock.root);
    const allRecs = digests(report).flatMap((d) => d.records);
    const liveNormal = allRecs.find((r) => r.session === 'conv-live-normal');
    const liveBloated = allRecs.find((r) => r.session === 'conv-live-bloated');
    const completedHist = allRecs.filter((r) => r.session.startsWith('conv-hist-'));

    assert.equal(liveNormal?.active, true, 'lệnh còn tool_calls ở bước cuối phải được đánh dấu active');
    assert.equal(liveBloated?.active, true);
    assert.ok(completedHist.every((r) => !r.active), 'lệnh đã chốt không có tool_calls phải không active');

    // Tạo 2 mốc hạn mức sạch phủ đúng 1 lệnh lịch sử (~47.500 token -> 0.095%, tức 2%/triệu token).
    const samples = [
      sampleAt(0, 10.0, 20.0),
      sampleAt(65, 16.0, 22.0),
    ];
    const conv = learnAgConversion(agIntervals(samples, report.timeline, 'Gemini Models'));
    assert.equal(conv.method, 'rough');

    // 1. Trực tiếp kiểm tra forecastAgRunning sau bước 2 và bước 3 trên lệnh bình thường.
    const before = forecastAgNext(report, 'Gemini Models', conv, new Date(atMin(70)), 20, { conversationId: 'conv-live-normal' });
    assert.ok(before);
    const runStep2 = forecastAgRunning(completedHist, before, liveNormal!.steps.slice(0, 2), conv, DEFAULTS, 20);
    const runStep3 = forecastAgRunning(completedHist, before, liveNormal!.steps.slice(0, 3), conv, DEFAULTS, 20);
    assert.ok(runStep2 && runStep3);
    assert.equal(runStep2.step, 2);
    assert.equal(runStep3.step, 3);
    assert.equal(runStep3.bloated, false);
    assert.ok(runStep3.lo >= runStep3.spent && runStep3.hi >= runStep3.lo);
    assert.ok(runStep3.hi - runStep3.lo < runStep2.hi - runStep2.lo, 'sau bước 3 khoảng còn lại phải hẹp hơn bước 2');

    // 2. Thanh trạng thái đang chạy (không phình): kiểm tra cả en (mặc định) và vi.
    const statusEn = agStatusLineFull(samples, report, DEFAULTS, new Date(atMin(71)), { conversationId: 'conv-live-normal' });
    assert.equal(statusEn.bloated, false);
    assert.equal(statusEn.bloatMessage, undefined);
    assert.match(statusEn.line, /^Gemini: 5h 16% \(resets \d\d:\d\d\) · week 22% · task ~.+% \(step 3, rough\)$/);

    const statusVi = agStatusLineFull(samples, report, { ...DEFAULTS, ngon_ngu: 'vi' }, new Date(atMin(71)), { conversationId: 'conv-live-normal' });
    assert.equal(statusVi.bloated, false);
    assert.match(statusVi.line, /^Gemini: 5h 16% \(đặt lại \d\d:\d\d\) · tuần 22% · lệnh ~.+% \(bước 3, thô\)$/);

    // 3. Lệnh phình đột biến: kích hoạt isBloated, đổi level -> warn/alert, hiện ⚠ growing / ⚠ phình và bloatMessage cả 2 ngôn ngữ.
    const bloatedEn = agStatusLineFull(samples, report, DEFAULTS, new Date(atMin(73)), { conversationId: 'conv-live-bloated' });
    assert.equal(bloatedEn.bloated, true);
    assert.equal(bloatedEn.warn, true);
    assert.ok(bloatedEn.level === 'warn' || bloatedEn.level === 'alert');
    assert.match(bloatedEn.line, /task ~.+% \(step 3, rough\) ⚠ growing$/);
    assert.match(bloatedEn.bloatMessage ?? '', /This task is larger than expected: .+ used, initial upper estimate .+\./);

    const bloatedVi = agStatusLineFull(samples, report, { ...DEFAULTS, ngon_ngu: 'vi' }, new Date(atMin(73)), { conversationId: 'conv-live-bloated' });
    assert.equal(bloatedVi.bloated, true);
    assert.match(bloatedVi.line, /lệnh ~.+% \(bước 3, thô\) ⚠ phình$/);
    assert.match(bloatedVi.bloatMessage ?? '', /Việc này đang lớn hơn dự tính: đã tiêu .+, cận trên lúc đầu là .+\./);

    // 4. Kiểm tra agWalkForward + CLI bien-so --tu.
    const wf = agWalkForward(report, samples, { since: atMin(60) });
    assert.equal(wf.phase1Ok.n, 2, 'chỉ tính lệnh hoàn chỉnh từ phút 60 (không tính lệnh active)');
    assert.equal(wf.cleanIntervals, 1);

    const store = await mkdtemp(path.join(tmpdir(), 'tf-ag-wf-'));
    try {
      await writeFile(agStoreFile(store), samples.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
      const out = execFileSync(
        process.execPath,
        [cli, 'bien-so', '--kho', store, '--dir', mock.root, '--tu', atMin(60)],
        { encoding: 'utf8' },
      );
      assert.match(out, /Antigravity \(Gemini Models\)/);
      assert.match(out, /Nhịp 1 — Trước khi chạy \(chỉ ok\)/);
      assert.match(out, /Nhịp 2 — Sau bước 3/);
      assert.match(out, /Tiến độ chấm mù: 2\/20 lệnh ok, 1\/30 khoảng sạch/);
    } finally {
      await rm(store, { recursive: true, force: true });
    }
  } finally {
    await mock.cleanup();
  }
});

test('cli statusline biên (en & vi): kho rỗng, không có transcript, 1 vs 2 nhóm và mọi cửa sổ đã hết hạn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tf-ag-sl-edge-'));
  try {
    const emptyBrain = path.join(root, 'missing-brain');
    const enStore = path.join(root, 'en-store');
    const viStore = path.join(root, 'vi-store');
    await mkdir(enStore, { recursive: true });
    await mkdir(viStore, { recursive: true });
    await writeFile(path.join(viStore, 'cau-hinh.json'), JSON.stringify({ ngon_ngu: 'vi' }), 'utf8');

    const runStatus = (store: string) =>
      execFileSync(process.execPath, [cli, 'statusline', '--kho', store, '--dir', emptyBrain], {
        encoding: 'utf8',
      }).trim();

    // 1. Kho rỗng + không có transcript -> in gợi ý pipe đúng cả en (mặc định) và vi.
    assert.match(runStatus(enStore), /^Antigravity: no quota data yet \(pipe:/);
    assert.match(runStatus(viStore), /^Antigravity: chưa có số hạn mức \(pipe:/);

    // 2. Có mốc 1 nhóm nhưng chưa có transcript -> không crash, báo cần thêm mốc ở cả en và vi.
    const nowMs = Date.now();
    const fut5h = Math.floor((nowMs + 3 * 3_600_000) / 1000);
    const futWk = Math.floor((nowMs + 5 * 24 * 3_600_000) / 1000);
    const oneActive: AgQuotaSample = {
      provider: 'antigravity',
      time: new Date(nowMs - 60_000).toISOString(),
      groups: [
        { name: 'Gemini Models', fiveHour: { id: 'gemini-5h', window: '5h', used: 12.5, resetsAt: fut5h }, weekly: { id: 'gemini-weekly', window: 'weekly', used: 20, resetsAt: futWk } },
        { name: 'Claude and GPT models', fiveHour: { id: '3p-5h', window: '5h', used: 0 }, weekly: { id: '3p-weekly', window: 'weekly', used: 0 } },
      ],
    };
    await writeFile(agStoreFile(enStore), `${JSON.stringify(oneActive)}\n`, 'utf8');
    await writeFile(agStoreFile(viStore), `${JSON.stringify(oneActive)}\n`, 'utf8');

    const oneEn = runStatus(enStore);
    assert.match(oneEn, /^Gemini: 5h 12\.5% \(resets \d\d:\d\d\) · week 20% · \(need more % samples to forecast next task\)$/);
    assert.ok(!oneEn.includes('Claude/GPT'));

    const oneVi = runStatus(viStore);
    assert.match(oneVi, /^Gemini: 5h 12,5% \(đặt lại \d\d:\d\d\) · tuần 20% · \(cần thêm mốc % để dự báo lệnh tới\)$/);
    assert.ok(!oneVi.includes('Claude/GPT'));

    // 3. Cả 2 nhóm cùng hoạt động (> 0%) -> hiện đủ "Gemini: ... | Claude/GPT: ..." ở cả en và vi.
    const twoActive: AgQuotaSample = {
      provider: 'antigravity',
      time: new Date(nowMs - 30_000).toISOString(),
      groups: [
        { name: 'Gemini Models', fiveHour: { id: 'gemini-5h', window: '5h', used: 12.5, resetsAt: fut5h }, weekly: { id: 'gemini-weekly', window: 'weekly', used: 20, resetsAt: futWk } },
        { name: 'Claude and GPT models', fiveHour: { id: '3p-5h', window: '5h', used: 4.5, resetsAt: fut5h }, weekly: { id: '3p-weekly', window: 'weekly', used: 8, resetsAt: futWk } },
      ],
    };
    await writeFile(agStoreFile(enStore), `${JSON.stringify(twoActive)}\n`, 'utf8');
    await writeFile(agStoreFile(viStore), `${JSON.stringify(twoActive)}\n`, 'utf8');

    assert.match(runStatus(enStore), /^Gemini: 5h 12\.5% .+ \| Claude\/GPT: 5h 4\.5% /);
    assert.match(runStatus(viStore), /^Gemini: 5h 12,5% .+ \| Claude\/GPT: 5h 4,5% /);

    // 4. Mọi cửa sổ 5h và tuần đều đã hết hạn -> KHÔNG được in nhầm "all groups 0%" / "tất cả nhóm 0%".
    const pastSec = Math.floor((nowMs - 3_600_000) / 1000);
    const expired: AgQuotaSample = {
      provider: 'antigravity',
      time: new Date(nowMs - 4 * 3_600_000).toISOString(),
      groups: [
        { name: 'Gemini Models', fiveHour: { id: 'gemini-5h', window: '5h', used: 45, resetsAt: pastSec }, weekly: { id: 'gemini-weekly', window: 'weekly', used: 60, resetsAt: pastSec } },
      ],
    };
    await writeFile(agStoreFile(enStore), `${JSON.stringify(expired)}\n`, 'utf8');
    await writeFile(agStoreFile(viStore), `${JSON.stringify(expired)}\n`, 'utf8');

    const expEn = runStatus(enStore);
    assert.match(expEn, /^Antigravity: no quota data yet \(pipe:/);
    assert.ok(!expEn.includes('all groups 0%'));

    const expVi = runStatus(viStore);
    assert.match(expVi, /^Antigravity: chưa có số hạn mức \(pipe:/);
    assert.ok(!expVi.includes('tất cả nhóm 0%'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
