import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { agStoreFile, type AgQuotaSample } from '../src/antigravity-quota.ts';
import { readAntigravityHistory } from '../src/antigravity.ts';
import { BENCH_MARKER_FILE } from '../src/bench.ts';
import { ALIASES } from '../src/control.ts';
import {
  buildWindowsNotifyScript,
  estimateGroupQuotas,
  evaluateActiveCommands,
  formatWatchAlert,
  parseWatchLang,
  resolveWatchLang,
  sendWindowsAlert,
  watchAntigravity,
  WatchTracker,
} from '../src/watch.ts';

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
}

async function writeConv(
  root: string,
  baseMs: number,
  convId: string,
  cmds: CmdSpec[],
  marker = false,
): Promise<string> {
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
      content: 'SECRET-USER-PROMPT-DO-NOT-LEAK',
    }));
    c.steps.forEach((s, k) => {
      rows.push(JSON.stringify({
        step_index: idx++,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: s.status ?? 'DONE',
        created_at: new Date(startMs + (k + 1) * 5_000).toISOString(),
        model: c.model ?? 'gemini-4-neon-high',
        input_tokens: s.inTok,
        cache_read_tokens: s.readTok,
        output_tokens: s.outTok,
        ...(s.toolNames?.length
          ? { tool_calls: s.toolNames.map((name) => ({ name, args: { secret: 'SECRET-TOOL-ARG' } })) }
          : {}),
      }));
    });
  }
  const file = path.join(logsDir, 'transcript.jsonl');
  await writeFile(file, rows.join('\n') + '\n', 'utf8');
  return file;
}

function makeSample(timeMs: number, used5h: number, reset5hSec: number): AgQuotaSample {
  return {
    provider: 'antigravity',
    time: new Date(timeMs).toISOString(),
    groups: [
      {
        name: 'Gemini Models',
        fiveHour: { id: 'gemini-5h', window: '5h', used: used5h, resetsAt: reset5hSec },
      },
    ],
  };
}

test('watch: kích hoạt đúng burn >= 5%, tool_loop >= 3, C0 >= 400k (fallback steps khi chưa có mẫu) và bỏ DONE / bench', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qc-watch-eval-'));
  const baseMs = Date.parse('2026-12-16T01:00:00.000Z');
  const resetSec = Math.floor((baseMs + 5 * 3_600_000) / 1000);
  try {
    // Lệnh lịch sử đã xong (1M token tương ứng 10% hạn mức -> 10%/1M token).
    await writeConv(dir, baseMs, 'conv-cal-hist', [{
      offsetMin: 0,
      steps: [{ inTok: 100_000, readTok: 850_000, outTok: 50_000, status: 'DONE' }],
    }]);

    // 1) Lệnh đang chạy đốt 650k token (~6,5% >= 5%) trong 2 bước (C0 < 400k, không lặp tool).
    await writeConv(dir, baseMs, 'conv-heavy-burn', [{
      offsetMin: 3,
      steps: [
        { inTok: 250_000, readTok: 50_000, outTok: 25_000, toolNames: ['read_file'] },
        { inTok: 250_000, readTok: 50_000, outTok: 25_000, toolNames: ['edit_file'] },
      ],
    }]);

    // 2) Lệnh đang chạy C0 >= 400k (nhưng đốt ít ~4,1% < 5%).
    await writeConv(dir, baseMs, 'conv-c0-high', [{
      offsetMin: 4,
      steps: [{ inTok: 10_000, readTok: 400_000, outTok: 400, toolNames: ['read_file'] }],
    }]);

    // 3) Lệnh đang chạy lặp cùng 1 tool 3 lần liên tiếp.
    await writeConv(dir, baseMs, 'conv-loop-3', [{
      offsetMin: 5,
      steps: [
        { inTok: 1_000, readTok: 20_000, outTok: 200, toolNames: ['run_command'] },
        { inTok: 1_000, readTok: 21_000, outTok: 200, toolNames: ['run_command'] },
        { inTok: 1_000, readTok: 22_000, outTok: 200, toolNames: ['run_command'] },
      ],
    }]);

    // 4) Lệnh đã kết thúc (DONE) -> không báo.
    await writeConv(dir, baseMs, 'conv-done-ok', [{
      offsetMin: 6,
      steps: [
        { inTok: 10_000, readTok: 420_000, outTok: 200, toolNames: ['run_command'] },
        { inTok: 1_000, readTok: 425_000, outTok: 500, status: 'DONE' },
      ],
    }]);

    // 5) Phiên bench -> mặc định bỏ qua.
    await writeConv(dir, baseMs, 'conv-bench-skip', [{
      offsetMin: 7,
      steps: [{ inTok: 10_000, readTok: 420_000, outTok: 200, toolNames: ['read_file'] }],
    }], true);

    const report = await readAntigravityHistory(dir);
    const samples: AgQuotaSample[] = [
      makeSample(baseMs - 30_000, 10, resetSec),
      makeSample(baseMs + 60_000, 20, resetSec),
    ];

    const res = evaluateActiveCommands(report, samples, { now: new Date(baseMs + 10 * 60_000) });
    const bySession = new Map(res.alerts.map((a) => [a.sessionId, a]));

    assert.ok(bySession.get('conv-heavy-burn')?.reasons.includes('burn'));
    assert.ok((bySession.get('conv-heavy-burn')?.estPct ?? 0) >= 5);
    assert.ok(bySession.get('conv-heavy-burn')?.remainingPct !== null);

    assert.deepEqual(bySession.get('conv-c0-high')?.reasons, ['c0']);
    assert.deepEqual(bySession.get('conv-loop-3')?.reasons, ['tool_loop']);

    assert.equal(bySession.has('conv-done-ok'), false);
    assert.equal(bySession.has('conv-bench-skip'), false);

    // Không có mẫu quy đổi %: 12 bước gọi tool vẫn kích hoạt fallback 'burn'.
    const dirNoSample = await mkdtemp(path.join(tmpdir(), 'qc-watch-nosample-'));
    try {
      const steps12 = Array.from({ length: 12 }, (_, i) => ({
        inTok: 1_000,
        readTok: 10_000,
        outTok: 200,
        toolNames: [`tool_${i % 2}`],
      }));
      await writeConv(dirNoSample, baseMs, 'conv-steps-12', [{ offsetMin: 0, steps: steps12 }]);
      const rep2 = await readAntigravityHistory(dirNoSample);
      const res2 = evaluateActiveCommands(rep2, []);
      assert.deepEqual(res2.alerts[0]?.reasons, ['burn']);
      assert.equal(res2.alerts[0]?.estPct, null);
    } finally {
      await rm(dirNoSample, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch: câu chữ song ngữ vi/en đủ 5 tình huống, không hiện mã phiên, luôn có đã tốn · còn lại + gợi ý xử lý', () => {
  const now = new Date('2026-12-16T02:00:00.000Z');
  const baseCmd = {
    kind: 'command' as const,
    sessionId: 'e231f828-secret-session',
    commandId: 'e231f828-secret-session#1',
    toolSteps: 5,
    totalSteps: 5,
    c0: 180_000,
    peakContext: 180_000,
    maxToolStreak: 3,
    tokens: 500_000,
    estPct: 16.4,
    remainingPct: 62.5,
    reasons: ['burn' as const],
    newReasons: ['burn' as const],
  };

  // 0) Mặc định luôn là en; hỗ trợ QUOTACAST_LANG=vi và --lang vi
  assert.equal(resolveWatchLang(undefined, {}), 'en');
  assert.equal(resolveWatchLang(undefined, { QUOTACAST_LANG: 'vi' }), 'vi');
  assert.equal(resolveWatchLang('en', { QUOTACAST_LANG: 'vi' }), 'en');
  assert.equal(resolveWatchLang('vi', {}), 'vi');
  assert.equal(parseWatchLang('VI'), 'vi');
  assert.equal(parseWatchLang('fr'), null);
  assert.equal(formatWatchAlert(baseCmd, undefined, now).title, 'Quotacast · Heavy burn');

  // 1) Heavy burn (vi & en) -> Chia nhỏ việc / Split task + actionPrompt tiếng Anh
  const burnVi = formatWatchAlert(baseCmd, 'vi', now);
  assert.equal(burnVi.title, 'Quotacast · Đốt hạn mức nhanh');
  assert.equal(burnVi.body, 'Đã tốn ~16,4% · Còn ~62,5% hạn mức\nBấm Stop, chia nhỏ việc ra làm từng bước rồi tiếp tục.');
  assert.equal(burnVi.dismissLabel, 'Chia nhỏ việc');
  assert.equal(burnVi.actionPrompt, 'Stop here. Split the remaining work into smaller steps and do step 1 only.');
  assert.ok(!burnVi.title.includes('e231f828') && !burnVi.body.includes('e231f828') && !burnVi.terminalLine.includes('e231f828'));

  const burnEn = formatWatchAlert(baseCmd, 'en', now);
  assert.equal(burnEn.title, 'Quotacast · Heavy burn');
  assert.equal(burnEn.body, 'Used ~16.4% · ~62.5% quota left\nPress Stop, split the task into smaller steps and continue.');
  assert.equal(burnEn.dismissLabel, 'Split task');

  // 2) Tool loop (vi & en) -> Ngắt vòng lặp / Break loop + actionPrompt tiếng Anh
  const loopAlert = { ...baseCmd, estPct: 4.2, remainingPct: 78, reasons: ['tool_loop' as const], newReasons: ['tool_loop' as const] };
  const loopVi = formatWatchAlert(loopAlert, 'vi', now);
  assert.equal(loopVi.title, 'Quotacast · Bị lặp lệnh');
  assert.equal(
    loopVi.body,
    'Đã tốn ~4,2% · Còn ~78% hạn mức\nBấm Stop và chỉ rõ file hoặc lỗi cụ thể để xử lý tiếp.',
  );
  assert.equal(loopVi.dismissLabel, 'Ngắt vòng lặp');
  assert.equal(loopVi.actionPrompt, 'Stop repeating the same tool call. State the root cause briefly and propose 1 concrete fix.');
  const loopEn = formatWatchAlert(loopAlert, 'en', now);
  assert.equal(loopEn.title, 'Quotacast · Agent looping');
  assert.equal(
    loopEn.body,
    'Used ~4.2% · ~78% quota left\nPress Stop and point to the exact file or error to continue.',
  );
  assert.equal(loopEn.dismissLabel, 'Break loop');

  // 3) Heavy context C0 (vi & en, không có mốc remainingPct) -> Mở chat mới / New chat + actionPrompt tiếng Anh
  const c0Alert = { ...baseCmd, estPct: null, remainingPct: null, reasons: ['c0' as const], newReasons: ['c0' as const] };
  const c0Vi = formatWatchAlert(c0Alert, 'vi', now);
  assert.equal(c0Vi.title, 'Quotacast · Hội thoại quá dài');
  assert.equal(
    c0Vi.body,
    'Đã tốn ~500k token\nXong lượt này nên mở chat mới kèm tóm tắt ngắn.',
  );
  assert.equal(c0Vi.dismissLabel, 'Mở chat mới');
  assert.equal(
    c0Vi.actionPrompt,
    'Summarize our current progress, changed files, and exact next step in 5 bullet points so I can continue in a new chat.',
  );
  assert.equal(formatWatchAlert(c0Alert, 'en', now).title, 'Quotacast · Heavy context');
  assert.equal(
    formatWatchAlert(c0Alert, 'en', now).body,
    'Used ~500k tokens\nStart a new chat after this turn with a short summary to continue.',
  );
  assert.equal(formatWatchAlert(c0Alert, 'en', now).dismissLabel, 'New chat');

  // 4) Low quota 20% / 15% (vi & en) -> Đổi model / Switch model (KHÔNG ghi đè Clipboard)
  const low20 = { kind: 'low_quota' as const, groupName: 'Gemini Models', level: 20, usedPct: 81.2, remainingPct: 18.8 };
  const low20Vi = formatWatchAlert(low20, 'vi', now);
  assert.equal(low20Vi.title, 'Quotacast · Sắp hết hạn mức (~18,8%)');
  assert.equal(
    low20Vi.body,
    'Đã tốn ~81,2% · Còn ~18,8% hạn mức\nChuyển sang model nhẹ hơn hoặc gom việc để dùng tiết kiệm.',
  );
  assert.equal(low20Vi.dismissLabel, 'Đổi model');
  assert.equal(low20Vi.actionPrompt, undefined);
  assert.equal(formatWatchAlert(low20, 'en', now).title, 'Quotacast · ~18.8% quota left');
  assert.equal(
    formatWatchAlert(low20, 'en', now).body,
    'Used ~81.2% · ~18.8% quota left\nSwitch to a lighter model or batch tasks to keep going.',
  );
  assert.equal(formatWatchAlert(low20, 'en', now).dismissLabel, 'Switch model');

  // 5) Low quota 10% / 5% (vi & en) -> Chốt việc / Wrap up + actionPrompt tiếng Anh
  const low10 = { kind: 'low_quota' as const, groupName: 'Gemini Models', level: 10, usedPct: 91, remainingPct: 9 };
  const low10Vi = formatWatchAlert(low10, 'vi', now);
  assert.equal(low10Vi.title, 'Quotacast · Hạn mức sắp cạn');
  assert.equal(
    low10Vi.body,
    'Đã tốn ~91% · Còn ~9% hạn mức\nChốt gọn thay đổi đang làm, tránh quét thêm nhiều file.',
  );
  assert.equal(low10Vi.dismissLabel, 'Chốt việc');
  assert.equal(low10Vi.actionPrompt, 'Wrap up the current change cleanly in 1 final step. Do not scan additional files.');
  assert.equal(formatWatchAlert(low10, 'en', now).title, 'Quotacast · Quota almost out');
  assert.equal(
    formatWatchAlert(low10, 'en', now).body,
    'Used ~91% · ~9% quota left\nWrap up the current change and avoid broad file scans.',
  );
  assert.equal(formatWatchAlert(low10, 'en', now).dismissLabel, 'Wrap up');
});

test('watch: báo hạn mức thấp [20, 15, 10, 5] trừ tiêu hao sau mốc, chỉ báo 1 lần mỗi mốc và tự reset khi hồi lại', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qc-watch-lowq-'));
  const baseMs = Date.parse('2026-12-16T02:00:00.000Z');
  const resetSec = Math.floor((baseMs + 4 * 3_600_000) / 1000);
  try {
    // 1M token = 10% hạn mức (từ 70% -> 80%), sau đó phát sinh thêm 500k token (+5% -> tổng dùng 85%, còn 15%).
    await writeConv(dir, baseMs, 'conv-q-1', [
      { offsetMin: 0, steps: [{ inTok: 100_000, readTok: 850_000, outTok: 50_000, status: 'DONE' }] },
      { offsetMin: 3, steps: [{ inTok: 50_000, readTok: 425_000, outTok: 25_000, status: 'DONE' }] },
    ]);
    const report = await readAntigravityHistory(dir);
    const samples: AgQuotaSample[] = [
      makeSample(baseMs - 30_000, 70, resetSec),
      makeSample(baseMs + 60_000, 80, resetSec),
    ];

    const est = estimateGroupQuotas(report, samples, new Date(baseMs + 5 * 60_000));
    assert.equal(est.length, 1);
    assert.ok(Math.abs(est[0]!.usedPct - 85) < 0.01);
    assert.ok(Math.abs(est[0]!.remainingPct - 15) < 0.01);

    const tracker = new WatchTracker();
    // Tụt qua cả 20 và 15 cùng lúc -> chỉ báo 1 lần ở mốc sâu nhất vừa qua (15).
    const first = tracker.filterLowQuota(est);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.level, 15);

    // Poll lại cùng mức -> không spam.
    assert.equal(tracker.filterLowQuota(est).length, 0);

    // Tụt xuống 9% -> báo mốc 10.
    const at9 = tracker.filterLowQuota([{ groupName: 'Gemini Models', usedPct: 91, remainingPct: 9, resetsAt: resetSec }]);
    assert.equal(at9.length, 1);
    assert.equal(at9[0]!.level, 10);

    // Tụt xuống 4% -> báo mốc 5.
    const at4 = tracker.filterLowQuota([{ groupName: 'Gemini Models', usedPct: 96, remainingPct: 4, resetsAt: resetSec }]);
    assert.equal(at4.length, 1);
    assert.equal(at4[0]!.level, 5);

    // Hồi hạn mức lên 100% (reset cửa sổ mới) -> tự reset bộ nhớ mốc đã báo.
    assert.equal(
      tracker.filterLowQuota([{ groupName: 'Gemini Models', usedPct: 0, remainingPct: 100, resetsAt: resetSec + 18_000 }]).length,
      0,
    );
    // Sang chu kỳ mới tụt xuống 19% -> báo lại mốc 20.
    const nextCycle = tracker.filterLowQuota([{ groupName: 'Gemini Models', usedPct: 81, remainingPct: 19, resetsAt: resetSec + 18_000 }]);
    assert.equal(nextCycle.length, 1);
    assert.equal(nextCycle[0]!.level, 20);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('watch: WatchTracker chống trùng lặp trong cùng lượt, báo thêm nguyên nhân mới và reset khi lượt kết thúc', () => {
  const tracker = new WatchTracker();
  const baseAlert = {
    kind: 'command' as const,
    sessionId: 'abc12345-session',
    commandId: 'abc12345-session#0',
    toolSteps: 3,
    totalSteps: 3,
    c0: 30_000,
    peakContext: 35_000,
    maxToolStreak: 3,
    tokens: 100_000,
    estPct: 1.5,
    remainingPct: 85,
    reasons: ['tool_loop' as const],
    newReasons: ['tool_loop' as const],
  };

  const first = tracker.filterNew({ activeCommandIds: new Set([baseAlert.commandId]), alerts: [baseAlert], groupQuotas: [] });
  assert.equal(first.length, 1);
  assert.deepEqual(first[0]!.newReasons, ['tool_loop']);

  const dup = tracker.filterNew({ activeCommandIds: new Set([baseAlert.commandId]), alerts: [baseAlert], groupQuotas: [] });
  assert.equal(dup.length, 0);

  const escalated = tracker.filterNew({
    activeCommandIds: new Set([baseAlert.commandId]),
    alerts: [{ ...baseAlert, estPct: 16, reasons: ['burn', 'tool_loop'], newReasons: ['burn', 'tool_loop'] }],
    groupQuotas: [],
  });
  assert.equal(escalated.length, 1);
  assert.deepEqual(escalated[0]!.newReasons, ['burn']);

  const ended = tracker.filterNew({ activeCommandIds: new Set(), alerts: [], groupQuotas: [] });
  assert.equal(ended.length, 0);
  assert.equal(tracker.size(), 0);
});

test('watch: thẻ nổi WPF Liquid Glass kiểu TrongMini (viền #CBD5E1, chữ đỏ #DC2626 thuần, nút xanh kính focus Antigravity + Clipboard) & fallback', async () => {
  const script = buildWindowsNotifyScript(
    "Quotacast · Agent looping's",
    'Used ~4.2% · ~78% quota left\nPress Stop and point to the exact file or error to continue.',
    {
      dismissLabel: 'Break loop',
      actionPrompt: 'Stop repeating the same tool call. State the root cause briefly and propose 1 concrete fix.',
    },
  );
  assert.match(script, /SetProcessDpiAwarenessContext/);
  assert.match(script, /SetForegroundWindow/);
  assert.match(script, /PresentationFramework/);
  assert.match(script, /TextFormattingMode="Ideal"/);
  assert.match(script, /TextRenderingMode="Grayscale"/);
  const contentLayer = script.slice(script.indexOf('<Border x:Name="ContentLayer"'));
  assert.ok(!contentLayer.slice(0, contentLayer.indexOf('<StackPanel>')).includes('Effect'));
  assert.match(script, /ShowActivated="False"/);
  assert.match(script, /CornerRadius="28"/);
  assert.match(script, /TmGlassFill/);
  assert.match(script, /TmGlassInnerRim/);
  assert.match(script, /TmBlueGlass/);
  assert.match(script, /BlurEffect Radius="24"/);
  assert.match(script, /BorderBrush="#CBD5E1"/);
  assert.match(script, /x:Name="Line1Text"[^>]*Foreground="#DC2626"/);
  assert.match(script, /Color="#367BF0"/);
  assert.match(script, /Color="#2B72E8"/);
  assert.match(script, /Montserrat/);
  assert.match(script, /'Break loop'/);
  assert.match(script, /Clipboard\]::SetText\('Stop repeating the same tool call\./);
  assert.match(script, /\[QN\]::Focus/);
  assert.match(script, /GetForegroundWindow/);
  assert.match(script, /Start-Sleep -Milliseconds 250/);
  assert.match(script, /SendKeys\]::SendWait\('\^v'\)/);
  assert.ok(!script.includes('{ENTER}'));
  assert.ok(script.indexOf('$win.Close()') < script.indexOf('[QN]::Focus'));
  assert.match(script, /SystemSounds\]::Exclamation\.Play\(\)/);
  assert.match(script, /FromSeconds\(7\)/);
  assert.match(script, /looping''s/);
  // Đảm bảo chuỗi UTF-16LE Base64 nằm gọn dưới giới hạn CreateProcess 32.767 ký tự của Windows (tránh ENAMETOOLONG).
  const encodedLen = Buffer.from(script, 'utf16le').toString('base64').length;
  assert.ok(encodedLen < 30_000, `EncodedCommand quá dài (${encodedLen} ký tự)`);

  // Switch model: chỉ focus Antigravity, KHÔNG ghi đè Clipboard và KHÔNG tự dán.
  const switchScript = buildWindowsNotifyScript(
    'Quotacast · ~18.8% quota left',
    'Used ~81.2% · ~18.8% quota left\nSwitch to a lighter model or batch tasks to keep going.',
    { dismissLabel: 'Switch model' },
  );
  assert.match(switchScript, /'Switch model'/);
  assert.match(switchScript, /\[QN\]::Focus/);
  assert.ok(!switchScript.includes('Clipboard]::SetText'));
  assert.ok(!switchScript.includes('SendKeys'));

  const nonWin = await sendWindowsAlert('Title', 'Body', { platform: 'linux' });
  assert.deepEqual(nonWin, { delivered: false, reason: 'non-windows' });
});

test('watch: vòng lặp polling phát hiện dòng mới ghi vào transcript, không crash khi notify lỗi và dừng sạch', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qc-watch-loop-'));
  const store = await mkdtemp(path.join(tmpdir(), 'qc-watch-store-'));
  const baseMs = Date.parse('2026-12-16T03:00:00.000Z');
  try {
    const file = await writeConv(dir, baseMs, 'conv-stream-1', [{
      offsetMin: 0,
      steps: [
        { inTok: 1_000, readTok: 20_000, outTok: 200, toolNames: ['run_command'] },
        { inTok: 1_000, readTok: 21_000, outTok: 200, toolNames: ['run_command'] },
      ],
    }]);

    const lines: string[] = [];
    const notified: { title: string; body: string; dismissLabel?: string; actionPrompt?: string }[] = [];
    const ac = new AbortController();

    const loopPromise = watchAntigravity({
      dir,
      store,
      alert: true,
      intervalMs: 100,
      signal: ac.signal,
      onLine: (line) => lines.push(line),
      notify: async (title, body, dismissLabel, actionPrompt) => {
        notified.push({ title, body, ...(dismissLabel && { dismissLabel }), ...(actionPrompt && { actionPrompt }) });
        throw new Error('simulated notification disabled');
      },
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(notified.length, 0);

    const step3 = JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: new Date(baseMs + 20_000).toISOString(),
      model: 'gemini-4-neon-high',
      input_tokens: 1_000,
      cache_read_tokens: 22_000,
      output_tokens: 200,
      tool_calls: [{ name: 'run_command', args: { cmd: 'npm test' } }],
    });
    await appendFile(file, `${step3}\n`, 'utf8');

    const deadline = Date.now() + 1500;
    while (notified.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 60));
    }
    ac.abort();
    await loopPromise;

    assert.equal(notified.length, 1);
    assert.equal(notified[0]!.title, 'Quotacast · Agent looping');
    assert.equal(notified[0]!.dismissLabel, 'Break loop');
    assert.equal(notified[0]!.actionPrompt, 'Stop repeating the same tool call. State the root cause briefly and propose 1 concrete fix.');
    assert.match(notified[0]!.body, /Press Stop and point to the exact file or error to continue\./);
    assert.ok(!notified[0]!.title.includes('conv-str') && !notified[0]!.body.includes('conv-str'));
    assert.ok(lines.some((l) => l.includes('Quotacast · Agent looping')));
    assert.ok(agStoreFile(store).endsWith('han-muc-antigravity.jsonl'));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});

test('watch: alias theo-doi tồn tại và CLI báo lỗi gọn khi cờ ngưỡng không hợp lệ', () => {
  assert.equal(ALIASES['theo-doi'], 'watch');
  const res1 = spawnSync(process.execPath, [cli, 'theo-doi', '--interval', '100'], { encoding: 'utf8' });
  assert.equal(res1.status, 1);
  assert.match(res1.stderr, /--interval/);

  const res2 = spawnSync(process.execPath, [cli, 'watch', '--max-burn', '0'], { encoding: 'utf8' });
  assert.equal(res2.status, 1);
  assert.match(res2.stderr, /--max-burn/);

  const res3 = spawnSync(process.execPath, [cli, 'watch', '--lang', 'fr'], { encoding: 'utf8' });
  assert.equal(res3.status, 1);
  assert.match(res3.stderr, /--lang/);
});

test('watch: watchAntigravity truyền lang=vi hiển thị đúng tiếng Việt nhưng giữ actionPrompt tiếng Anh', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'qc-watch-vi-'));
  const store = await mkdtemp(path.join(tmpdir(), 'qc-watch-vi-store-'));
  const baseMs = Date.parse('2026-12-16T03:00:00.000Z');
  try {
    await writeConv(dir, baseMs, 'conv-vi-1', [{
      offsetMin: 0,
      steps: [
        { inTok: 1_000, readTok: 20_000, outTok: 200, toolNames: ['run_command'] },
        { inTok: 1_000, readTok: 21_000, outTok: 200, toolNames: ['run_command'] },
        { inTok: 1_000, readTok: 22_000, outTok: 200, toolNames: ['run_command'] },
      ],
    }]);

    const notified: { title: string; body: string; dismissLabel?: string; actionPrompt?: string }[] = [];
    const ac = new AbortController();
    const loop = watchAntigravity({
      dir,
      store,
      alert: true,
      lang: 'vi',
      intervalMs: 100,
      signal: ac.signal,
      onLine: () => {},
      notify: (title, body, dismissLabel, actionPrompt) => {
        notified.push({ title, body, ...(dismissLabel && { dismissLabel }), ...(actionPrompt && { actionPrompt }) });
        ac.abort();
      },
    });
    await loop;

    assert.equal(notified.length, 1);
    assert.equal(notified[0]!.title, 'Quotacast · Bị lặp lệnh');
    assert.equal(notified[0]!.dismissLabel, 'Ngắt vòng lặp');
    assert.match(notified[0]!.body, /Bấm Stop và chỉ rõ file hoặc lỗi cụ thể để xử lý tiếp\./);
    assert.equal(
      notified[0]!.actionPrompt,
      'Stop repeating the same tool call. State the root cause briefly and propose 1 concrete fix.',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(store, { recursive: true, force: true });
  }
});
