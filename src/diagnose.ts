// Chẩn đoán nhiều phiên song song, thủ phạm đốt hạn mức & báo động sau lệnh (100% cục bộ, chỉ đọc).
import { currentAgGroups, type AgQuotaSample } from './antigravity-quota.ts';
import {
  agIntervals,
  agToPercent,
  learnAgConversion,
  modelGroupName,
  type AgConversion,
} from './antigravity-status.ts';
import { median, quantile } from './backtest.ts';
import { isBenchRecord } from './bench.ts';
import type { Config } from './config.ts';
import { startStats, typical } from './forecast.ts';
import { short, table } from './format.ts';
import { thousands, type Lang } from './messages.ts';
import { tokensOf, type Mix } from './percent.ts';
import { digests, type CommandRecord } from './records.ts';
import type { Report } from './types.ts';

export type WindowMode = 'auto' | '5h' | '7d' | 'all';
export type CauseCode = 'bloated_c0' | 'cache_miss' | 'long_run' | 'tool_loop';

export interface DiagnoseOptions {
  window?: WindowMode;
  since?: string;
  until?: string;
  includeBench?: boolean;
}

export interface ConversationDiagnosis {
  id: string;
  shortId: string;
  state: 'active' | 'idle';
  commands: number;
  steps: number;
  toolCalls: number;
  tokens: number;
  estPct: number | null;
  startC0: number;
  peakC0: number;
  maxN: number;
  cacheMisses: number;
  maxToolStreak: number;
  systemErrors: number;
  causes: CauseCode[];
  savedTokens: number;
  savedPct: number | null;
  firstTime: string;
  lastTime: string;
}

export interface DiagnosisResult {
  windowKind: '5h' | '7d' | 'all' | 'custom';
  fellBackFrom5h: boolean;
  fiveHourActive: boolean;
  fromIso: string | null;
  toIso: string | null;
  totalTokens: number;
  totalPct: number | null;
  conversionMethod: AgConversion['method'];
  baselineC0: number;
  capC0: number;
  typicalN: number;
  overlappingPairs: number;
  activeCount: number;
  conversations: ConversationDiagnosis[];
}

export interface ReviewOptions {
  conversationId?: string;
  includeBench?: boolean;
}

export interface CommandReview {
  sessionId: string;
  shortId: string;
  commandId: string;
  tokens: number;
  estPct: number | null;
  medianBurn: number | null;
  p90Burn: number | null;
  ratio: number | null;
  c0: number;
  n: number;
  toolCalls: number;
  cacheMisses: number;
  maxToolStreak: number;
  systemErrors: number;
  baselineC0: number;
  capC0: number;
  savedTokens: number;
  savedPct: number | null;
  causes: CauseCode[];
  abnormal: boolean;
}

const FIVE_HOURS_MS = 5 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;
const ANOMALY_PCT_FLOOR = 3.0;
const ANOMALY_TOKEN_FLOOR = 2_000_000;
const ANOMALY_RATIO = 2.5;
const FALLBACK_C0_THRESHOLD = 200_000;
const FALLBACK_N_THRESHOLD = 20;

const mixOfRecord = (r: CommandRecord): Mix => ({
  read: r.usage.read,
  write: r.usage.write5m + r.usage.write1h,
  input: r.usage.input,
  output: r.usage.output,
});

export function buildConversions(report: Report, samples: AgQuotaSample[]): Map<string, AgConversion> {
  const map = new Map<string, AgConversion>();
  const groups = new Set<string>();
  for (const t of report.timeline) {
    const g = modelGroupName(t.model);
    if (g) groups.add(g);
  }
  for (const s of samples) {
    for (const g of s.groups) if (g.name) groups.add(g.name);
  }
  for (const g of groups) {
    map.set(g, learnAgConversion(agIntervals(samples, report.timeline, g)));
  }
  return map;
}

export function recordPct(r: CommandRecord, convs: Map<string, AgConversion>): number | null {
  const g = modelGroupName(r.model);
  const conv = g ? convs.get(g) : undefined;
  return conv ? agToPercent(conv, mixOfRecord(r)) : null;
}

function baselineMetrics(allReal: CommandRecord[]): { baselineC0: number; capC0: number; typicalN: number } {
  const completed = allReal.filter((r) => !r.interrupted && !r.active);
  let baselineC0 = 20_000;
  if (completed.length >= 3) {
    baselineC0 = startStats(completed).context || 20_000;
  } else if (allReal.length) {
    baselineC0 = Math.min(...allReal.map((r) => r.c0));
  }
  baselineC0 = Math.max(1_000, baselineC0);
  const capC0 = Math.max(3 * baselineC0, 50_000);
  const typicalN = completed.length >= 3 ? typical(completed).n : 6;
  return { baselineC0, capC0, typicalN };
}

function fmtPct(v: number, lang: Lang): string {
  const d = v < 10 ? 1 : v < 100 ? 1 : 0;
  const s = v.toFixed(d);
  return `${lang === 'vi' ? s.replace('.', ',') : s}%`;
}

function fmtTokM(tokens: number, lang: Lang): string {
  if (tokens >= 1_000_000) {
    const s = (tokens / 1_000_000).toFixed(1);
    return lang === 'vi' ? `${s.replace('.', ',')} tr` : `${s}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(Math.round(tokens));
}

function causeLabel(code: CauseCode, lang: Lang): string {
  const vi = lang === 'vi';
  switch (code) {
    case 'bloated_c0': return vi ? 'C₀ phình' : 'bloated C₀';
    case 'cache_miss': return vi ? 'mất cache' : 'cache miss';
    case 'long_run': return vi ? 'nhiều bước' : 'long run';
    case 'tool_loop': return vi ? 'gọi lặp' : 'tool loop';
  }
}

function rankConversionMethod(convs: Map<string, AgConversion>): AgConversion['method'] {
  let best: AgConversion['method'] = 'none';
  for (const c of convs.values()) {
    if (c.method === 'weights') return 'weights';
    if (c.method === 'rough') best = 'rough';
  }
  return best;
}

/**
 * Chẩn đoán nhiều phiên song song & xếp hạng thủ phạm đốt hạn mức trong cửa sổ thời gian.
 * Hoạt động ngay từ phút đầu cài (không có mốc `agy` vẫn báo theo token và ước tính token tiết kiệm).
 */
export function diagnoseHistory(
  report: Report,
  samples: AgQuotaSample[],
  _config: Config,
  now: Date,
  options: DiagnoseOptions = {},
): DiagnosisResult {
  const mode = options.window ?? 'auto';
  const allReal = digests(report)
    .flatMap((d) => d.records)
    .filter((r) => options.includeBench || !isBenchRecord(r))
    .sort((a, b) => a.start.localeCompare(b.start));

  const convs = buildConversions(report, samples);
  const { baselineC0, capC0, typicalN } = baselineMetrics(allReal);

  // Xác định cửa sổ thời gian: ưu tiên --tu/--den, kế đến --window, mặc định 5h tự lùi 7d nếu 5h trống.
  const groups = currentAgGroups(samples, now);
  const active5hReset = groups
    .map((g) => g.fiveHour?.resetsAt)
    .filter((r): r is number => typeof r === 'number' && r * 1000 > now.getTime())
    .sort((a, b) => a - b)[0];
  const fiveHourActive = active5hReset !== undefined;
  const fiveHourTo = fiveHourActive ? active5hReset * 1000 : now.getTime();
  const fiveHourFrom = fiveHourTo - FIVE_HOURS_MS;

  let windowKind: DiagnosisResult['windowKind'] = '5h';
  let fellBackFrom5h = false;
  let fromMs: number | null = null;
  let toMs: number | null = null;

  const filterRange = (lo: number | null, hi: number | null) =>
    allReal.filter((r) => {
      const t = Date.parse(r.end || r.start);
      if (!Number.isFinite(t)) return false;
      if (lo !== null && t < lo) return false;
      if (hi !== null && t > hi) return false;
      return true;
    });

  let scoped: CommandRecord[];
  if (options.since || options.until) {
    windowKind = 'custom';
    fromMs = options.since ? Date.parse(options.since) : null;
    toMs = options.until ? Date.parse(options.until) : null;
    if (fromMs !== null && !Number.isFinite(fromMs)) fromMs = null;
    if (toMs !== null && !Number.isFinite(toMs)) toMs = null;
    scoped = filterRange(fromMs, toMs);
  } else if (mode === 'all') {
    windowKind = 'all';
    scoped = allReal;
  } else if (mode === '7d') {
    windowKind = '7d';
    fromMs = now.getTime() - SEVEN_DAYS_MS;
    toMs = now.getTime();
    scoped = filterRange(fromMs, toMs);
  } else {
    fromMs = fiveHourFrom;
    toMs = fiveHourTo;
    scoped = filterRange(fromMs, toMs);
    if (mode === 'auto' && scoped.length === 0) {
      windowKind = '7d';
      fellBackFrom5h = true;
      fromMs = now.getTime() - SEVEN_DAYS_MS;
      toMs = now.getTime();
      scoped = filterRange(fromMs, toMs);
    }
  }

  // Gom lệnh theo hội thoại.
  const bySession = new Map<string, CommandRecord[]>();
  for (const r of scoped) {
    let list = bySession.get(r.session);
    if (!list) bySession.set(r.session, list = []);
    list.push(r);
  }

  const scopedMisses = report.cacheMisses.filter((m) => {
    const t = Date.parse(m.time);
    if (!Number.isFinite(t)) return false;
    if (fromMs !== null && t < fromMs) return false;
    if (toMs !== null && t > toMs) return false;
    return true;
  });

  const conversations: ConversationDiagnosis[] = [];
  for (const [sessionId, cmds] of bySession) {
    cmds.sort((a, b) => a.start.localeCompare(b.start));
    const sessionMisses = scopedMisses.filter((m) => m.sessionId === sessionId);

    let steps = 0, toolCalls = 0, tokens = 0;
    let peakC0 = 0, maxN = 0, maxToolStreak = 0, systemErrors = 0;
    let pctSum = 0, pctAny = false;
    let excessRead = 0;
    let dominantConv: AgConversion | undefined;

    for (const r of cmds) {
      steps += r.n;
      toolCalls += r.toolCalls;
      tokens += tokensOf(r.usage);
      if (r.c0 > peakC0) peakC0 = r.c0;
      if (r.n > maxN) maxN = r.n;
      if ((r.maxToolStreak ?? 0) > maxToolStreak) maxToolStreak = r.maxToolStreak ?? 0;
      systemErrors += r.systemErrors ?? 0;

      const g = modelGroupName(r.model);
      const conv = g ? convs.get(g) : undefined;
      if (conv && conv.method !== 'none' && !dominantConv) dominantConv = conv;
      const p = recordPct(r, convs);
      if (p !== null) { pctSum += p; pctAny = true; }

      const excessC0 = Math.max(0, r.c0 - capC0);
      excessRead += Math.min(r.usage.read, excessC0 * r.n);
    }

    let excessColdInput = 0;
    let totalMissInput = 0;
    for (const m of sessionMisses) {
      totalMissInput += m.written;
      excessColdInput += Math.min(m.written, Math.max(0, m.expected - capC0));
    }

    const estPct = pctAny ? pctSum : null;
    const savedTokens = Math.min(tokens, excessRead + excessColdInput);
    let savedPct: number | null = null;
    if (dominantConv && dominantConv.method !== 'none') {
      const rawSaved = agToPercent(dominantConv, { read: excessRead, write: 0, input: excessColdInput, output: 0 });
      if (rawSaved !== null) savedPct = estPct !== null ? Math.min(estPct, rawSaved) : rawSaved;
    }

    // Xếp hạng nguyên nhân theo đóng góp thực đo (không đoán từ nội dung).
    const scoredCauses: { code: CauseCode; weight: number }[] = [];
    const bloatShare = savedPct !== null && estPct && estPct > 0
      ? savedPct / estPct
      : (tokens > 0 ? savedTokens / tokens : 0);
    if (peakC0 >= Math.max(5 * baselineC0, 100_000) && bloatShare >= 0.25) {
      scoredCauses.push({ code: 'bloated_c0', weight: bloatShare + 0.5 });
    }

    const missPct = dominantConv && dominantConv.method !== 'none'
      ? agToPercent(dominantConv, { read: 0, write: 0, input: totalMissInput, output: 0 })
      : null;
    const missShare = missPct !== null && estPct && estPct > 0
      ? missPct / estPct
      : (tokens > 0 ? totalMissInput / tokens : 0);
    if (sessionMisses.length > 0 && (missShare >= 0.20 || (sessionMisses.length >= 3 && peakC0 >= capC0))) {
      scoredCauses.push({ code: 'cache_miss', weight: missShare + 0.35 });
    }

    const longBar = Math.max(Math.round(2.5 * typicalN), 15);
    if (maxN >= longBar) {
      scoredCauses.push({ code: 'long_run', weight: Math.min(1, maxN / longBar) * 0.45 });
    }

    if (maxToolStreak >= 4 || systemErrors >= 2) {
      scoredCauses.push({ code: 'tool_loop', weight: 0.4 + Math.min(0.4, (maxToolStreak + systemErrors) * 0.05) });
    }

    scoredCauses.sort((a, b) => b.weight - a.weight);
    const causes = scoredCauses.slice(0, 2).map((c) => c.code);

    const firstTime = cmds[0]!.start;
    const lastTime = cmds.reduce((acc, c) => ((c.end || c.start) > acc ? (c.end || c.start) : acc), cmds[0]!.end || cmds[0]!.start);

    conversations.push({
      id: sessionId,
      shortId: sessionId.slice(0, 8),
      state: cmds.some((c) => c.active) ? 'active' : 'idle',
      commands: cmds.length,
      steps,
      toolCalls,
      tokens,
      estPct,
      startC0: cmds[0]!.c0,
      peakC0,
      maxN,
      cacheMisses: sessionMisses.length,
      maxToolStreak,
      systemErrors,
      causes,
      savedTokens,
      savedPct,
      firstTime,
      lastTime,
    });
  }

  // Đếm các cặp hội thoại chạy song song / chồng lấn thời gian trong cửa sổ.
  let overlappingPairs = 0;
  for (let i = 0; i < conversations.length; i++) {
    for (let j = i + 1; j < conversations.length; j++) {
      const a = conversations[i]!, b = conversations[j]!;
      if (a.firstTime <= b.lastTime && b.firstTime <= a.lastTime) overlappingPairs++;
    }
  }

  conversations.sort((a, b) => (b.estPct ?? -1) - (a.estPct ?? -1) || b.tokens - a.tokens);

  const totalTokens = conversations.reduce((a, c) => a + c.tokens, 0);
  const anyPct = conversations.some((c) => c.estPct !== null);
  const totalPct = anyPct ? conversations.reduce((a, c) => a + (c.estPct ?? 0), 0) : null;

  return {
    windowKind,
    fellBackFrom5h,
    fiveHourActive,
    fromIso: fromMs !== null ? new Date(fromMs).toISOString() : null,
    toIso: toMs !== null ? new Date(toMs).toISOString() : null,
    totalTokens,
    totalPct,
    conversionMethod: rankConversionMethod(convs),
    baselineC0,
    capC0,
    typicalN,
    overlappingPairs,
    activeCount: conversations.filter((c) => c.state === 'active').length,
    conversations,
  };
}

/** Định dạng báo cáo `diagnose` / `benh` gọn gàng, song ngữ en / vi. */
export function formatDiagnosis(res: DiagnosisResult, lang: Lang): string {
  const vi = lang === 'vi';
  const winText = res.windowKind === '5h'
    ? (vi ? 'cửa sổ 5h' : 'current 5h window')
    : res.windowKind === '7d'
      ? (res.fellBackFrom5h
        ? (vi ? '7 ngày gần nhất (cửa sổ 5h chưa có lệnh)' : 'last 7d (no commands in 5h window)')
        : (vi ? '7 ngày gần nhất' : 'last 7d'))
      : res.windowKind === 'all'
        ? (vi ? 'toàn bộ lịch sử' : 'all history')
        : `${res.fromIso?.slice(0, 16) ?? '..'} → ${res.toIso?.slice(0, 16) ?? '..'}`;

  if (!res.conversations.length) {
    return vi
      ? `[quotacast] Chẩn đoán · ${winText}: chưa có lệnh nào trong khoảng thời gian này.`
      : `[quotacast] Diagnostics · ${winText}: no commands found in this window.`;
  }

  const pairWord = res.overlappingPairs === 1 ? 'pair' : 'pairs';
  const head = vi
    ? `[quotacast] Chẩn đoán · ${winText} · ${res.conversations.length} hội thoại (${res.overlappingPairs} cặp song song, ${res.activeCount} đang chạy)`
    : `[quotacast] Diagnostics · ${winText} · ${res.conversations.length} conversations (${res.overlappingPairs} overlapping ${pairWord}, ${res.activeCount} active)`;

  const methodTag = res.conversionMethod === 'weights'
    ? 'weights'
    : res.conversionMethod === 'rough'
      ? (vi ? 'thô' : 'rough')
      : (vi ? 'chỉ token' : 'tokens only');

  const totalLine = res.totalPct !== null
    ? (vi
      ? `Tổng: ${fmtTokM(res.totalTokens, lang)} token (~${fmtPct(res.totalPct, lang)} hạn mức 5h, ${methodTag}) · nền C₀ đầu phiên: ${thousands(res.baselineC0)} · mốc tách phiên: ≤ ${thousands(res.capC0)}`
      : `Total: ${fmtTokM(res.totalTokens, lang)} tokens (~${fmtPct(res.totalPct, lang)} of 5h quota, ${methodTag}) · baseline start C₀: ${thousands(res.baselineC0)} · split cap: ≤ ${thousands(res.capC0)}`)
    : (vi
      ? `Tổng: ${fmtTokM(res.totalTokens, lang)} token (${methodTag}) · nền C₀ đầu phiên: ${thousands(res.baselineC0)} · mốc tách phiên: ≤ ${thousands(res.capC0)}`
      : `Total: ${fmtTokM(res.totalTokens, lang)} tokens (${methodTag}) · baseline start C₀: ${thousands(res.baselineC0)} · split cap: ≤ ${thousands(res.capC0)}`);

  const usePct = res.totalPct !== null;
  const headers = vi
    ? ['Hội thoại', 'Trạng thái', 'Lệnh', 'Bước', 'C₀ đỉnh', 'Mất cache', usePct ? 'Ước % 5h' : 'Token', 'Nguyên nhân', 'Tiết kiệm']
    : ['Conv', 'State', 'Cmds', 'Steps', 'Peak C₀', 'Miss', usePct ? 'Est. 5h' : 'Tokens', 'Cause', 'Est. save'];

  const rows = res.conversations.map((c) => {
    const stateText = c.state === 'active' ? (vi ? 'đang chạy' : 'active') : (vi ? 'nghỉ' : 'idle');
    const burnText = usePct && c.estPct !== null ? fmtPct(c.estPct, lang) : short(c.tokens);
    const causeText = c.causes.length ? c.causes.map((x) => causeLabel(x, lang)).join(' + ') : (vi ? 'ổn định' : 'ok');
    let saveText = '–';
    if (c.savedTokens > 0) {
      if (usePct && c.savedPct !== null && c.savedPct >= 0.1) {
        saveText = `~${fmtPct(c.savedPct, lang)}`;
      } else if (!usePct && c.tokens > 0 && c.savedTokens / c.tokens >= 0.05) {
        const pctTok = Math.round((c.savedTokens / c.tokens) * 100);
        saveText = `~${fmtTokM(c.savedTokens, lang)} (-${pctTok}%)`;
      }
    }
    return [
      c.shortId,
      stateText,
      String(c.commands),
      String(c.steps),
      thousands(c.peakC0),
      String(c.cacheMisses),
      burnText,
      causeText,
      saveText,
    ];
  });

  const tips: string[] = [];
  const capText = thousands(res.capC0);
  const top = res.conversations[0];
  if (top && top.causes.length) {
    const mult = Math.round(top.peakC0 / Math.max(1, res.baselineC0));
    if (top.causes.includes('bloated_c0') && top.savedTokens > 0) {
      const saveStr = usePct && top.savedPct !== null && top.savedPct >= 0.1
        ? `~${fmtPct(top.savedPct, lang)} (~${fmtTokM(top.savedTokens, lang)} ${vi ? 'token' : 'tokens'})`
        : `~${fmtTokM(top.savedTokens, lang)} ${vi ? 'token' : 'tokens'}`;
      const missWord = top.cacheMisses === 1 ? 'cache miss' : 'cache misses';
      tips.push(vi
        ? `- ${top.shortId}: C₀ lên tới ${thousands(top.peakC0)} (gấp ${mult}× nền) với ${top.cacheMisses} lần mất cache. Tách hội thoại sớm hơn (nếu giữ C₀ ≤ ${capText}) tiết kiệm ước tính ${saveStr}.`
        : `- ${top.shortId}: C₀ reached ${thousands(top.peakC0)} (${mult}× baseline) with ${top.cacheMisses} ${missWord}. Splitting earlier (if kept ≤ ${capText}) saves ~${saveStr.replace(/^~/, '')}.`);
    } else if (top.causes.includes('tool_loop')) {
      tips.push(vi
        ? `- ${top.shortId}: phát hiện chuỗi gọi lặp công cụ (${top.maxToolStreak} bước liên tiếp, ${top.systemErrors} lỗi hệ thống). Nên thu gọn phạm vi lệnh hoặc kiểm tra lỗi trước khi chạy tiếp.`
        : `- ${top.shortId}: detected repeated tool loop (${top.maxToolStreak} consecutive steps, ${top.systemErrors} system errors). Narrow the task scope or fix the underlying error before retrying.`);
    } else if (top.causes.includes('long_run')) {
      tips.push(vi
        ? `- ${top.shortId}: có lệnh kéo dài tới ${top.maxN} bước. Chia nhỏ việc thành nhiều lệnh ngắn giúp dễ kiểm soát hạn mức hơn.`
        : `- ${top.shortId}: command reached ${top.maxN} steps. Breaking large work into smaller tasks keeps quota spend predictable.`);
    }
  }
  if (res.overlappingPairs > 0) {
    tips.push(vi
      ? `- Phát hiện ${res.overlappingPairs} cặp hội thoại chạy song song/xen kẽ trong cửa sổ này — giữ nhiều phiên nặng cùng lúc dễ gây mất cache và đội chi phí input.`
      : `- ${res.overlappingPairs} overlapping conversation ${pairWord} detected in this window — keeping multiple heavy sessions open increases cache-miss risk.`);
  }

  const out = [head, totalLine, '', table(headers, rows, 2)];
  if (tips.length) {
    out.push('', vi ? 'Gợi ý:' : 'Tips:', ...tips.slice(0, 2));
  }
  return out.join('\n');
}

/**
 * Kiểm tra lệnh vừa hoàn thành gần nhất để báo động khi đốt bất thường + gợi ý hành động.
 * Ngưỡng chống phiền: >= max(2.5 × p50, p90) kết hợp sàn >= 3.0% (hoặc >= 2M token nếu chưa có mốc agy);
 * khi chưa đủ 5 lệnh lịch sử thì fallback sang C₀ >= 200k hoặc N >= 20 bước.
 */
export function reviewLastCommand(
  report: Report,
  samples: AgQuotaSample[],
  _config: Config,
  _now: Date,
  options: ReviewOptions = {},
): CommandReview | null {
  const allReal = digests(report)
    .flatMap((d) => d.records)
    .filter((r) => options.includeBench || !isBenchRecord(r));
  const completed = allReal
    .filter((r) => !r.active && !r.interrupted)
    .sort((a, b) => (a.end || a.start).localeCompare(b.end || b.start));
  if (!completed.length) return null;

  const target = options.conversationId
    ? [...completed].reverse().find((r) => r.session === options.conversationId)
    : completed[completed.length - 1];
  if (!target) return null;

  const convs = buildConversions(report, samples);
  const { baselineC0, capC0, typicalN } = baselineMetrics(allReal);

  const g = modelGroupName(target.model);
  const conv = g ? convs.get(g) : undefined;
  const tokens = tokensOf(target.usage);
  const estPct = recordPct(target, convs);

  const peers = completed.filter((r) => r.id !== target.id && (!g || modelGroupName(r.model) === g));
  const peerValues = (estPct !== null
    ? peers.map((r) => recordPct(r, convs)).filter((v): v is number => v !== null && v > 0)
    : peers.map((r) => tokensOf(r.usage)).filter((v) => v > 0));

  let medianBurn: number | null = null;
  let p90Burn: number | null = null;
  let ratio: number | null = null;
  let abnormal = false;

  const burn = estPct ?? tokens;
  const floor = estPct !== null ? ANOMALY_PCT_FLOOR : ANOMALY_TOKEN_FLOOR;

  if (peerValues.length >= 5) {
    medianBurn = median(peerValues);
    p90Burn = quantile(peerValues, 0.9);
    ratio = medianBurn > 0 ? burn / medianBurn : null;
    abnormal = burn >= floor && burn >= Math.max(ANOMALY_RATIO * medianBurn, p90Burn);
  } else {
    abnormal = target.c0 >= FALLBACK_C0_THRESHOLD || target.n >= FALLBACK_N_THRESHOLD;
  }

  const cmdMisses = report.cacheMisses.filter(
    (m) => m.sessionId === target.session && m.time >= target.start && m.time <= (target.end || target.start),
  );
  const excessRead = Math.min(target.usage.read, Math.max(0, target.c0 - capC0) * target.n);
  const excessColdInput = cmdMisses.reduce((a, m) => a + Math.min(m.written, Math.max(0, m.expected - capC0)), 0);
  const savedTokens = Math.min(tokens, excessRead + excessColdInput);
  let savedPct: number | null = null;
  if (conv && conv.method !== 'none') {
    const rawSaved = agToPercent(conv, { read: excessRead, write: 0, input: excessColdInput, output: 0 });
    if (rawSaved !== null) savedPct = estPct !== null ? Math.min(estPct, rawSaved) : rawSaved;
  }

  const causes: CauseCode[] = [];
  if (target.c0 >= Math.max(5 * baselineC0, 100_000)) causes.push('bloated_c0');
  if (cmdMisses.length > 0) causes.push('cache_miss');
  if (target.n >= Math.max(Math.round(2.5 * typicalN), 15)) causes.push('long_run');
  if ((target.maxToolStreak ?? 0) >= 4 || (target.systemErrors ?? 0) >= 2) causes.push('tool_loop');

  return {
    sessionId: target.session,
    shortId: target.session.slice(0, 8),
    commandId: target.id,
    tokens,
    estPct,
    medianBurn,
    p90Burn,
    ratio,
    c0: target.c0,
    n: target.n,
    toolCalls: target.toolCalls,
    cacheMisses: cmdMisses.length,
    maxToolStreak: target.maxToolStreak ?? 0,
    systemErrors: target.systemErrors ?? 0,
    baselineC0,
    capC0,
    savedTokens,
    savedPct,
    causes: causes.slice(0, 2),
    abnormal,
  };
}

/**
 * In đúng 1 dòng cảnh báo + gợi ý sau lệnh (song ngữ en / vi).
 * Khi `onlyIfAbnormal = true` (dùng cho `statusline --tip` / `log-quota --tip`): trả về `null` nếu lệnh bình thường.
 */
export function formatReviewLine(
  review: CommandReview | null,
  lang: Lang,
  options: { onlyIfAbnormal?: boolean } = {},
): string | null {
  const vi = lang === 'vi';
  if (!review) {
    if (options.onlyIfAbnormal) return null;
    return vi
      ? '[quotacast] Chưa có lệnh hoàn chỉnh nào để kiểm tra.'
      : '[quotacast] No completed commands to review yet.';
  }

  const burnStr = review.estPct !== null
    ? `~${fmtPct(review.estPct, lang)}`
    : `~${fmtTokM(review.tokens, lang)} ${vi ? 'token' : 'tokens'}`;

  if (!review.abnormal) {
    if (options.onlyIfAbnormal) return null;
    const stepWord = review.n === 1 ? 'step' : 'steps';
    return vi
      ? `[quotacast] Lệnh vừa xong (${review.shortId}): ${burnStr} (bình thường · C₀ ${thousands(review.c0)}, ${review.n} bước).`
      : `[quotacast] Last task (${review.shortId}): ${burnStr} (normal · C₀ ${thousands(review.c0)}, ${review.n} ${stepWord}).`;
  }

  const ratioStr = review.ratio !== null && review.ratio >= 1.5
    ? (vi
      ? ` (gấp ${review.ratio.toFixed(1).replace('.', ',')}× mức giữa)`
      : ` (${review.ratio.toFixed(1)}× median)`)
    : '';

  const detailCause = (code: CauseCode): string => {
    switch (code) {
      case 'bloated_c0': return vi ? `C₀ phình (${thousands(review.c0)})` : `bloated C₀ (${thousands(review.c0)})`;
      case 'cache_miss': return vi ? `mất cache (${review.cacheMisses})` : `cache miss (${review.cacheMisses})`;
      case 'long_run': return vi ? `nhiều bước (${review.n} bước)` : `long run (${review.n} steps)`;
      case 'tool_loop': return vi ? `gọi lặp (${review.maxToolStreak} bước)` : `tool loop (${review.maxToolStreak} steps)`;
    }
  };
  const causeText = review.causes.length
    ? review.causes.map(detailCause).join(' + ')
    : (vi ? `C₀ ${thousands(review.c0)}, ${review.n} bước` : `C₀ ${thousands(review.c0)}, ${review.n} steps`);

  const capText = thousands(review.capC0);
  let tip: string;
  if (review.causes.includes('bloated_c0') && review.savedTokens > 0) {
    const saveStr = review.savedPct !== null && review.savedPct >= 0.1
      ? `~${fmtPct(review.savedPct, lang)}`
      : `~${fmtTokM(review.savedTokens, lang)} ${vi ? 'token' : 'tokens'}`;
    tip = vi
      ? `mở hội thoại mới (tiết kiệm ${saveStr} nếu giữ C₀ ≤ ${capText})`
      : `start a new conversation (${saveStr} saved if kept ≤ ${capText})`;
  } else if (review.causes.includes('tool_loop')) {
    tip = vi
      ? 'kiểm tra nguyên nhân lặp công cụ trước khi chạy lại'
      : 'inspect the repeated tool loop before retrying';
  } else if (review.causes.includes('cache_miss')) {
    tip = vi
      ? 'tránh nghỉ quá lâu giữa phiên nặng để giữ cache ấm'
      : 'avoid long idle gaps in heavy sessions to keep cache warm';
  } else {
    tip = vi
      ? 'chia nhỏ yêu cầu thành các bước ngắn hơn'
      : 'split large requests into smaller tasks';
  }

  return vi
    ? `[quotacast] ⚠ Lệnh vừa xong (${review.shortId}) tiêu ${burnStr}${ratioStr} — ${causeText}. Gợi ý: ${tip}.`
    : `[quotacast] ⚠ Last task (${review.shortId}) burned ${burnStr}${ratioStr} — ${causeText}. Tip: ${tip}.`;
}
