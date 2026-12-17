// Theo dõi phiên Antigravity thời gian thực & cảnh báo sớm khi đốt quota bất thường (100% cục bộ, 0 thư viện ngoài).
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { agStoreFile, currentAgGroups, readAgSamples, type AgQuotaSample } from './antigravity-quota.ts';
import { agToPercent, modelGroupName } from './antigravity-status.ts';
import { findAntigravityTranscripts, readAntigravityHistory } from './antigravity.ts';
import { isBenchRecord } from './bench.ts';
import { buildConversions, recordPct } from './diagnose.ts';
import { thousands, type Lang } from './messages.ts';
import { emptyMix, tokensOf } from './percent.ts';
import { digests, type CommandRecord } from './records.ts';
import type { Report } from './types.ts';

export type AlertReason = 'burn' | 'tool_loop' | 'c0';

export interface WatchThresholds {
  /** Ngưỡng % hạn mức đốt trong 1 lượt đang chạy (mặc định 5%). */
  maxBurnPct: number;
  /** Ngưỡng dự phòng số bước gọi tool khi chưa có hệ số quy đổi % (mặc định 12). */
  maxSteps: number;
  /** Ngưỡng ngữ cảnh C₀ / ngữ cảnh hiện tại trong lượt (mặc định 400.000). */
  maxC0: number;
  /** Ngưỡng số bước lặp liên tiếp cùng 1 tool (mặc định 3). */
  maxStreak: number;
  /** Các mốc báo hạn mức thấp kiểu "báo pin yếu" (%, giảm dần). */
  lowQuotaLevels: number[];
}

export const DEFAULT_LOW_QUOTA_LEVELS = [20, 15, 10, 5] as const;

export const DEFAULT_WATCH_THRESHOLDS: WatchThresholds = {
  maxBurnPct: 5,
  maxSteps: 12,
  maxC0: 400_000,
  maxStreak: 3,
  lowQuotaLevels: [...DEFAULT_LOW_QUOTA_LEVELS],
};

export const DEFAULT_WATCH_INTERVAL_MS = 1500;

export interface GroupQuotaEstimate {
  groupName: string;
  usedPct: number;
  remainingPct: number;
  resetsAt?: number;
}

export interface WatchAlert {
  kind: 'command';
  sessionId: string;
  commandId: string;
  toolSteps: number;
  totalSteps: number;
  c0: number;
  peakContext: number;
  maxToolStreak: number;
  tokens: number;
  estPct: number | null;
  remainingPct: number | null;
  reasons: AlertReason[];
  newReasons: AlertReason[];
}

export interface LowQuotaAlert {
  kind: 'low_quota';
  groupName: string;
  level: number;
  usedPct: number;
  remainingPct: number;
}

export type AnyWatchAlert = WatchAlert | LowQuotaAlert;

export interface EvaluateWatchOptions {
  conversationId?: string;
  includeBench?: boolean;
  thresholds?: Partial<WatchThresholds>;
  now?: Date;
}

export interface EvaluateWatchResult {
  activeCommandIds: Set<string>;
  alerts: WatchAlert[];
  groupQuotas: GroupQuotaEstimate[];
}

const clampPct = (v: number) => Math.max(0, Math.min(100, v));
const RESET_JITTER_SEC = 120;

function resolveThresholds(partial?: Partial<WatchThresholds>): WatchThresholds {
  const levels = partial?.lowQuotaLevels?.length
    ? [...partial.lowQuotaLevels].filter((n) => Number.isFinite(n) && n > 0 && n < 100).sort((a, b) => b - a)
    : [...DEFAULT_WATCH_THRESHOLDS.lowQuotaLevels];
  return {
    maxBurnPct: partial?.maxBurnPct ?? DEFAULT_WATCH_THRESHOLDS.maxBurnPct,
    maxSteps: partial?.maxSteps ?? DEFAULT_WATCH_THRESHOLDS.maxSteps,
    maxC0: partial?.maxC0 ?? DEFAULT_WATCH_THRESHOLDS.maxC0,
    maxStreak: partial?.maxStreak ?? DEFAULT_WATCH_THRESHOLDS.maxStreak,
    lowQuotaLevels: levels,
  };
}

/**
 * Ước lượng % hạn mức 5h đã dùng & còn lại cho từng nhóm mô hình:
 * lấy mốc gần nhất trong `han-muc-antigravity.jsonl`, cộng thêm tiêu hao phát sinh sau mốc đó (kẹp 0–100%).
 */
export function estimateGroupQuotas(
  report: Report,
  samples: AgQuotaSample[],
  now: Date = new Date(),
  options: { includeBench?: boolean } = {},
): GroupQuotaEstimate[] {
  const liveGroups = currentAgGroups(samples, now);
  if (!liveGroups.length) return [];

  const convs = buildConversions(report, samples);
  const benchSessions = new Set<string>();
  const benchCommands = new Set<string>();
  if (!options.includeBench) {
    for (const d of digests(report)) {
      for (const r of d.records) {
        if (isBenchRecord(r)) {
          benchCommands.add(r.id);
          if (r.bench) benchSessions.add(r.session);
        }
      }
    }
  }

  const results: GroupQuotaEstimate[] = [];
  for (const g of liveGroups) {
    const bucket = g.fiveHour;
    if (!bucket) continue;

    // Tìm mốc thời gian mới nhất của mẫu đóng góp vào cửa sổ 5h hiện hành.
    let latestSampleMs = -Infinity;
    for (const s of samples) {
      if (s.bench) continue;
      const ms = Date.parse(s.time);
      if (!Number.isFinite(ms)) continue;
      const b = s.groups.find((x) => x.name === g.name)?.fiveHour;
      if (!b) continue;
      const sameWindow = bucket.resetsAt !== undefined && b.resetsAt !== undefined
        ? Math.abs(b.resetsAt - bucket.resetsAt) <= RESET_JITTER_SEC
        : bucket.resetsAt === undefined && b.resetsAt === undefined;
      if (sameWindow && ms > latestSampleMs) latestSampleMs = ms;
    }

    let postPct = 0;
    const conv = convs.get(g.name);
    if (conv && conv.method !== 'none' && Number.isFinite(latestSampleMs)) {
      const postMix = emptyMix();
      for (const t of report.timeline) {
        if (modelGroupName(t.model) !== g.name) continue;
        if (!options.includeBench && (benchCommands.has(t.commandId) || benchSessions.has(t.sessionId))) continue;
        const tMs = Date.parse(t.time);
        if (!Number.isFinite(tMs) || tMs <= latestSampleMs) continue;
        postMix.read += t.usage.read;
        postMix.write += t.usage.write5m + t.usage.write1h;
        postMix.input += t.usage.input;
        postMix.output += t.usage.output;
      }
      const delta = agToPercent(conv, postMix);
      if (delta !== null && delta > 0) postPct = delta;
    }

    const usedPct = clampPct(bucket.used + postPct);
    const remainingPct = clampPct(100 - usedPct);
    results.push({
      groupName: g.name,
      usedPct,
      remainingPct,
      ...(bucket.resetsAt !== undefined && { resetsAt: bucket.resetsAt }),
    });
  }
  return results;
}

/**
 * Đánh giá các lệnh đang chạy (`active === true`) theo 3 ngưỡng cảnh báo sớm:
 * (a) đốt mạnh trong 1 lượt (burnPct >= maxBurnPct; fallback toolSteps >= maxSteps khi chưa có hệ số %),
 * (b) lặp cùng 1 tool >= maxStreak,
 * (c) ngữ cảnh C₀/đỉnh >= maxC0.
 */
export function evaluateActiveCommands(
  report: Report,
  samples: AgQuotaSample[],
  options: EvaluateWatchOptions = {},
): EvaluateWatchResult {
  const thresholds = resolveThresholds(options.thresholds);
  const now = options.now ?? new Date();
  const convs = buildConversions(report, samples);
  const groupQuotas = estimateGroupQuotas(report, samples, now, {
    ...(options.includeBench && { includeBench: true }),
  });
  const remainingByGroup = new Map(groupQuotas.map((g) => [g.groupName, g.remainingPct]));

  const all = digests(report)
    .flatMap((d) => d.records)
    .filter((r) => (options.includeBench || !isBenchRecord(r)) && (!options.conversationId || r.session === options.conversationId));

  const active = all.filter((r) => r.active === true && !r.interrupted);
  const activeCommandIds = new Set<string>(active.map((r) => r.id));
  const alerts: WatchAlert[] = [];

  for (const r of active) {
    const toolSteps = r.steps.filter((s) => (s.calls ?? 0) > 0).length;
    let peakContext = r.c0;
    for (const s of r.steps) {
      if (s.context > peakContext) peakContext = s.context;
    }
    const maxToolStreak = r.maxToolStreak ?? 0;
    const estPct = recordPct(r, convs);
    const groupName = modelGroupName(r.model);
    const remainingPct = groupName && remainingByGroup.has(groupName) ? remainingByGroup.get(groupName)! : null;

    const reasons: AlertReason[] = [];
    const heavyBurn = estPct !== null
      ? estPct >= thresholds.maxBurnPct
      : toolSteps >= thresholds.maxSteps;
    if (heavyBurn) reasons.push('burn');
    if (maxToolStreak >= thresholds.maxStreak) reasons.push('tool_loop');
    if (peakContext >= thresholds.maxC0) reasons.push('c0');

    if (!reasons.length) continue;

    alerts.push({
      kind: 'command',
      sessionId: r.session,
      commandId: r.id,
      toolSteps,
      totalSteps: r.n,
      c0: r.c0,
      peakContext,
      maxToolStreak,
      tokens: tokensOf(r.usage),
      estPct,
      remainingPct,
      reasons,
      newReasons: reasons,
    });
  }

  return { activeCommandIds, alerts, groupQuotas };
}

interface QuotaState {
  fired: Set<number>;
  resetsAt?: number;
}

/**
 * Bộ chống trùng lặp cảnh báo theo từng `commandId` và từng mốc hạn mức thấp (`[20, 15, 10, 5]`):
 * - Mỗi nguyên nhân của 1 lượt chạy chỉ báo đúng 1 lần; tự dọn khi lượt kết thúc.
 * - Mỗi mốc hạn mức thấp chỉ báo đúng 1 lần; tự reset khi hạn mức hồi lại cao hơn hoặc đổi cửa sổ 5h.
 */
export class WatchTracker {
  private readonly seen = new Map<string, Set<AlertReason>>();
  private readonly quotaSeen = new Map<string, QuotaState>();

  filterNew(result: EvaluateWatchResult): WatchAlert[] {
    for (const id of this.seen.keys()) {
      if (!result.activeCommandIds.has(id)) this.seen.delete(id);
    }

    const fresh: WatchAlert[] = [];
    for (const alert of result.alerts) {
      let bucket = this.seen.get(alert.commandId);
      if (!bucket) this.seen.set(alert.commandId, bucket = new Set());
      const newReasons = alert.reasons.filter((reason) => !bucket.has(reason));
      if (!newReasons.length) continue;
      for (const reason of newReasons) bucket.add(reason);
      fresh.push({ ...alert, newReasons });
    }
    return fresh;
  }

  filterLowQuota(
    quotas: GroupQuotaEstimate[],
    levels: readonly number[] = DEFAULT_LOW_QUOTA_LEVELS,
  ): LowQuotaAlert[] {
    const ordered = [...levels].filter((n) => Number.isFinite(n) && n > 0 && n < 100).sort((a, b) => b - a);
    const out: LowQuotaAlert[] = [];

    for (const q of quotas) {
      let st = this.quotaSeen.get(q.groupName);
      if (!st) {
        st = { fired: new Set(), ...(q.resetsAt !== undefined && { resetsAt: q.resetsAt }) };
        this.quotaSeen.set(q.groupName, st);
      } else {
        const windowChanged = q.resetsAt !== undefined && st.resetsAt !== undefined
          && Math.abs(q.resetsAt - st.resetsAt) > RESET_JITTER_SEC;
        if (windowChanged) {
          st.fired.clear();
          st.resetsAt = q.resetsAt;
        } else {
          if (q.resetsAt !== undefined) st.resetsAt = q.resetsAt;
          // Hạn mức hồi lại vượt trên mốc đã báo -> reset mốc đó để lần tụt sau vẫn cảnh báo.
          for (const lvl of st.fired) {
            if (q.remainingPct > lvl + 0.5) st.fired.delete(lvl);
          }
        }
      }

      const crossed = ordered.filter((lvl) => q.remainingPct <= lvl && !st.fired.has(lvl));
      if (!crossed.length) continue;
      for (const lvl of crossed) st.fired.add(lvl);
      const lowest = crossed[crossed.length - 1]!;
      out.push({
        kind: 'low_quota',
        groupName: q.groupName,
        level: lowest,
        usedPct: q.usedPct,
        remainingPct: q.remainingPct,
      });
    }
    return out;
  }

  size(): number {
    return this.seen.size;
  }
}

function fmtPct(v: number, lang: Lang): string {
  const clamped = clampPct(v);
  const rounded = clamped >= 100 ? 100 : Math.round(clamped * 10) / 10;
  const s = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${lang === 'vi' ? s.replace('.', ',') : s}%`;
}

function fmtTok(tokens: number, lang: Lang): string {
  if (tokens >= 1_000_000) {
    const s = (tokens / 1_000_000).toFixed(1);
    return lang === 'vi' ? `${s.replace('.', ',')} tr token` : `${s}M tokens`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k ${lang === 'vi' ? 'token' : 'tokens'}`;
  return `${Math.round(tokens)} ${lang === 'vi' ? 'token' : 'tokens'}`;
}

export interface FormattedWatchAlert {
  title: string;
  body: string;
  dismissLabel: string;
  actionPrompt?: string;
  terminalLine: string;
}

const REASON_PRIORITY: AlertReason[] = ['burn', 'tool_loop', 'c0'];

function primaryReason(reasons: AlertReason[]): AlertReason {
  for (const p of REASON_PRIORITY) {
    if (reasons.includes(p)) return p;
  }
  return reasons[0] ?? 'burn';
}

function formatLine1(
  spentPct: number | null,
  remainingPct: number | null,
  tokens: number | null,
  lang: Lang,
): string {
  const vi = lang === 'vi';
  if (spentPct !== null && remainingPct !== null) {
    return vi
      ? `Đã tốn ~${fmtPct(spentPct, lang)} · Còn ~${fmtPct(remainingPct, lang)} hạn mức`
      : `Used ~${fmtPct(spentPct, lang)} · ~${fmtPct(remainingPct, lang)} quota left`;
  }
  if (spentPct !== null) {
    return vi
      ? `Đã tốn ~${fmtPct(spentPct, lang)} hạn mức`
      : `Used ~${fmtPct(spentPct, lang)} quota`;
  }
  const tokStr = fmtTok(tokens ?? 0, lang);
  if (remainingPct !== null) {
    return vi
      ? `Đã tốn ~${tokStr} · Còn ~${fmtPct(remainingPct, lang)} hạn mức`
      : `Used ~${tokStr} · ~${fmtPct(remainingPct, lang)} quota left`;
  }
  return vi ? `Đã tốn ~${tokStr}` : `Used ~${tokStr}`;
}

export function parseWatchLang(raw?: string): Lang | null {
  if (raw === undefined) return null;
  const v = raw.trim().toLowerCase();
  if (v === 'en' || v === 'vi') return v;
  return null;
}

/** Mặc định luôn là `en`; chỉ chuyển sang `vi` khi truyền `--lang vi` hoặc `QUOTACAST_LANG=vi`. */
export function resolveWatchLang(explicit?: Lang, env: NodeJS.ProcessEnv = process.env): Lang {
  if (explicit === 'vi' || explicit === 'en') return explicit;
  return parseWatchLang(env.QUOTACAST_LANG) ?? 'en';
}

/**
 * Định dạng thông báo ngắn gọn 2 dòng (không hiển thị mã phiên) và 1 dòng có mốc giờ cho terminal:
 * - Dòng 1: đã tốn · còn lại
 * - Dòng 2: gợi ý hành động cụ thể để xử lý và tiếp tục công việc
 */
export function formatWatchAlert(alert: AnyWatchAlert, lang: Lang = 'en', now: Date = new Date()): FormattedWatchAlert {
  const vi = lang === 'vi';
  const clock = now.toLocaleTimeString('sv-SE', { hour12: false });

  let title: string;
  let line1: string;
  let line2: string;
  let dismissLabel: string;
  let actionPrompt: string | undefined;

  if (alert.kind === 'low_quota') {
    line1 = formatLine1(alert.usedPct, alert.remainingPct, null, lang);
    if (alert.level <= 10) {
      title = vi ? 'Quotacast · Hạn mức sắp cạn' : 'Quotacast · Quota almost out';
      line2 = vi
        ? 'Chốt gọn thay đổi đang làm, tránh quét thêm nhiều file.'
        : 'Wrap up the current change and avoid broad file scans.';
      dismissLabel = vi ? 'Chốt việc' : 'Wrap up';
      actionPrompt = 'Wrap up the current change cleanly in 1 final step. Do not scan additional files.';
    } else {
      const leftText = fmtPct(alert.remainingPct, lang);
      title = vi ? `Quotacast · Sắp hết hạn mức (~${leftText})` : `Quotacast · ~${leftText} quota left`;
      line2 = vi
        ? 'Chuyển sang model nhẹ hơn hoặc gom việc để dùng tiết kiệm.'
        : 'Switch to a lighter model or batch tasks to keep going.';
      dismissLabel = vi ? 'Đổi model' : 'Switch model';
      actionPrompt = undefined;
    }
  } else {
    line1 = formatLine1(alert.estPct, alert.remainingPct, alert.tokens, lang);
    const reason = primaryReason(alert.newReasons);
    if (reason === 'burn') {
      title = vi ? 'Quotacast · Đốt hạn mức nhanh' : 'Quotacast · Heavy burn';
      line2 = vi
        ? 'Bấm Stop, chia nhỏ việc ra làm từng bước rồi tiếp tục.'
        : 'Press Stop, split the task into smaller steps and continue.';
      dismissLabel = vi ? 'Chia nhỏ việc' : 'Split task';
      actionPrompt = 'Stop here. Split the remaining work into smaller steps and do step 1 only.';
    } else if (reason === 'tool_loop') {
      title = vi ? 'Quotacast · Bị lặp lệnh' : 'Quotacast · Agent looping';
      line2 = vi
        ? 'Bấm Stop và chỉ rõ file hoặc lỗi cụ thể để xử lý tiếp.'
        : 'Press Stop and point to the exact file or error to continue.';
      dismissLabel = vi ? 'Ngắt vòng lặp' : 'Break loop';
      actionPrompt = 'Stop repeating the same tool call. State the root cause briefly and propose 1 concrete fix.';
    } else {
      title = vi ? 'Quotacast · Hội thoại quá dài' : 'Quotacast · Heavy context';
      line2 = vi
        ? 'Xong lượt này nên mở chat mới kèm tóm tắt ngắn.'
        : 'Start a new chat after this turn with a short summary to continue.';
      dismissLabel = vi ? 'Mở chat mới' : 'New chat';
      actionPrompt = 'Summarize our current progress, changed files, and exact next step in 5 bullet points so I can continue in a new chat.';
    }
  }

  return {
    title,
    body: `${line1}\n${line2}`,
    dismissLabel,
    ...(actionPrompt && { actionPrompt }),
    terminalLine: `[${clock}] ⚠ ${title} · ${line1} · ${line2}`,
  };
}

function sanitizePsLiteral(input: string, allowNewline: boolean): string {
  const cleaned = allowNewline
    ? input.replace(/[\x00-\x09\x0B-\x1F\x7F]/g, ' ').replace(/\r/g, '')
    : input.replace(/[\x00-\x1F\x7F]/g, ' ');
  return cleaned.slice(0, 240).replace(/'/g, "''");
}

/**
 * Tạo script PowerShell dựng thẻ nổi WPF theo đúng hiệu ứng Liquid Glass của TrongMini:
 * - Giữ nguyên kích thước, bo góc 28px, khoảng đệm, font Montserrat, viền ngoài #CBD5E1, thông số text đỏ #DC2626 và nút `×`.
 * - Thẻ Liquid Glass: chụp nền màn hình thật phía sau thẻ + GPU BlurEffect (bên trong vùng bo 28px) + lớp kính trắng mờ nhiều tầng + viền sáng specular trắng phía trong (đúng công thức `--tm-glass` & `--tm-glass-edge`).
 * - Nút hành động Liquid Glass xanh dương (đúng công thức `.tm-tour-next`: radial gradient `#5AA0FF → #2A7CF0 → #1769E0` + viền sáng đỉnh + quầng sáng xanh tách lớp).
 * - Khi bấm nút hành động: đưa cửa sổ Antigravity lên trước mặt (`SetForegroundWindow`), copy sẵn câu lệnh vào Clipboard (nếu có), rồi đóng thẻ.
 * - Phát âm thanh hệ thống `Exclamation`, không cướp focus (`ShowActivated="False"` + `WS_EX_NOACTIVATE`), tự tắt sau 7 giây.
 */
export function buildWindowsNotifyScript(
  title: string,
  body: string,
  options: { dismissLabel?: string; actionPrompt?: string } = {},
): string {
  const [rawLine1 = '', ...rest] = body.split('\n');
  const rawLine2 = rest.join(' ').trim();
  const safeTitle = sanitizePsLiteral(title, false);
  const safeLine1 = sanitizePsLiteral(rawLine1, false);
  const safeLine2 = sanitizePsLiteral(rawLine2, false);
  const safeBtn = sanitizePsLiteral(options.dismissLabel ?? 'Dismiss', false);
  const safePrompt = options.actionPrompt ? sanitizePsLiteral(options.actionPrompt, false) : '';

  const clickAction = [
    '$win.FindName(\'DismissBtn\').Add_Click({',
    ...(safePrompt
      ? [`try{Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.Clipboard]::SetText('${safePrompt}')}catch{}`]
      : []),
    'try{$win.Hide();$win.Close()}catch{}',
    ...(safePrompt
      ? ['try{$p=Get-Process -EA 0|?{$_.MainWindowHandle -ne 0 -and ($_.ProcessName -match \'antigravity\' -or $_.MainWindowTitle -match \'Antigravity\')}|select -First 1;if($p){$h=$p.MainWindowHandle;[QN]::Focus($h);Start-Sleep -Milliseconds 250;if([QN]::GetForegroundWindow() -eq $h){[System.Windows.Forms.SendKeys]::SendWait(\'^v\')}}}catch{}']
      : ['try{$p=Get-Process -EA 0|?{$_.MainWindowHandle -ne 0 -and ($_.ProcessName -match \'antigravity\' -or $_.MainWindowTitle -match \'Antigravity\')}|select -First 1;if($p){[QN]::Focus($p.MainWindowHandle)}}catch{}']),
    '})',
  ].join('\n');

  const rawLines = [
    'if(-not ([Management.Automation.PSTypeName]\'QN\').Type){Add-Type -TypeDefinition @"',
    'using System;using System.Runtime.InteropServices;',
    'public static class QN{',
    '[DllImport("user32.dll")]public static extern bool SetProcessDpiAwarenessContext(IntPtr v);',
    '[DllImport("user32.dll")]public static extern bool SetProcessDPIAware();',
    '[DllImport("user32.dll")]public static extern int GetWindowLong(IntPtr h,int i);',
    '[DllImport("user32.dll")]public static extern int SetWindowLong(IntPtr h,int i,int v);',
    '[DllImport("user32.dll")]public static extern bool IsIconic(IntPtr h);',
    '[DllImport("user32.dll")]public static extern bool ShowWindow(IntPtr h,int c);',
    '[DllImport("user32.dll")]public static extern bool SetForegroundWindow(IntPtr h);',
    '[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();',
    '[DllImport("gdi32.dll")]public static extern bool DeleteObject(IntPtr h);',
    'public static void Dpi(){try{if(!SetProcessDpiAwarenessContext(new IntPtr(-4)))SetProcessDPIAware();}catch{try{SetProcessDPIAware();}catch{}}}',
    'public static void NoAct(IntPtr h){SetWindowLong(h,-20,GetWindowLong(h,-20)|0x08000080);}',
    'public static void Focus(IntPtr h){if(h==IntPtr.Zero)return;try{if(IsIconic(h))ShowWindow(h,9);SetForegroundWindow(h);}catch{}}}',
    '"@}',
    '[QN]::Dpi()',
    'Add-Type -AssemblyName PresentationFramework,PresentationCore,WindowsBase,System.Drawing',
    '[System.Media.SystemSounds]::Exclamation.Play()',
    '$xaml=@"',
    '<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" FontFamily="Montserrat, Segoe UI Variable Text, Segoe UI" WindowStyle="None" AllowsTransparency="True" Background="Transparent" Opacity="0" Topmost="True" ShowInTaskbar="False" ShowActivated="False" ResizeMode="NoResize" SizeToContent="WidthAndHeight" UseLayoutRounding="True" SnapsToDevicePixels="True" TextOptions.TextFormattingMode="Ideal" TextOptions.TextRenderingMode="Grayscale">',
    '<Window.Resources>',
    '<LinearGradientBrush x:Key="TmGlassFill" EndPoint="0,1"><GradientStop Color="#DBFFFFFF" Offset="0"/><GradientStop Color="#C4FFFFFF" Offset="0.52"/><GradientStop Color="#D2FFFFFF" Offset="1"/></LinearGradientBrush>',
    '<LinearGradientBrush x:Key="TmGlassSheen" EndPoint="0,1"><GradientStop Color="#6EFFFFFF" Offset="0"/><GradientStop Color="#14FFFFFF" Offset="0.42"/><GradientStop Color="#00FFFFFF" Offset="0.58"/></LinearGradientBrush>',
    '<LinearGradientBrush x:Key="TmGlassInnerRim" EndPoint="0,1"><GradientStop Color="#FAFFFFFF" Offset="0"/><GradientStop Color="#88FFFFFF" Offset="0.48"/><GradientStop Color="#B8FFFFFF" Offset="1"/></LinearGradientBrush>',
    '<LinearGradientBrush x:Key="TmBlueGlass" EndPoint="0,1"><GradientStop Color="#367BF0" Offset="0"/><GradientStop Color="#2B72E8" Offset="1"/></LinearGradientBrush>',
    '<LinearGradientBrush x:Key="TmBlueH" EndPoint="0,1"><GradientStop Color="#4789F5" Offset="0"/><GradientStop Color="#347CEF" Offset="1"/></LinearGradientBrush>',
    '<LinearGradientBrush x:Key="TmBlueP" EndPoint="0,1"><GradientStop Color="#2466D8" Offset="0"/><GradientStop Color="#1D59C4" Offset="1"/></LinearGradientBrush>',
    '<LinearGradientBrush x:Key="BRm" EndPoint="0,1"><GradientStop Color="#66FFFFFF" Offset="0"/><GradientStop Color="#12FFFFFF" Offset="0.4"/><GradientStop Color="#00FFFFFF" Offset="1"/></LinearGradientBrush>',
    '<Style x:Key="TmPrimaryBtn" TargetType="Button">',
    '<Setter Property="Background" Value="{StaticResource TmBlueGlass}"/><Setter Property="Foreground" Value="#FFFFFF"/><Setter Property="FontSize" Value="12.5"/><Setter Property="FontWeight" Value="SemiBold"/><Setter Property="Padding" Value="16,7"/><Setter Property="Cursor" Value="Hand"/><Setter Property="BorderThickness" Value="0"/>',
    '<Setter Property="Template"><Setter.Value><ControlTemplate TargetType="Button"><Grid>',
    '<Border x:Name="glow" Background="#2B72E8" CornerRadius="16" Opacity="0.7"><Border.Effect><DropShadowEffect Color="#1E5CD4" BlurRadius="10" ShadowDepth="2" Direction="270" Opacity="0.34"/></Border.Effect></Border>',
    '<Border x:Name="bg" Background="{TemplateBinding Background}" BorderBrush="{StaticResource BRm}" BorderThickness="1" CornerRadius="16">',
    '<ContentPresenter Margin="{TemplateBinding Padding}" HorizontalAlignment="Center" VerticalAlignment="Center"/></Border></Grid>',
    '<ControlTemplate.Triggers>',
    '<Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bg" Property="Background" Value="{StaticResource TmBlueH}"/><Setter TargetName="glow" Property="Opacity" Value="0.95"/></Trigger>',
    '<Trigger Property="IsPressed" Value="True"><Setter TargetName="bg" Property="Background" Value="{StaticResource TmBlueP}"/><Setter TargetName="glow" Property="Opacity" Value="0.45"/></Trigger>',
    '</ControlTemplate.Triggers></ControlTemplate></Setter.Value></Setter></Style>',
    '<Style x:Key="TmCloseBtn" TargetType="Button">',
    '<Setter Property="Background" Value="Transparent"/><Setter Property="Foreground" Value="#5D5D64"/><Setter Property="Cursor" Value="Hand"/><Setter Property="Width" Value="30"/><Setter Property="Height" Value="30"/><Setter Property="BorderThickness" Value="0"/>',
    '<Setter Property="Template"><Setter.Value><ControlTemplate TargetType="Button">',
    '<Border x:Name="cbg" Background="{TemplateBinding Background}" BorderBrush="Transparent" BorderThickness="1" CornerRadius="15"><Path Data="M 10.5,10.5 L 19.5,19.5 M 19.5,10.5 L 10.5,19.5" Stroke="{TemplateBinding Foreground}" StrokeThickness="1.5" StrokeStartLineCap="Round" StrokeEndLineCap="Round"/></Border>',
    '<ControlTemplate.Triggers><Trigger Property="IsMouseOver" Value="True"><Setter TargetName="cbg" Property="Background" Value="#A8FFFFFF"/><Setter TargetName="cbg" Property="BorderBrush" Value="#D8FFFFFF"/><Setter Property="Foreground" Value="#1C1C1E"/></Trigger></ControlTemplate.Triggers>',
    '</ControlTemplate></Setter.Value></Setter></Style>',
    '</Window.Resources>',
    '<Grid Margin="18">',
    '<Border Background="#CCFFFFFF" CornerRadius="28"><Border.Effect><DropShadowEffect Color="#1C2C54" BlurRadius="28" ShadowDepth="8" Direction="270" Opacity="0.18"/></Border.Effect></Border>',
    '<Grid x:Name="CardShell" Width="420">',
    '<Border x:Name="BackdropClip" CornerRadius="28" ClipToBounds="True" IsHitTestVisible="False"><Image x:Name="BackdropImg" Margin="-24" Stretch="Fill"><Image.Effect><BlurEffect Radius="24"/></Image.Effect></Image></Border>',
    '<Border Background="{StaticResource TmGlassFill}" BorderBrush="#CBD5E1" BorderThickness="1" CornerRadius="28" IsHitTestVisible="False"/>',
    '<Border Margin="1" Background="{StaticResource TmGlassSheen}" CornerRadius="27" IsHitTestVisible="False"/>',
    '<Border Margin="1" BorderBrush="{StaticResource TmGlassInnerRim}" BorderThickness="1.2" CornerRadius="27" IsHitTestVisible="False"/>',
    '<Border x:Name="ContentLayer" Padding="12" CornerRadius="28"><StackPanel>',
    '<Grid Margin="8,2,2,4"><Grid.ColumnDefinitions><ColumnDefinition Width="*"/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>',
    '<TextBlock x:Name="TitleText" Foreground="#1C1C1E" FontSize="14.5" FontWeight="SemiBold" VerticalAlignment="Center" TextTrimming="CharacterEllipsis"/>',
    '<Button x:Name="CloseBtn" Grid.Column="1" Style="{StaticResource TmCloseBtn}" VerticalAlignment="Center"/></Grid>',
    '<TextBlock x:Name="Line2Text" Foreground="#4A4A52" FontSize="13" FontWeight="Medium" Margin="8,0,8,12" LineHeight="19" TextWrapping="Wrap"/>',
    '<Grid><Grid.ColumnDefinitions><ColumnDefinition Width="*"/><ColumnDefinition Width="Auto"/></Grid.ColumnDefinitions>',
    '<TextBlock x:Name="Line1Text" Foreground="#DC2626" FontSize="12.5" FontWeight="SemiBold" Margin="8,0,10,0" VerticalAlignment="Center" TextTrimming="CharacterEllipsis"/>',
    '<Button x:Name="DismissBtn" Grid.Column="1" Style="{StaticResource TmPrimaryBtn}" VerticalAlignment="Center"/></Grid>',
    '</StackPanel></Border></Grid></Grid></Window>',
    '"@',
    '$win=[Windows.Markup.XamlReader]::Load((New-Object Xml.XmlNodeReader ([xml]$xaml)))',
    `$win.FindName('TitleText').Text='${safeTitle}'`,
    `$win.FindName('Line1Text').Text='${safeLine1}'`,
    `$win.FindName('Line2Text').Text='${safeLine2}'`,
    `$win.FindName('DismissBtn').Content='${safeBtn}'`,
    clickAction,
    '$win.FindName(\'CloseBtn\').Add_Click({$win.Close()})',
    '$win.Add_SourceInitialized({[QN]::NoAct((New-Object Windows.Interop.WindowInteropHelper $win).Handle)})',
    '$win.Add_Loaded({',
    '$wa=[Windows.SystemParameters]::WorkArea;$win.Left=$wa.Right-$win.ActualWidth;$win.Top=$wa.Bottom-$win.ActualHeight',
    'try{$sh=$win.FindName(\'CardShell\');$w=$sh.ActualWidth;$h=$sh.ActualHeight',
    '$win.Width=$win.ActualWidth;$win.Height=$win.ActualHeight;$win.SizeToContent=\'Manual\';$sh.Width=$w;$sh.Height=$h',
    '$c=$win.FindName(\'BackdropClip\');$c.Width=$w;$c.Height=$h;$c.Clip=New-Object Windows.Media.RectangleGeometry((New-Object Windows.Rect(0,0,$w,$h)),28,28)',
    '$s=[Windows.PresentationSource]::FromVisual($win);$sx=if($s){$s.CompositionTarget.TransformToDevice.M11}else{1};$sy=if($s){$s.CompositionTarget.TransformToDevice.M22}else{1}',
    '$dx=[int][Math]::Round(24*$sx);$dy=[int][Math]::Round(24*$sy)',
    '$px=[int][Math]::Round(($win.Left+18)*$sx)-$dx;$py=[int][Math]::Round(($win.Top+18)*$sy)-$dy',
    '$pw=[Math]::Max(1,[int][Math]::Round($w*$sx)+2*$dx);$ph=[Math]::Max(1,[int][Math]::Round($h*$sy)+2*$dy)',
    '$b=New-Object Drawing.Bitmap $pw,$ph;$g=[Drawing.Graphics]::FromImage($b);$g.CopyFromScreen($px,$py,0,0,$b.Size);$hb=$b.GetHbitmap()',
    'try{$im=[Windows.Interop.Imaging]::CreateBitmapSourceFromHBitmap($hb,[IntPtr]::Zero,[Windows.Int32Rect]::Empty,[Windows.Media.Imaging.BitmapSizeOptions]::FromEmptyOptions());$im.Freeze();$win.FindName(\'BackdropImg\').Source=$im}finally{$null=[QN]::DeleteObject($hb);$g.Dispose();$b.Dispose()}',
    '}catch{}$win.Opacity=1})',
    '$timer=New-Object Windows.Threading.DispatcherTimer;$timer.Interval=[TimeSpan]::FromSeconds(7);$timer.Add_Tick({$timer.Stop();$win.Close()});$timer.Start()',
    '$app=New-Object Windows.Application;try{$null=$app.Run($win)}finally{$timer.Stop()}',
  ];
  return rawLines.join('\n');
}

export interface NotifyResult {
  delivered: boolean;
  reason?: string;
}

/**
 * Phát âm thanh + thẻ nổi WPF (chuẩn Apple HIG) qua PowerShell `-STA -EncodedCommand` (UTF-16LE Base64).
 * Graceful fallback: không bao giờ ném lỗi ra ngoài nếu không phải Windows hoặc người dùng tắt thông báo.
 */
export async function sendWindowsAlert(
  title: string,
  body: string,
  options: { platform?: NodeJS.Platform; timeoutMs?: number; dismissLabel?: string; actionPrompt?: string } = {},
): Promise<NotifyResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { delivered: false, reason: 'non-windows' };

  const script = buildWindowsNotifyScript(title, body, {
    ...(options.dismissLabel && { dismissLabel: options.dismissLabel }),
    ...(options.actionPrompt && { actionPrompt: options.actionPrompt }),
  });
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const timeout = options.timeoutMs ?? 11_000;

  return new Promise<NotifyResult>((resolve) => {
    try {
      execFile(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-EncodedCommand',
          encoded,
        ],
        { timeout, windowsHide: true },
        (err) => {
          if (err) resolve({ delivered: false, reason: 'powershell-error' });
          else resolve({ delivered: true });
        },
      );
    } catch {
      resolve({ delivered: false, reason: 'spawn-error' });
    }
  });
}

async function fileStamp(filePath: string): Promise<string> {
  try {
    const s = await stat(filePath);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
}

async function snapshotSignature(dir: string, store: string, conversationId?: string): Promise<string> {
  const transcripts = (await findAntigravityTranscripts(dir))
    .filter((t) => !conversationId || t.conversationId === conversationId);
  const parts = await Promise.all(
    transcripts.map(async (t) => `${t.conversationId}=${await fileStamp(t.file)}`),
  );
  parts.push(`quota=${await fileStamp(agStoreFile(store))}`);
  return parts.join('|');
}

export interface WatchLoopOptions {
  dir: string;
  store: string;
  alert?: boolean;
  intervalMs?: number;
  thresholds?: Partial<WatchThresholds>;
  conversationId?: string;
  includeBench?: boolean;
  /** Ngôn ngữ hiển thị cảnh báo (`en` mặc định, hoặc `vi` qua `--lang vi` / `QUOTACAST_LANG=vi`). */
  lang?: Lang;
  signal?: AbortSignal;
  onLine?: (line: string) => void;
  notify?: (title: string, body: string, dismissLabel?: string, actionPrompt?: string) => Promise<NotifyResult | void> | NotifyResult | void;
}

/**
 * Vòng lặp theo dõi log Antigravity theo chu kỳ polling an toàn trên Windows.
 * Chỉ đọc lại file khi chữ ký `(mtimeMs, size)` thay đổi. Dừng sạch qua `AbortSignal`.
 */
export async function watchAntigravity(options: WatchLoopOptions): Promise<void> {
  const intervalMs = Math.max(100, options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS);
  const thresholds = resolveThresholds(options.thresholds);
  const watchLang = resolveWatchLang(options.lang);
  const write = options.onLine ?? ((line: string) => console.log(line));
  const notify = options.notify
    ?? ((title: string, body: string, dismissLabel?: string, actionPrompt?: string) =>
      sendWindowsAlert(title, body, {
        ...(dismissLabel && { dismissLabel }),
        ...(actionPrompt && { actionPrompt }),
      }));
  const tracker = new WatchTracker();

  const vi = watchLang === 'vi';
  const modeText = options.alert
    ? (vi ? 'bật báo động Windows + terminal' : 'Windows alert + terminal')
    : (vi ? 'chỉ terminal (thêm --alert để bật báo động Windows)' : 'terminal only (add --alert for Windows alert)');
  write(vi
    ? `[quotacast] Đang theo dõi ${options.dir} (${modeText} · đốt ≥ ${thresholds.maxBurnPct}%, lặp ≥ ${thresholds.maxStreak}, C₀ ≥ ${thousands(thresholds.maxC0)}, báo pin ${thresholds.lowQuotaLevels.join('/')}% · Ctrl+C để dừng)`
    : `[quotacast] Watching ${options.dir} (${modeText} · burn ≥ ${thresholds.maxBurnPct}%, streak ≥ ${thresholds.maxStreak}, C₀ ≥ ${thousands(thresholds.maxC0)}, low quota ${thresholds.lowQuotaLevels.join('/')}% · Ctrl+C to stop)`);

  let lastSig = '';
  let runningTick = false;

  const tick = async () => {
    if (runningTick || options.signal?.aborted) return;
    runningTick = true;
    try {
      const sig = await snapshotSignature(options.dir, options.store, options.conversationId);
      if (sig === lastSig) return;
      lastSig = sig;

      const [samples, report] = await Promise.all([
        readAgSamples(options.store),
        readAntigravityHistory(options.dir).catch(() => null),
      ]);
      if (!report) return;

      const now = new Date();
      const evalRes = evaluateActiveCommands(report, samples, {
        ...(options.conversationId && { conversationId: options.conversationId }),
        ...(options.includeBench && { includeBench: true }),
        thresholds,
        now,
      });
      const freshCmds = tracker.filterNew(evalRes);
      const freshLow = tracker.filterLowQuota(evalRes.groupQuotas, thresholds.lowQuotaLevels);
      const allFresh: AnyWatchAlert[] = [...freshCmds, ...freshLow];
      for (const alert of allFresh) {
        const formatted = formatWatchAlert(alert, watchLang, now);
        write(formatted.terminalLine);
        if (options.alert) {
          Promise.resolve(notify(formatted.title, formatted.body, formatted.dismissLabel, formatted.actionPrompt)).catch(() => { /* fallback an toàn */ });
        }
      }
    } catch {
      /* không để lỗi tạm thời làm dừng vòng lặp theo dõi */
    } finally {
      runningTick = false;
    }
  };

  await tick();
  if (options.signal?.aborted) return;

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => { void tick(); }, intervalMs);
    const finish = () => {
      clearInterval(timer);
      resolve();
    };
    if (options.signal) {
      if (options.signal.aborted) finish();
      else options.signal.addEventListener('abort', finish, { once: true });
    }
  });
}

export type { CommandRecord };
