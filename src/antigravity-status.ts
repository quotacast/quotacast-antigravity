// Quy đổi token → % hạn mức 5 giờ và thanh trạng thái 1 dòng cho Antigravity.
// 100% cục bộ, không gọi mạng; tái sử dụng trực tiếp lõi forecast.ts, alerts.ts,
// variables.ts, signals.ts, percent.ts, backtest.ts, records.ts và messages.ts.
import { bigCommand, isBloated } from './alerts.ts';
import { currentAgGroups, type AgQuotaSample } from './antigravity-quota.ts';
import { quantile, score, type Score } from './backtest.ts';
import { isBenchRecord } from './bench.ts';
import { DEFAULTS, type Config } from './config.ts';
import {
  groupOf,
  MIN_ALL,
  MIN_ANY,
  running,
  startStats,
  tuning,
  typical,
  WIDE,
  widening,
  type Forecast,
  type Widening,
} from './forecast.ts';
import { table } from './format.ts';
import { approx, percentSpan, percentText, text, toneOf, type Lang } from './messages.ts';
import { emptyMix, KINDS, MIN_WEIGHTS, nonNegativeFit, type Mix } from './percent.ts';
import { digests, type CommandRecord } from './records.ts';
import { languageOf } from './signals.ts';
import type { Report, Step, TimelineTurn } from './types.ts';
import { PROVEN, queryNow, type Signal } from './variables.ts';

export type Level = 'normal' | 'warn' | 'alert';

const SLACK_MS = 30_000;
const RESET_JITTER_SEC = 120;
const MIN_RISE = 1e-6;
const STALE_MS = 6 * 60 * 60 * 1000;
const AT_STEP = 3;

/** Ánh xạ tên mô hình trong transcript.jsonl sang tên nhóm hạn mức trong `agy usage --json`. */
export function modelGroupName(model: string): string {
  if (/^(?:gemini|orchestrator)\b/i.test(model)) return 'Gemini Models';
  if (/^(?:claude|gpt|o[134]|chatgpt)\b/i.test(model)) return 'Claude and GPT models';
  return '';
}

/** Tên nhóm ngắn gọn cho thanh trạng thái 1 dòng. */
export function shortGroupName(groupName: string): string {
  if (groupName === 'Gemini Models') return 'Gemini';
  if (groupName === 'Claude and GPT models') return 'Claude/GPT';
  return groupName;
}

export interface AgInterval {
  resetsAt: number;
  from: number;
  to: number;
  /** Mức tăng % hạn mức 5 giờ (giữ nguyên độ chính xác số thực từ remaining_fraction). */
  rise: number;
  /** 4 loại token giữ riêng (không quy đổi qua USD để chạy được cả với mô hình chưa có giá). */
  mix: Mix;
  tokens: number;
  /** % tăng mà không có lượt chạy cục bộ nào thuộc nhóm mô hình này trong khoảng. */
  external: boolean;
  /** Dùng được để học quy đổi token → %. */
  clean: boolean;
}

export type AgConversion =
  | { method: 'weights'; points: number; weights: Mix }
  | { method: 'rough'; points: number; perMillionTokens: number }
  | { method: 'none'; points: number };

export interface AgStatusOptions {
  /** Mã hội thoại hiện tại (từ hook `conversationId` hoặc `--conversation`). */
  conversationId?: string;
  /** Lời giao việc hiện tại (chỉ đọc trong bộ nhớ để trích mã `lang` qua `languageOf`). */
  prompt?: string;
  /** % hạn mức 5 giờ hiện tại của nhóm (dùng cho `queryNow`). */
  quotaUsed?: number;
  /** Bật true nếu muốn tính gộp cả dữ liệu bài test (mặc định loại bỏ). */
  includeBench?: boolean;
}

export interface AgForecast {
  status: 'ok' | 'thin';
  lo: number;
  hi: number;
  min: number;
  /** Ngữ cảnh nền C₀ đã dùng để dự báo. */
  c0: number;
  cold: boolean;
  /** Hệ số nới bất đối xứng `{ lo, hi }` từ `widening(ratios)`. */
  widening: Widening;
  /** Tín hiệu đã thu hẹp nhóm (ví dụ `['lang']`). */
  signals: Signal[];
  conversion: AgConversion;
  /** Số lệnh trong nhóm dùng để dự báo. */
  commands: number;
}

export interface AgRunningForecast {
  status: 'ok' | 'thin';
  lo: number;
  hi: number;
  /** Phần đã tiêu thật của lệnh đang chạy (% hạn mức 5 giờ). */
  spent: number;
  /** Số bước đã chạy (`>= 2`). */
  step: number;
  /** Đang phình vượt cận trên ban đầu tối thiểu `config.phinh_diem` điểm %. */
  bloated: boolean;
  /** Dự báo ban đầu trước khi chạy (nếu có). */
  before: AgForecast | null;
  conversion: AgConversion;
}

const mixTokens = (m: Mix) => m.read + m.write + m.input + m.output;

const recordMix = (r: CommandRecord): Mix => ({
  read: r.usage.read,
  write: r.usage.write5m + r.usage.write1h,
  input: r.usage.input,
  output: r.usage.output,
});

/**
 * Ghép các cặp mốc % liên tiếp trong CÙNG cửa sổ 5 giờ của một nhóm mô hình với
 * các lượt token phát sinh trong `transcript.jsonl` nằm giữa hai mốc thời gian đó.
 */
export function agIntervals(samples: AgQuotaSample[], turns: TimelineTurn[], groupName: string): AgInterval[] {
  const points: { at: number; used: number; resetsAt: number }[] = [];
  for (const s of samples) {
    if (s.bench) continue;
    const at = Date.parse(s.time);
    if (!Number.isFinite(at)) continue;
    const b = s.groups.find((g) => g.name === groupName)?.fiveHour;
    if (!b || b.resetsAt === undefined) continue;
    points.push({ at, used: b.used, resetsAt: b.resetsAt });
  }
  if (points.length < 2) return [];

  // Gom các mốc thuộc cùng cửa sổ 5h (chịu sai lệch nhẹ <= 120 giây của reset_time).
  points.sort((a, b) => a.resetsAt - b.resetsAt || a.at - b.at);
  const windows: { resetsAt: number; list: typeof points }[] = [];
  for (const p of points) {
    const last = windows[windows.length - 1];
    if (last && Math.abs(p.resetsAt - last.resetsAt) <= RESET_JITTER_SEC) {
      last.list.push(p);
    } else {
      windows.push({ resetsAt: p.resetsAt, list: [p] });
    }
  }

  const groupTurns = turns
    .filter((t) => modelGroupName(t.model) === groupName)
    .map((t) => ({ t, at: Date.parse(t.time) }))
    .filter((x) => Number.isFinite(x.at))
    .sort((a, b) => a.at - b.at);

  const result: AgInterval[] = [];
  for (const w of windows) {
    const list = w.list.sort((a, b) => a.at - b.at);
    let prev = list[0]!;
    for (let i = 1; i < list.length; i++) {
      const curr = list[i]!;
      if (curr.at <= prev.at) continue;
      const rise = curr.used - prev.used;
      if (rise <= MIN_RISE) {
        if (curr.used > prev.used) prev = curr;
        continue;
      }
      const inside = groupTurns.filter((x) => x.at > prev.at && x.at <= curr.at);
      const external = !groupTurns.some((x) => x.at > prev.at - SLACK_MS && x.at <= curr.at);
      const mix = emptyMix();
      for (const { t } of inside) {
        mix.read += t.usage.read;
        mix.write += t.usage.write5m + t.usage.write1h;
        mix.input += t.usage.input;
        mix.output += t.usage.output;
      }
      const tokens = mixTokens(mix);
      result.push({
        resetsAt: w.resetsAt,
        from: prev.at,
        to: curr.at,
        rise,
        mix,
        tokens,
        external,
        clean: !external && tokens > 0,
      });
      prev = curr;
    }
  }
  return result.sort((a, b) => a.from - b.from);
}

/**
 * Học quy đổi token → % hạn mức 5 giờ:
 * - 0 khoảng sạch: `none` (không tự đoán).
 * - 1..29 khoảng sạch: `rough` (nhờ `remaining_fraction` là số thực chính xác cao).
 * - ≥ 30 khoảng sạch: `weights` (hồi quy không âm `nonNegativeFit` cho riêng 4 loại token).
 */
export function learnAgConversion(list: AgInterval[]): AgConversion {
  const clean = list.filter((i) => i.clean && i.tokens > 0 && i.rise > MIN_RISE);
  if (clean.length >= MIN_WEIGHTS) {
    const w = nonNegativeFit(
      clean.map((i) => KINDS.map((k) => i.mix[k] / 1e6)),
      clean.map((i) => i.rise),
    );
    if (w.some((v) => v > 0)) {
      return {
        method: 'weights',
        points: clean.length,
        weights: { read: w[0]!, write: w[1]!, input: w[2]!, output: w[3]! },
      };
    }
  }
  const totalTokens = clean.reduce((a, i) => a + i.tokens, 0);
  const totalRise = clean.reduce((a, i) => a + i.rise, 0);
  if (clean.length >= 1 && totalTokens > 0 && totalRise > MIN_RISE) {
    return { method: 'rough', points: clean.length, perMillionTokens: totalRise / (totalTokens / 1e6) };
  }
  return { method: 'none', points: clean.length };
}

export function agToPercent(c: AgConversion, mix: Mix): number | null {
  if (c.method === 'weights') return KINDS.reduce((a, k) => a + (c.weights[k] * mix[k]) / 1e6, 0);
  if (c.method === 'rough') return (c.perMillionTokens * mixTokens(mix)) / 1e6;
  return null;
}

/** Công thức mục 1 (docs/phuong-phap.md) viết theo 4 loại token riêng cho Antigravity. */
function formulaMix(c0: number, shared: number, cold: boolean, n: number, delta: number, o: number): Mix {
  const rewritten = cold ? Math.max(0, c0 - shared) : 0;
  const totalContext = c0 * n + (delta * n * (n - 1)) / 2;
  return {
    read: Math.max(0, totalContext - rewritten),
    write: 0,
    input: n * delta + rewritten,
    output: n * o,
  };
}

function insertSorted(sorted: number[], v: number) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < v) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, v);
}
const middleOf = (s: number[]) => (s.length ? (s[(s.length - 1) >> 1]! + s[s.length >> 1]!) / 2 : 0);

/**
 * Độ phân tán không nhìn trước tương lai (đồng bộ với `errorRatios` của `forecast.ts`):
 * mỗi lệnh cũ so với công thức dùng mức giữa của các lệnh đứng TRƯỚC nó trong nhóm.
 */
function agErrorRatios(list: CommandRecord[], shared: number, conversion: AgConversion): number[] {
  const sorted = [...list].sort((a, b) => a.start.localeCompare(b.start));
  const ns: number[] = [], deltas: number[] = [], os: number[] = [], ratios: number[] = [];
  for (const p of sorted) {
    if (ns.length >= MIN_ANY) {
      const f = agToPercent(
        conversion,
        formulaMix(p.c0, Math.min(shared, p.c0), p.cold, middleOf(ns), Math.max(0, middleOf(deltas)), middleOf(os)),
      );
      const actual = agToPercent(conversion, recordMix(p));
      if (f !== null && f > 0 && actual !== null && actual > 0) ratios.push(actual / f);
    }
    insertSorted(ns, p.n);
    insertSorted(os, p.o);
    if (p.delta !== null) insertSorted(deltas, p.delta);
  }
  return ratios;
}

type InternalAgOptions = AgStatusOptions & { langOverride?: 'vi' | 'en' };

function forecastAgFromPast(
  past: CommandRecord[],
  conversion: AgConversion,
  now: Date,
  minGroup = 20,
  options: InternalAgOptions = {},
): AgForecast | null {
  if (conversion.method === 'none' || !past.length) return null;

  const stats = startStats(past);
  let own: CommandRecord[];
  if (options.conversationId) {
    own = past.filter((r) => r.session === options.conversationId);
  } else {
    const latest = past.reduce<CommandRecord>((a, b) => (b.lastStep > a.lastStep ? b : a), past[0]!);
    own = past.filter((r) => r.session === latest.session);
  }
  const last = own[own.length - 1];
  const c0 = last ? last.endContext : stats.context;
  if (!(c0 > 0)) return null;
  const cold = !last || !Number.isFinite(Date.parse(last.lastStep)) || now.getTime() - Date.parse(last.lastStep) > last.ttlMs;
  const shared = Math.min(stats.read, c0);

  const lang = options.prompt ? languageOf(options.prompt) : options.langOverride;
  const query = queryNow(own, now.toISOString(), {
    ...(lang && { lang }),
    ...(options.quotaUsed !== undefined && { quota: options.quotaUsed }),
  });
  const group = groupOf(past, undefined, minGroup, query, PROVEN);
  if (!group.list.length) return null;

  const t = typical(group.list);
  const minPct = agToPercent(conversion, formulaMix(c0, shared, cold, 1, 0, 0));
  const centerPct = agToPercent(conversion, formulaMix(c0, shared, cold, t.n, t.delta, t.o));
  if (minPct === null || centerPct === null || !(centerPct > 0)) return null;

  const ratios = agErrorRatios(group.list, stats.read, conversion);
  const thin = past.length < MIN_ALL || ratios.length < minGroup - MIN_ANY;
  let loR = ratios.length ? quantile(ratios, 0.1) : WIDE.lo;
  let hiR = ratios.length ? quantile(ratios, 0.9) : WIDE.hi;
  if (thin) {
    loR = Math.min(loR || WIDE.lo, WIDE.lo);
    hiR = Math.max(hiR || WIDE.hi, WIDE.hi);
  }
  const k = thin || !tuning.calibrate ? { lo: 1, hi: 1 } : widening(ratios);
  loR /= k.lo;
  hiR *= k.hi;

  const lo = Math.max(minPct, centerPct * loR);
  const hi = Math.max(lo, centerPct * hiR);
  return {
    status: thin ? 'thin' : 'ok',
    lo,
    hi,
    min: minPct,
    c0,
    cold,
    widening: k,
    signals: group.signals,
    conversion,
    commands: group.list.length,
  };
}

/**
 * Dự báo khoảng % hạn mức 5 giờ của lệnh kế tiếp cho một nhóm mô hình Antigravity.
 * Đồng bộ hoàn toàn với `hooks.ts` + `forecast.ts`:
 * - Khi có `conversationId`: lấy `C₀` từ đúng hội thoại đó; hội thoại mới dùng `startStats` (không lấy của hội thoại khác).
 * - Khi không có `conversationId`: fallback lấy hội thoại mới nhất trong nhóm.
 * - Khi có `prompt`: rút `lang` qua `languageOf` → `queryNow` → `groupOf(..., PROVEN)`.
 * - Áp dụng `agErrorRatios` + `WIDE` + `widening(ratios)` đúng như `forecast.ts`.
 */
export function forecastAgNext(
  report: Report,
  groupName: string,
  conversion: AgConversion,
  now: Date,
  minGroup = 20,
  options: AgStatusOptions = {},
): AgForecast | null {
  if (conversion.method === 'none') return null;
  const past = digests(report)
    .flatMap((d) => d.records)
    .filter((r) => modelGroupName(r.model) === groupName && !r.interrupted && !r.active && (options.includeBench || !isBenchRecord(r)))
    .sort((a, b) => a.start.localeCompare(b.start));
  return forecastAgFromPast(past, conversion, now, minGroup, options);
}

/**
 * Nhịp 2 cho Antigravity (từ bước 2): tái sử dụng trực tiếp lõi `running()` (`src/forecast.ts`)
 * và ngưỡng báo phình `isBloated()` (`src/alerts.ts`) — không sao chép công thức riêng.
 */
export function forecastAgRunning(
  past: CommandRecord[],
  before: AgForecast | null,
  steps: Step[],
  conversion: AgConversion,
  config: Config,
  minGroup = 20,
): AgRunningForecast | null {
  if (conversion.method === 'none' || steps.length < 2) return null;
  const beforeStub: Forecast | null = before
    ? {
      status: before.status,
      min: { usd: before.min, mix: emptyMix() },
      lo: { usd: before.lo, mix: emptyMix() },
      hi: { usd: before.hi, mix: emptyMix() },
      start: { c0: before.c0, shared: 0, cold: before.cold, newSession: false, model: steps[0]!.model, ttlMs: 3_600_000 },
      group: { used: 'all', typeCount: 0, signals: before.signals, count: before.commands },
      n: 0,
    }
    : null;
  const run = running(past, beforeStub, steps, 0, undefined, minGroup, { tokenOnly: true });
  if (!run?.lo || !run.hi) return null;
  const spent = agToPercent(conversion, run.min.mix);
  const lo = agToPercent(conversion, run.lo.mix);
  const hi = agToPercent(conversion, run.hi.mix);
  if (spent === null || lo === null || hi === null) return null;
  const bloated = beforeStub
    ? isBloated(config, { method: 'rough', points: conversion.points, perUSD: 1 }, beforeStub, { usd: spent, mix: emptyMix() })
    : false;
  return {
    status: run.status === 'ok' ? 'ok' : 'thin',
    lo: Math.max(spent, lo),
    hi: Math.max(spent, lo, hi),
    spent,
    step: run.step ?? steps.length,
    bloated,
    before,
    conversion,
  };
}

function formatPct(v: number, lang: Lang): string {
  const clamped = Math.max(0, Math.min(100, v));
  let rounded: number;
  if (clamped === 0 || clamped === 100) rounded = clamped;
  else if (clamped < 0.1) rounded = Math.round(clamped * 100) / 100;
  else rounded = Math.round(clamped * 10) / 10;
  const text = String(rounded);
  return `${lang === 'vi' ? text.replace('.', ',') : text}%`;
}

function afterSpan(lang: Lang, left: number, lo: number, hi: number): string {
  const val = (v: number) => {
    if (v <= 0) return '0';
    if (v < 0.1) return lang === 'vi' ? 'dưới 0,1' : 'under 0.1';
    const d = v < 10 ? 1 : 0;
    const s = v.toFixed(d);
    return lang === 'vi' ? s.replace('.', ',') : s;
  };
  const a = val(left - hi);
  const b = val(left - lo);
  return `${a === b ? a : `${a}–${b}`}%`;
}

/** Dấu trung thực khớp `marksOf` của `src/statusline.ts`. */
function agMarksOf(lang: Lang, fc: Pick<AgForecast, 'status' | 'conversion'>, step?: number): string {
  const vi = lang === 'vi';
  const marks = [
    step && `${vi ? 'bước' : 'step'} ${step}`,
    fc.status !== 'ok' && (vi ? 'ít dữ liệu' : 'little data'),
    fc.conversion.method === 'rough' && (vi ? 'thô' : 'rough'),
  ].filter(Boolean).join(', ');
  return marks ? ` (${marks})` : '';
}

const localClock = (resetsAt: number) => new Date(resetsAt * 1000).toLocaleString('sv-SE').slice(11, 16);
const PIPE_HINT = 'agy usage --json | node src/cli.ts log-quota';

const LEVEL_RANK: Record<Level, number> = { normal: 0, warn: 1, alert: 2 };

export interface AgStatusResult {
  line: string;
  level: Level;
  warn: boolean;
  bloated: boolean;
  bloatMessage?: string;
}

/**
 * Thanh trạng thái 1 dòng cho Antigravity, đồng bộ chuẩn `statusline.ts` + `alerts.ts`:
 * - Ẩn nhóm đang ở 0% (nếu tất cả đều 0% thì hiện 1 dòng gọn).
 * - Đang chờ (Nhịp 1): `Gemini: [⚠ ]5h X% (resets HH:MM) · week Y% · [⚠ ]next ~a–b% · left after ~c–d%[ (little data, rough)]`
 * - Đang chạy từ bước 2 (Nhịp 2): `Gemini: [⚠ ]5h X% (resets HH:MM) · week Y% · [⚠ ]task ~a–b% (step k[, little data][, rough])[ ⚠ growing]`
 * - Chưa đủ mốc: `Gemini: [⚠ ]5h X% (resets HH:MM) · week Y% · (need more % samples to forecast next task)`
 * - Ngưỡng khớp `config.ts` & `alerts.ts`: pin yếu `left <= 20%` (`warn`) / `left <= 10%` (`alert`);
 *   lệnh lớn nghiêm ngặt `hi > 0.25 * left` (`warn`) / `hi > left` (`alert`); phình `spent - before.hi >= phinh_diem` (`warn`).
 * - Đặt `⚠` sát từng mục bị cảnh báo (`⚠ 5h ...`, `⚠ next ...`, `⚠ task ...`, `⚠ growing`).
 */
export function agStatusLineFull(
  samples: AgQuotaSample[],
  report: Report | null,
  config: Config,
  now: Date,
  options: AgStatusOptions = {},
): AgStatusResult {
  const lang = config.ngon_ngu;
  const vi = lang === 'vi';
  const groups = currentAgGroups(samples, now);
  const hasLive = groups.some((g) => g.fiveHour || g.weekly);
  if (!samples.length || !hasLive) {
    return {
      line: vi
        ? `Antigravity: chưa có số hạn mức (pipe: ${PIPE_HINT})`
        : `Antigravity: no quota data yet (pipe: ${PIPE_HINT})`,
      level: 'normal',
      warn: false,
      bloated: false,
    };
  }

  const active = groups.filter((g) => (g.fiveHour?.used ?? 0) > 0 || (g.weekly?.used ?? 0) > 0);
  if (!active.length) {
    return {
      line: vi
        ? 'Antigravity: tất cả nhóm 0% (5h & tuần còn 100%)'
        : 'Antigravity: all groups 0% (5h & weekly 100% left)',
      level: 'normal',
      warn: false,
      bloated: false,
    };
  }

  let overall: Level = 'normal';
  let anyBloated = false;
  const bloatMessages: string[] = [];
  const allRecords = report ? digests(report).flatMap((d) => d.records) : [];

  const rendered = active.map((g) => {
    const label = shortGroupName(g.name);
    const segs: string[] = [];
    const used5h = g.fiveHour?.used;
    const left5h = used5h === undefined ? undefined : Math.max(0, 100 - used5h);
    const tone = left5h === undefined ? 'calm' : toneOf(config.muc_pin, left5h);

    if (g.fiveHour) {
      const reset = g.fiveHour.resetsAt !== undefined
        ? ` (${vi ? 'đặt lại' : 'resets'} ${localClock(g.fiveHour.resetsAt)})`
        : '';
      segs.push(`${tone !== 'calm' ? '⚠ ' : ''}5h ${formatPct(g.fiveHour.used, lang)}${reset}`);
    }
    if (g.weekly) {
      segs.push(`${vi ? 'tuần' : 'week'} ${formatPct(g.weekly.used, lang)}`);
    }

    const conversion = report ? learnAgConversion(agIntervals(samples, report.timeline, g.name)) : { method: 'none' as const, points: 0 };
    const groupRecords = allRecords
      .filter((r) => modelGroupName(r.model) === g.name && (options.includeBench || !isBenchRecord(r)))
      .sort((a, b) => a.start.localeCompare(b.start));
    const completed = groupRecords.filter((r) => !r.interrupted && !r.active);

    // Kiểm tra xem hội thoại mục tiêu có lệnh đang chạy dở (>= 2 bước, không quá cũ) hay không.
    const ownAll = options.conversationId
      ? groupRecords.filter((r) => r.session === options.conversationId)
      : groupRecords;
    const newest = ownAll.reduce<CommandRecord | undefined>((a, b) => (!a || b.lastStep > a.lastStep ? b : a), undefined);
    const liveCmd = newest
      && newest.active
      && !newest.interrupted
      && newest.steps.length >= 2
      && Number.isFinite(Date.parse(newest.lastStep))
      && now.getTime() - Date.parse(newest.lastStep) <= STALE_MS
      ? newest
      : null;

    if (liveCmd && conversion.method !== 'none') {
      const pastBefore = completed.filter((r) => r.id !== liveCmd.id && r.start < liveCmd.start);
      const liveStart = Number.isFinite(Date.parse(liveCmd.start)) ? new Date(liveCmd.start) : now;
      const before = forecastAgFromPast(pastBefore, conversion, liveStart, config.nhom_toi_thieu, {
        ...options,
        conversationId: liveCmd.session,
        ...(used5h !== undefined && { quotaUsed: used5h }),
        ...(!options.prompt && liveCmd.signals?.lang && { langOverride: liveCmd.signals.lang }),
      });
      const runFc = forecastAgRunning(pastBefore, before, liveCmd.steps, conversion, config, config.nhom_toi_thieu);
      if (runFc) {
        const big = bigCommand(config, runFc.hi, used5h);
        const groupLevel: Level = big?.over || tone === 'critical' ? 'alert' : big || runFc.bloated || tone === 'low' ? 'warn' : 'normal';
        if (LEVEL_RANK[groupLevel] > LEVEL_RANK[overall]) overall = groupLevel;
        if (runFc.bloated) {
          anyBloated = true;
          if (runFc.before) {
            bloatMessages.push(text.bloat(lang, percentText(lang, runFc.spent), percentText(lang, runFc.before.hi), left5h, tone));
          }
        }
        const span = approx(percentSpan(lang, runFc.lo, runFc.hi));
        const marks = agMarksOf(lang, runFc, runFc.step);
        const grown = runFc.bloated ? (vi ? ' ⚠ phình' : ' ⚠ growing') : '';
        segs.push(`${big ? '⚠ ' : ''}${vi ? 'lệnh' : 'task'} ${span}${marks}${grown}`);
        return `${label}: ${segs.join(' · ')}`;
      }
    }

    const fc = report
      ? forecastAgFromPast(completed, conversion, now, config.nhom_toi_thieu, { ...options, ...(used5h !== undefined && { quotaUsed: used5h }) })
      : null;

    const big = fc ? bigCommand(config, fc.hi, used5h) : null;
    const groupLevel: Level = big?.over || tone === 'critical' ? 'alert' : big || tone === 'low' ? 'warn' : 'normal';
    if (LEVEL_RANK[groupLevel] > LEVEL_RANK[overall]) overall = groupLevel;

    if (fc) {
      const span = approx(percentSpan(lang, fc.lo, fc.hi));
      const marks = agMarksOf(lang, fc);
      const nextPart = `${big ? '⚠ ' : ''}${vi ? 'lệnh tới' : 'next'} ${span}`;
      if (left5h !== undefined) {
        const after = approx(afterSpan(lang, left5h, fc.lo, fc.hi));
        segs.push(`${nextPart} · ${vi ? 'còn lại sau đó' : 'left after'} ${after}${marks}`);
      } else {
        segs.push(`${nextPart}${marks}`);
      }
    } else {
      segs.push(vi ? '(cần thêm mốc % để dự báo lệnh tới)' : '(need more % samples to forecast next task)');
    }

    return `${label}: ${segs.join(' · ')}`;
  });

  return {
    line: rendered.join(' | '),
    level: overall,
    warn: overall !== 'normal',
    bloated: anyBloated,
    ...(bloatMessages.length > 0 && { bloatMessage: bloatMessages.join('\n') }),
  };
}

export interface AgWalkForwardOptions {
  groupName?: string;
  since?: string;
  until?: string;
  minGroup?: number;
  includeBench?: boolean;
  config?: Config;
}

export interface AgWalkForwardResult {
  groupName: string;
  since: string;
  until: string;
  conversion: AgConversion;
  cleanIntervals: number;
  totalCommands: number;
  phase1All: Score;
  phase1Ok: Score;
  phase1AtStepAll: Score;
  phase2AtStepAll: Score;
  phase1AtStepOk: Score;
  phase2AtStepOk: Score;
  bloatedCommands: number;
}

type EvalPair = { actual: number; lo: number; hi: number };
const scorePairs = (pairs: EvalPair[]): Score =>
  score(pairs.map((p) => ({ item: { usd: p.actual }, b: { lo: p.lo, hi: p.hi } }) as never), 'b');

/**
 * Chạy kiểm chứng walk-forward (không nhìn trước tương lai) cho Antigravity:
 * so sánh Nhịp 1 (trước khi chạy) và Nhịp 2 (sau bước 3, gọi trực tiếp `running()` + `isBloated()`).
 */
export function agWalkForward(
  report: Report,
  samples: AgQuotaSample[],
  options: AgWalkForwardOptions = {},
): AgWalkForwardResult {
  const groupName = options.groupName ?? 'Gemini Models';
  const since = options.since ?? '0000';
  const until = options.until ?? '9999';
  const minGroup = options.minGroup ?? 20;
  const includeBench = options.includeBench === true;
  const config = options.config ?? DEFAULTS;

  const intervals = agIntervals(samples, report.timeline, groupName);
  const cleanIntervals = intervals.filter((i) => i.clean).length;
  const conversion = learnAgConversion(intervals);
  const evalConv: AgConversion = conversion.method === 'none'
    ? { method: 'rough', points: 0, perMillionTokens: 1 }
    : conversion;

  const all = digests(report)
    .flatMap((d) => d.records)
    .filter((r) => modelGroupName(r.model) === groupName && !r.interrupted && !r.active && (includeBench || !isBenchRecord(r)))
    .sort((a, b) => a.start.localeCompare(b.start));

  const target = all.filter((r) => r.start >= since && r.start < until);
  const phase1All: EvalPair[] = [];
  const phase1Ok: EvalPair[] = [];
  const phase1AtStepAll: EvalPair[] = [];
  const phase2AtStepAll: EvalPair[] = [];
  const phase1AtStepOk: EvalPair[] = [];
  const phase2AtStepOk: EvalPair[] = [];
  let bloatedCommands = 0;

  for (const r of target) {
    const past = all.filter((p) => p.start < r.start && p.end <= r.start);
    const actual = agToPercent(evalConv, recordMix(r));
    if (actual === null || !(actual > 0)) continue;
    const before = forecastAgFromPast(past, evalConv, new Date(r.start), minGroup, {
      conversationId: r.session,
      langOverride: r.signals?.lang,
      includeBench,
    });
    if (!before) continue;

    const p1: EvalPair = { actual, lo: before.lo, hi: before.hi };
    phase1All.push(p1);
    if (before.status === 'ok') phase1Ok.push(p1);

    if (r.steps.length >= AT_STEP) {
      const run3 = forecastAgRunning(past, before, r.steps.slice(0, AT_STEP), evalConv, config, minGroup);
      if (run3) {
        const p2: EvalPair = { actual, lo: run3.lo, hi: run3.hi };
        phase1AtStepAll.push(p1);
        phase2AtStepAll.push(p2);
        if (before.status === 'ok' && run3.status === 'ok') {
          phase1AtStepOk.push(p1);
          phase2AtStepOk.push(p2);
        }
      }
    }

    if (r.steps.length >= 2) {
      let triggered = false;
      for (let k = 2; k <= r.steps.length; k++) {
        const rk = forecastAgRunning(past, before, r.steps.slice(0, k), evalConv, config, minGroup);
        if (rk?.bloated) { triggered = true; break; }
      }
      if (triggered) bloatedCommands++;
    }
  }

  return {
    groupName,
    since,
    until,
    conversion,
    cleanIntervals,
    totalCommands: target.length,
    phase1All: scorePairs(phase1All),
    phase1Ok: scorePairs(phase1Ok),
    phase1AtStepAll: scorePairs(phase1AtStepAll),
    phase2AtStepAll: scorePairs(phase2AtStepAll),
    phase1AtStepOk: scorePairs(phase1AtStepOk),
    phase2AtStepOk: scorePairs(phase2AtStepOk),
    bloatedCommands,
  };
}

const pctFmt = (v: number) => (Number.isFinite(v) ? `${(v * 100).toFixed(1).replace('.', ',')}%` : '–');
const timesFmt = (v: number) => (Number.isFinite(v) ? `${v.toFixed(1).replace('.', ',')}×` : '–');

export function agWalkForwardText(r: AgWalkForwardResult): string {
  const sinceLabel = r.since === '0000' ? 'toàn bộ lịch sử' : r.since;
  const rows: [string, Score][] = [
    ['Nhịp 1 — Trước khi chạy (tất cả)', r.phase1All],
    ['Nhịp 1 — Trước khi chạy (chỉ ok)', r.phase1Ok],
    [`Nhịp 1 — Trên tập ≥ ${AT_STEP} bước (tất cả)`, r.phase1AtStepAll],
    [`Nhịp 2 — Sau bước ${AT_STEP} (tất cả)`, r.phase2AtStepAll],
    [`Nhịp 1 — Trên tập ≥ ${AT_STEP} bước (chỉ ok)`, r.phase1AtStepOk],
    [`Nhịp 2 — Sau bước ${AT_STEP} (chỉ ok)`, r.phase2AtStepOk],
  ];
  return [
    `Antigravity (${r.groupName}) · mốc: ${sinceLabel} · quy đổi: ${r.conversion.method} (${r.cleanIntervals}/${MIN_WEIGHTS} khoảng sạch).`,
    table(
      ['Giai đoạn', 'Lệnh', 'Trúng', 'Dưới', 'Vượt', 'Rộng trung vị'],
      rows.map(([name, s]) => [name, String(s.n), pctFmt(s.hit), pctFmt(s.below), pctFmt(s.above), timesFmt(s.widthMedian)]),
      1,
    ),
    `Cảnh báo phình (isBloated) kích hoạt: ${r.bloatedCommands}/${r.phase1All.n} lệnh · Tiến độ chấm mù: ${r.phase1Ok.n}/20 lệnh ok, ${r.cleanIntervals}/${MIN_WEIGHTS} khoảng sạch.`,
  ].join('\n');
}
