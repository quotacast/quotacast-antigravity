// Đọc lịch sử cục bộ của Antigravity (chỉ đọc transcript.jsonl, không mạng, không giữ nội dung).
// Đường dẫn mặc định: %USERPROFILE%\.gemini\antigravity\brain\<conversation-id>\.system_generated\logs\transcript.jsonl
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { BENCH_MARKER_FILE, isBenchName } from './bench.ts';
import { tokensOf } from './percent.ts';
import { costUSD } from './pricing.ts';
import { readSignals } from './signals.ts';
import type { CacheMiss, Command, Project, Report, Step, Totals, Usage } from './types.ts';

function emptyTotals(): Totals {
  return {
    input: 0, output: 0, write5m: 0, write1h: 0, read: 0, webSearches: 0,
    turns: 0, subagentTurns: 0, toolCalls: 0, usd: 0, unpricedTurns: 0,
  };
}

/** Chỉ tách ở "\n": readline của Node còn tách ở U+2028/U+2029 nằm trong nội dung. */
async function* lines(file: string): AsyncGenerator<string> {
  let parts: string[] = [];
  for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
    const pieces = (chunk as string).split('\n');
    if (pieces.length === 1) { parts.push(pieces[0]!); continue; }
    parts.push(pieces[0]!);
    yield parts.join('');
    for (let i = 1; i < pieces.length - 1; i++) yield pieces[i]!;
    parts = [pieces[pieces.length - 1]!];
  }
  yield parts.join('');
}

const TRANSCRIPT_NAME = 'transcript.jsonl';
const SYSTEM_DIR = '.system_generated';
const LOGS_DIR = 'logs';

export function defaultAntigravityDir(): string {
  return process.env.ANTIGRAVITY_BRAIN_DIR || path.join(homedir(), '.gemini', 'antigravity', 'brain');
}

export interface AntigravityTranscript {
  conversationId: string;
  file: string;
}

const IGNORABLE_FS_CODES = new Set(['ENOENT', 'EPERM', 'EACCES', 'ENOTDIR']);

async function safeLstat(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if (IGNORABLE_FS_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw error;
  }
}

async function safeReaddir(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (IGNORABLE_FS_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

function conversationIdForFile(file: string): string {
  const logsDir = path.dirname(file);
  const sysDir = path.dirname(logsDir);
  if (path.basename(logsDir) === LOGS_DIR && path.basename(sysDir) === SYSTEM_DIR) {
    return path.basename(path.dirname(sysDir)) || 'antigravity';
  }
  return path.basename(logsDir) || 'antigravity';
}

/**
 * Quét và CHỈ chọn các file `transcript.jsonl` tại `<root>/<conversation-id>/.system_generated/logs/transcript.jsonl`
 * (hoặc khi người dùng trỏ trực tiếp tới thư mục hội thoại, thư mục logs, hay file `transcript.jsonl`).
 * Tuyệt đối không đọc `transcript_full.jsonl` hay các file khác; bỏ qua symlink và thư mục không có quyền đọc.
 */
export async function findAntigravityTranscripts(rootPath = defaultAntigravityDir()): Promise<AntigravityTranscript[]> {
  const resolved = path.resolve(rootPath);
  const stat = await safeLstat(resolved);
  if (!stat || stat.isSymbolicLink()) return [];

  if (stat.isFile()) {
    if (path.basename(resolved) !== TRANSCRIPT_NAME) return [];
    return [{ conversationId: conversationIdForFile(resolved), file: resolved }];
  }
  if (!stat.isDirectory()) return [];

  // Trường hợp 1: trỏ thẳng vào thư mục chứa transcript.jsonl (ví dụ .../.system_generated/logs).
  const direct = path.join(resolved, TRANSCRIPT_NAME);
  const directStat = await safeLstat(direct);
  if (directStat && !directStat.isSymbolicLink() && directStat.isFile()) {
    return [{ conversationId: conversationIdForFile(direct), file: direct }];
  }

  // Trường hợp 2: trỏ thẳng vào một thư mục <conversation-id>.
  const nested = path.join(resolved, SYSTEM_DIR, LOGS_DIR, TRANSCRIPT_NAME);
  const nestedStat = await safeLstat(nested);
  if (nestedStat && !nestedStat.isSymbolicLink() && nestedStat.isFile()) {
    return [{ conversationId: path.basename(resolved) || 'antigravity', file: nested }];
  }

  // Trường hợp 3 (mặc định): quét <root>/<conversation-id>/.system_generated/logs/transcript.jsonl.
  const found: AntigravityTranscript[] = [];
  const entries = (await safeReaddir(resolved)).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    const candidate = path.join(resolved, e.name, SYSTEM_DIR, LOGS_DIR, TRANSCRIPT_NAME);
    const candidateStat = await safeLstat(candidate);
    if (candidateStat && !candidateStat.isSymbolicLink() && candidateStat.isFile()) {
      found.push({ conversationId: e.name, file: candidate });
    }
  }
  return found;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

interface Turn {
  model: string;
  usage: Usage;
  time: string;
  toolCalls: number;
  /** Chỉ tên công cụ tạm trong bộ nhớ để tính maxToolStreak; tuyệt đối không giữ args hay lưu ra đĩa. */
  toolNames: string[];
  project: ProjectDraft;
  command: Command | undefined;
  key: string;
  sessionId: string;
}

function readToolNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
      const n = (item as { name: string }).name.trim();
      if (n) names.push(n);
    }
  }
  return names;
}

function computeMaxToolStreak(steps: { time: string; toolNames: string[] }[]): number {
  const ordered = [...steps].sort((a, b) => a.time.localeCompare(b.time));
  let prev = new Map<string, number>();
  let best = 0;
  for (const s of ordered) {
    const next = new Map<string, number>();
    for (const name of new Set(s.toolNames)) {
      const len = (prev.get(name) ?? 0) + 1;
      next.set(name, len);
      if (len > best) best = len;
    }
    prev = next;
  }
  return best;
}

interface ProjectDraft {
  key: string;
  commands: Command[];
}

function add(target: Totals, turn: Turn, usd: number | null) {
  const u = turn.usage;
  target.input += u.input;
  target.output += u.output;
  target.write5m += u.write5m;
  target.write1h += u.write1h;
  target.read += u.read;
  target.webSearches += u.webSearches;
  target.turns++;
  target.toolCalls += turn.toolCalls;
  if (usd === null) target.unpricedTurns++;
  else target.usd += usd;
}

const localDay = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toLocaleDateString('sv-SE') : '';
};

function findAntigravityCacheMisses(commands: Command[]): CacheMiss[] {
  const bySession = new Map<string, Step[]>();
  for (const c of commands) bySession.set(c.sessionId, [...(bySession.get(c.sessionId) ?? []), ...c.steps]);
  const misses: CacheMiss[] = [];
  for (const [sessionId, steps] of bySession) {
    steps.sort((a, b) => a.time.localeCompare(b.time));
    for (let i = 1; i < steps.length; i++) {
      const before = steps[i - 1]!, now = steps[i]!;
      if (before.context <= 0) continue;
      if (now.usage.read >= before.context / 2 || now.usage.input <= before.context / 2) continue;
      misses.push({
        sessionId,
        time: now.time,
        written: now.usage.input,
        expected: before.context,
        gapSeconds: Math.round((Date.parse(now.time) - Date.parse(before.time)) / 1000),
        modelChanged: before.model !== now.model,
      });
    }
  }
  return misses.sort((a, b) => a.time.localeCompare(b.time));
}

export async function readAntigravityHistory(rootDir = defaultAntigravityDir()): Promise<Report> {
  const transcripts = await findAntigravityTranscripts(rootDir);
  const turns = new Map<string, Turn>();
  const drafts: ProjectDraft[] = [];
  let files = 0, badLines = 0, duplicateLines = 0, anonymous = 0;

  for (const { conversationId, file } of transcripts) {
    const project: ProjectDraft = { key: conversationId, commands: [] };
    drafts.push(project);
    let current: Command | undefined;
    let cmdSeq = 0;

    // Nhận diện phiên bài test: theo tên hội thoại hoặc file đánh dấu `.quotacast-bench` trong thư mục hội thoại.
    const logsDir = path.dirname(file);
    const sysDir = path.dirname(logsDir);
    const convDir = path.basename(logsDir) === LOGS_DIR && path.basename(sysDir) === SYSTEM_DIR ? path.dirname(sysDir) : logsDir;
    const convBench = isBenchName(conversationId) || !!(await safeLstat(path.join(convDir, BENCH_MARKER_FILE)));

    try {
      files++;
      for await (const line of lines(file)) {
        if (!line.trim()) continue;
        let r: any;
        // Không in lỗi JSON.parse vì có thể chứa nội dung người dùng.
        try { r = JSON.parse(line); } catch { badLines++; continue; }
        if (!r || typeof r !== 'object') { badLines++; continue; }

        if (r.type === 'USER_INPUT') {
          if (current) delete current.active;
          cmdSeq++;
          const time = str(r.created_at);
          const stepPart = typeof r.step_index === 'number' && Number.isFinite(r.step_index) ? r.step_index : cmdSeq;
          const isBench = convBench || r.bench === true;
          current = {
            id: `${conversationId}#${stepPart}`,
            sessionId: conversationId,
            start: time,
            end: time,
            totals: emptyTotals(),
            // Chỉ tính các con số tín hiệu trong bộ nhớ; không giữ văn bản gốc.
            signals: readSignals(r.content),
            steps: [],
            agents: [],
            labels: [],
            tools: [],
            interrupted: false,
            images: 0,
            imagesEnd: 0,
            durationMs: 0,
            ...(isBench && { bench: true }),
          };
          project.commands.push(current);
          continue;
        }

        if (r.source !== 'MODEL' || r.type !== 'PLANNER_RESPONSE') {
          if (current && r.source === 'SYSTEM' && r.type === 'ERROR_MESSAGE') {
            current.systemErrors = (current.systemErrors ?? 0) + 1;
          }
          if (current && r.status === 'RUNNING') current.active = true;
          continue;
        }

        const toolCalls = Array.isArray(r.tool_calls) ? r.tool_calls.length : 0;
        const toolNames = readToolNames(r.tool_calls);
        if (current) {
          if (r.status === 'CANCELLED' || r.status === 'INTERRUPTED') {
            current.interrupted = true;
            delete current.active;
          } else if (r.status === 'ERROR' || r.status === 'FAILED') {
            delete current.active;
          } else if (r.status === 'RUNNING' || toolCalls > 0) {
            current.active = true;
          } else if (r.status === 'DONE') {
            delete current.active;
          }
        }

        const usage: Usage = {
          input: num(r.input_tokens),
          output: num(r.output_tokens),
          write5m: 0,
          write1h: 0,
          read: num(r.cache_read_tokens),
          webSearches: 0,
        };
        if (tokensOf(usage) === 0) continue;

        const time = str(r.created_at);
        const model = str(r.model) || '(không rõ)';
        const stepId = typeof r.step_index === 'number' && Number.isFinite(r.step_index)
          ? String(r.step_index)
          : str(r.step_index);
        const key = stepId ? `${conversationId}\u0000${stepId}` : `dong-${anonymous++}`;

        const seen = turns.get(key);
        if (seen) {
          duplicateLines++;
          if (usage.output > seen.usage.output || (usage.output === seen.usage.output && tokensOf(usage) > tokensOf(seen.usage))) {
            seen.usage = usage;
          }
          if (toolCalls > seen.toolCalls) {
            seen.toolCalls = toolCalls;
            seen.toolNames = toolNames;
          }
          if (time > seen.time) seen.time = time;
          if (model !== '(không rõ)') seen.model = model;
          continue;
        }

        turns.set(key, {
          model,
          usage,
          time,
          toolCalls,
          toolNames,
          project,
          command: current,
          key,
          sessionId: conversationId,
        });
      }
    } catch (error) {
      if (IGNORABLE_FS_CODES.has((error as NodeJS.ErrnoException).code ?? '')) {
        files--;
        continue;
      }
      throw error;
    }
  }

  const timeline: Report['timeline'] = [];
  const totals = emptyTotals();
  const models = new Map<string, Totals>();
  const projects = new Map<ProjectDraft, Project & { days: Set<string> }>();
  for (const d of drafts) {
    projects.set(d, {
      key: d.key,
      name: d.key.slice(0, 8),
      sessions: 1,
      activeDays: 0,
      last: '',
      commands: d.commands,
      outside: emptyTotals(),
      totals: emptyTotals(),
      days: new Set(),
    });
  }

  const cmdToolSteps = new Map<Command, { time: string; toolNames: string[] }[]>();
  for (const turn of turns.values()) {
    const usd = costUSD(turn.model, turn.usage, false);
    const project = projects.get(turn.project)!;
    let modelTotals = models.get(turn.model);
    if (!modelTotals) models.set(turn.model, modelTotals = emptyTotals());
    add(totals, turn, usd);
    add(modelTotals, turn, usd);
    add(project.totals, turn, usd);
    add(turn.command ? turn.command.totals : project.outside, turn, usd);

    if (turn.time) {
      timeline.push({
        time: turn.time,
        usd: usd ?? 0,
        key: turn.key,
        sessionId: turn.sessionId,
        commandId: turn.command?.id ?? '',
        model: turn.model,
        usage: turn.usage,
      });
    }

    if (turn.command) {
      const u = turn.usage;
      const step: Step = {
        time: turn.time,
        model: turn.model,
        context: u.input + u.write5m + u.write1h + u.read,
        output: u.output,
        usage: u,
        usd,
        calls: turn.toolCalls,
      };
      turn.command.steps.push(step);
      let list = cmdToolSteps.get(turn.command);
      if (!list) cmdToolSteps.set(turn.command, list = []);
      list.push({ time: turn.time, toolNames: turn.toolNames });
      if (turn.time) {
        if (!turn.command.start || turn.time < turn.command.start) turn.command.start = turn.time;
        if (turn.time > turn.command.end) turn.command.end = turn.time;
      }
    }

    if (turn.time) {
      const day = localDay(turn.time);
      if (day) project.days.add(day);
      if (turn.time > project.last) project.last = turn.time;
    }
  }
  for (const [cmd, steps] of cmdToolSteps) {
    const streak = computeMaxToolStreak(steps);
    if (streak >= 2) cmd.maxToolStreak = streak;
  }

  const list = [...projects.values()]
    .filter((p) => p.totals.turns > 0)
    .map(({ days, ...p }): Project => ({
      ...p,
      activeDays: days.size,
      commands: p.commands
        .filter((c) => c.totals.turns > 0)
        .sort((a, b) => a.start.localeCompare(b.start))
        .map((c) => (c.steps.sort((a, b) => a.time.localeCompare(b.time)), c)),
    }))
    .sort((a, b) =>
      (b.totals.usd - a.totals.usd)
      || (tokensOf(b.totals) - tokensOf(a.totals))
      || b.last.localeCompare(a.last));

  timeline.sort((a, b) => a.time.localeCompare(b.time));
  const cacheMisses = findAntigravityCacheMisses(list.flatMap((p) => p.commands));
  return {
    projects: list,
    models,
    totals,
    files,
    badLines,
    duplicateLines,
    compactions: [],
    cacheMisses,
    reconciles: [],
    notes: new Map(),
    timeline,
  };
}
