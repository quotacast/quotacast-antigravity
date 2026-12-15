// Bản ghi lệnh: chỉ gồm mã, mốc giờ và con số. 4 loại token giữ riêng cho từng bước và từng lệnh.
import { isBenchName } from './bench.ts';
import type { ToolUse } from './actions.ts';
import { factsOf, wroteScript, type Facts } from './auto-label.ts';
import { draftLabel, intentOf, normalizeLabels, type Interaction, type Label, type Topic, type WorkType } from './labels.ts';
import type { Signals } from './signals.ts';
import type { CacheMiss, Compaction, Command, Reconcile, Report, SessionNotes, Step, TimelineTurn, ToolEnv, Usage } from './types.ts';
import { recentSteps } from './variables.ts';

const HOUR = 60 * 60 * 1000;

export interface AgentRecord {
  id: string;
  agentType: string;
  models: string[];
  /** Mã lệnh cha. */
  parent: string;
  steps: Step[];
  usage: Usage;
  usd: number;
  labels: Label[];
}

export interface CommandRecord {
  id: string;
  project: string;
  session: string;
  start: string;
  end: string;
  model: string;
  /** Ngữ cảnh bước đầu và phần đọc được từ đệm ở bước đó. */
  c0: number;
  firstRead: number;
  /** Bắt đầu khi đệm đã nguội (phiên mới hoặc nghỉ quá hạn đệm). */
  cold: boolean;
  /** Số bước, ngữ cảnh tăng mỗi bước (null nếu 1 bước), đầu ra mỗi bước của agent chính. */
  n: number;
  delta: number | null;
  o: number;
  endContext: number;
  lastStep: string;
  ttlMs: number;
  /** Tổng agent chính + agent con. */
  usage: Usage;
  usd: number;
  toolCalls: number;
  steps: Step[];
  agents: AgentRecord[];
  labels: Label[];
  /** Các trường dưới vắng ở bản tóm tắt cũ; chạy lệnh "hoc" để có. */
  tools?: ToolUse[];
  signals?: Signals;
  /** Ý định, kiểu tương tác, khu vực: CHỈ lấy từ dòng tam của agent. */
  intent?: WorkType | typeof NO_INTENT;
  interaction?: Interaction;
  topic?: Topic;
  lang?: 'vi' | 'en';
  effort?: string;
  env?: ToolEnv;
  images?: number;
  imagesEnd?: number;
  /** Nghỉ trước lệnh; null: lệnh đầu phiên. */
  idleMs?: number | null;
  /** Số bước giữa và chi phí giữa của tối đa 3 lệnh trước trong phiên; null: lệnh đầu phiên. */
  prevN?: number | null;
  prevUsd?: number | null;
  facts?: Facts;
  /** Tên phiên và dòng recap, chỉ lưu trên máy, tắt bằng save-text=off. */
  description?: { title?: string; recap?: string };
  interrupted: boolean;
  unpriced: boolean;
  /** Phiên này lệch với số Claude Code tự ghi. */
  missingData: boolean;
  /** Bản ghi thuộc phiên bài test (bench); mặc định bị loại khỏi lịch sử học dự báo. */
  bench?: boolean;
  /** Lệnh đang chạy dở (chưa có lượt trả lời chốt cuối cùng). */
  active?: boolean;
  /** Chuỗi bước liên tiếp dài nhất cùng gọi một tên công cụ (chỉ số, không lưu đối số). */
  maxToolStreak?: number;
  /** Số thông báo lỗi hệ thống phát sinh trong lệnh (chỉ đếm số). */
  systemErrors?: number;
}

export interface Digest {
  session: string;
  project: string;
  records: CommandRecord[];
  turns: TimelineTurn[];
  compactions: Compaction[];
  cacheMisses: CacheMiss[];
  reconcile?: Reconcile;
  notes?: SessionNotes;
}

export const usageOnly = (u: Usage): Usage =>
  ({ input: u.input, output: u.output, write5m: u.write5m, write1h: u.write1h, read: u.read, webSearches: u.webSearches });

export const NO_INTENT = 'chua-ro-y-dinh';

export const ttlOf = (s: Step) => (s.usage.write1h === 0 && s.usage.write5m > 0 ? 5 * 60 * 1000 : HOUR);

const recentUSD = (earlier: CommandRecord[]) => {
  const last = earlier.slice(-3).map((r) => r.usd).sort((a, b) => a - b);
  return last.length ? last[(last.length - 1) >> 1]! : null;
};

interface Around {
  previous: Step | undefined;
  earlier: CommandRecord[];
  missingData: boolean;
  cacheMisses: CacheMiss[];
  compactions: Compaction[];
}

function record(project: string, c: Command, around: Around): CommandRecord | null {
  const { previous } = around;
  const within = (list: { time: string }[]) => list.filter((x) => x.time >= c.start && x.time <= c.end).length;
  const tam = draftLabel(normalizeLabels(c.labels, wroteScript(c.tools)));
  const effort = c.steps[0]?.effort;
  const first = c.steps[0], last = c.steps[c.steps.length - 1];
  if (!first || !last) return null;
  const n = c.steps.length;
  return {
    id: c.id, project, session: c.sessionId, start: c.start, end: c.end, model: last.model,
    c0: first.context,
    firstRead: first.usage.read,
    cold: !previous || Date.parse(c.start) - Date.parse(previous.time) > ttlOf(previous),
    n,
    delta: n > 1 ? (last.context - first.context) / (n - 1) : null,
    o: c.steps.reduce((a, s) => a + s.output, 0) / n,
    endContext: last.context + last.output,
    lastStep: last.time,
    ttlMs: ttlOf(last),
    usage: usageOnly(c.totals),
    usd: c.totals.usd,
    toolCalls: c.totals.toolCalls,
    steps: c.steps,
    agents: c.agents.map((a) => ({
      id: a.id, agentType: a.agentType, models: a.models, parent: c.id, steps: a.steps,
      usage: usageOnly(a.totals), usd: a.totals.usd, labels: normalizeLabels(a.labels, wroteScript(c.tools)),
    })),
    labels: normalizeLabels(c.labels, wroteScript(c.tools)),
    tools: c.tools,
    signals: c.signals,
    intent: intentOf(tam?.type) ?? NO_INTENT,
    ...(tam?.interaction && { interaction: tam.interaction }),
    ...(tam?.topic && { topic: tam.topic as Topic }),
    ...(c.signals.lang && { lang: c.signals.lang }),
    ...(effort && { effort }),
    ...(c.env && { env: c.env }),
    images: c.images, imagesEnd: c.imagesEnd,
    idleMs: previous ? Math.max(0, Date.parse(c.start) - Date.parse(previous.time)) : null,
    prevN: recentSteps(around.earlier),
    prevUsd: recentUSD(around.earlier),
    facts: factsOf({
      tools: c.tools, steps: [...c.steps, ...c.agents.flatMap((a) => a.steps)], subagents: c.agents.length, webSearches: c.totals.webSearches,
      cacheMisses: within(around.cacheMisses), compacts: within(around.compactions),
      durationMs: c.durationMs || Math.max(0, Date.parse(c.end) - Date.parse(c.start)),
    }),
    interrupted: c.interrupted,
    unpriced: c.totals.unpricedTurns > 0,
    missingData: around.missingData,
    ...((c.bench || isBenchName(project) || isBenchName(c.sessionId)) && { bench: true }),
    ...(c.active && { active: true }),
    ...(c.maxToolStreak && { maxToolStreak: c.maxToolStreak }),
    ...(c.systemErrors && { systemErrors: c.systemErrors }),
  };
}

/** Chia báo cáo lịch sử thành bản tóm tắt theo phiên. */
export function digests(report: Report): Digest[] {
  const bySession = new Map<string, Digest>();
  const reconciles = new Map(report.reconciles.map((r) => [r.sessionId, r]));
  for (const p of report.projects) {
    const previous = new Map<string, Step>();
    for (const c of p.commands) {
      let d = bySession.get(c.sessionId);
      if (!d) {
        const reconcile = reconciles.get(c.sessionId);
        bySession.set(c.sessionId, d = {
          session: c.sessionId, project: p.key, records: [], turns: [],
          compactions: report.compactions.filter((x) => x.sessionId === c.sessionId),
          cacheMisses: report.cacheMisses.filter((x) => x.sessionId === c.sessionId),
          ...(reconcile && { reconcile }),
          ...(report.notes.has(c.sessionId) && { notes: report.notes.get(c.sessionId)! }),
        });
      }
      const r = record(p.key, c, {
        previous: previous.get(c.sessionId), earlier: d.records, missingData: d.reconcile?.missing ?? false,
        cacheMisses: d.cacheMisses, compactions: d.compactions,
      });
      if (!r) continue;
      previous.set(c.sessionId, c.steps[c.steps.length - 1]!);
      d.records.push(r);
    }
  }
  for (const t of report.timeline) bySession.get(t.sessionId)?.turns.push(t);
  const list = [...bySession.values()];
  for (const d of list) describe(d);
  return list;
}

/** Gắn tên phiên và recap viết trong lúc lệnh chạy (hoặc trước lệnh kế tiếp) làm mô tả. */
function describe(d: Digest) {
  d.records.forEach((r, i) => {
    const next = d.records[i + 1]?.start ?? '9999';
    const recap = d.notes?.recaps.filter((x) => x.time >= r.start && x.time < next).pop()?.text;
    const title = d.notes?.title;
    if (title || recap) r.description = { ...(title && { title }), ...(recap && { recap }) };
  });
}

/** Ý định của một lệnh: chỉ từ dòng tam của agent. Không có thì không chia nhóm. */
export const typeOf = (r: CommandRecord): WorkType | undefined => intentOf(draftLabel(r.labels)?.type);
