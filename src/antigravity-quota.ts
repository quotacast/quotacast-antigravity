// Hạn mức Antigravity đọc từ JSON của `agy usage --json` do người dùng pipe vào stdin.
// 100% cục bộ: KHÔNG gọi mạng, KHÔNG tự chạy lệnh `agy`.
// Lưu tách riêng tại han-muc-antigravity.jsonl trong kho cục bộ (~/.token-forecast).
// Quy tắc riêng tư: chỉ trích tên nhóm mô hình, mã cửa sổ, % đã dùng và mốc reset; bỏ mọi trường khác.
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { isBenchEnv } from './bench.ts';

export interface AgBucket {
  /** Mã cửa sổ từ agy, ví dụ: gemini-5h, gemini-weekly, 3p-5h, 3p-weekly. */
  id: string;
  /** Loại cửa sổ: '5h' | 'weekly'. */
  window: string;
  /** Phần trăm hạn mức đã dùng (0..100), giữ độ chính xác số thực: (1 - remaining_fraction) * 100. */
  used: number;
  /** Giờ đặt lại (giây Unix). Lược bỏ khi còn 100% (agy không trả về reset_time). */
  resetsAt?: number;
}

export interface AgGroup {
  /** Tên nhóm mô hình, ví dụ: "Gemini Models", "Claude and GPT models". */
  name: string;
  fiveHour?: AgBucket;
  weekly?: AgBucket;
}

export interface AgQuotaSample {
  provider: 'antigravity';
  time: string;
  groups: AgGroup[];
  /** Mốc ghi trong phiên bài test (bench): mặc định không dùng cho lịch sử thật. */
  bench?: boolean;
}

const BUCKET_KEYS = ['fiveHour', 'weekly'] as const;
type BucketKey = (typeof BUCKET_KEYS)[number];
const EPS = 1e-9;

export const agStoreFile = (dir: string) => path.join(dir, 'han-muc-antigravity.jsonl');

function bucketKind(raw: any): BucketKey | undefined {
  const win = typeof raw?.window === 'string' ? raw.window.toLowerCase() : '';
  const id = typeof raw?.id === 'string' ? raw.id.toLowerCase() : '';
  if (win === '5h' || win === 'five_hour' || id.endsWith('-5h')) return 'fiveHour';
  if (win === 'weekly' || win === '7d' || win === 'seven_day' || id.endsWith('-weekly')) return 'weekly';
  return undefined;
}

function readBucket(raw: any): { kind: BucketKey; bucket: AgBucket } | null {
  if (!raw || typeof raw !== 'object') return null;
  const kind = bucketKind(raw);
  if (!kind) return null;
  const rem = raw.remaining_fraction;
  if (typeof rem !== 'number' || !Number.isFinite(rem) || rem < 0 || rem > 1) return null;
  const used = rem === 1 ? 0 : rem === 0 ? 100 : (1 - rem) * 100;
  let resetsAt: number | undefined;
  if (typeof raw.reset_time === 'string' && raw.reset_time.trim()) {
    const ms = Date.parse(raw.reset_time);
    if (Number.isFinite(ms) && ms > 0) resetsAt = Math.floor(ms / 1000);
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : kind;
  const window = typeof raw.window === 'string' && raw.window.trim() ? raw.window.trim() : (kind === 'fiveHour' ? '5h' : 'weekly');
  return {
    kind,
    bucket: {
      id,
      window,
      used,
      ...(resetsAt !== undefined && { resetsAt }),
    },
  };
}

/**
 * Trích số hạn mức từ đầu ra JSON của `agy usage --json`.
 * Trả về null nếu JSON hỏng, status lỗi hoặc không có bucket hạn mức hợp lệ nào.
 */
export function parseAgUsage(text: string, now: Date, options: { bench?: boolean } = {}): AgQuotaSample | null {
  let data: any;
  // Không in lỗi JSON.parse để tránh lộ nội dung đầu vào.
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; }
  if (!data || typeof data !== 'object') return null;
  if (typeof data.status === 'string' && data.status.toUpperCase() !== 'SUCCESS') return null;

  const rawGroups = data.command?.data?.groups;
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) return null;

  const groups: AgGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== 'object' || typeof g.name !== 'string' || !g.name.trim()) continue;
    if (!Array.isArray(g.buckets)) continue;
    let fiveHour: AgBucket | undefined;
    let weekly: AgBucket | undefined;
    for (const b of g.buckets) {
      const parsed = readBucket(b);
      if (!parsed) continue;
      if (parsed.kind === 'fiveHour') fiveHour = parsed.bucket;
      else weekly = parsed.bucket;
    }
    if (fiveHour || weekly) {
      groups.push({
        name: g.name.trim(),
        ...(fiveHour && { fiveHour }),
        ...(weekly && { weekly }),
      });
    }
  }
  if (!groups.length) return null;
  const bench = options.bench === true || isBenchEnv();
  return { provider: 'antigravity', time: now.toISOString(), groups, ...(bench && { bench: true }) };
}

export async function readAgSamples(dir: string, options: { includeBench?: boolean } = {}): Promise<AgQuotaSample[]> {
  let text: string;
  try {
    text = await readFile(agStoreFile(dir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const samples: AgQuotaSample[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line);
      if (s?.provider === 'antigravity' && typeof s.time === 'string' && Array.isArray(s.groups) && (options.includeBench || !s.bench)) {
        samples.push(s);
      }
    } catch { /* dòng ghi dở: bỏ qua */ }
  }
  return samples;
}

/**
 * Lấy trạng thái hiện hành của một bucket (`fiveHour` hoặc `weekly`) thuộc một nhóm mô hình.
 * - Bỏ qua cửa sổ có `resetsAt` đã trôi qua.
 * - Trong cùng một cửa sổ đang chạy, ưu tiên `resetsAt` mới nhất, rồi `used` cao nhất.
 * - Nếu không có cửa sổ có `resetsAt` đang chạy, giữ mẫu chưa kích hoạt đồng hồ (`resetsAt` rỗng) mới nhất.
 */
export function currentAgBucket(samples: AgQuotaSample[], groupName: string, key: BucketKey, now: Date): AgBucket | undefined {
  let bestTimed: (AgBucket & { resetsAt: number }) | undefined;
  let bestUntimed: { time: string; bucket: AgBucket } | undefined;
  const nowMs = now.getTime();

  for (const s of samples) {
    if (s.bench) continue;
    const g = s.groups.find((x) => x.name === groupName);
    const b = g?.[key];
    if (!b) continue;
    const { resetsAt } = b;
    if (resetsAt !== undefined) {
      if (resetsAt * 1000 <= nowMs) continue;
      if (!bestTimed || resetsAt > bestTimed.resetsAt || (resetsAt === bestTimed.resetsAt && b.used > bestTimed.used)) {
        bestTimed = { ...b, resetsAt };
      }
    } else if (!bestUntimed || s.time >= bestUntimed.time) {
      bestUntimed = { time: s.time, bucket: b };
    }
  }
  return bestTimed ?? bestUntimed?.bucket;
}

export function currentAgGroups(samples: AgQuotaSample[], now: Date): AgGroup[] {
  const names: string[] = [];
  for (const s of samples) {
    if (s.bench) continue;
    for (const g of s.groups) {
      if (!names.includes(g.name)) names.push(g.name);
    }
  }
  return names.map((name) => {
    const fiveHour = currentAgBucket(samples, name, 'fiveHour', now);
    const weekly = currentAgBucket(samples, name, 'weekly', now);
    return {
      name,
      ...(fiveHour && { fiveHour }),
      ...(weekly && { weekly }),
    };
  });
}

function isBucketNew(next: AgBucket, best: AgBucket | undefined): boolean {
  if (!best) return true;
  if (next.resetsAt !== undefined && best.resetsAt === undefined) return true;
  if (next.resetsAt !== undefined && best.resetsAt !== undefined) {
    return next.resetsAt > best.resetsAt || (next.resetsAt === best.resetsAt && next.used > best.used + EPS);
  }
  if (next.resetsAt === undefined && best.resetsAt === undefined) {
    return next.used > best.used + EPS;
  }
  return false;
}

/** Chỉ ghi khi có thay đổi mới (nhóm mới, cửa sổ mới hoặc % tăng). Trả về true nếu đã ghi. */
export async function saveAgSample(dir: string, sample: AgQuotaSample): Promise<boolean> {
  if (sample.bench) {
    await mkdir(dir, { recursive: true });
    await appendFile(agStoreFile(dir), `${JSON.stringify(sample)}\n`, 'utf8');
    return true;
  }
  const old = await readAgSamples(dir);
  const now = new Date(sample.time);
  const isNews = sample.groups.some((g) =>
    BUCKET_KEYS.some((key) => {
      const next = g[key];
      if (!next) return false;
      return isBucketNew(next, currentAgBucket(old, g.name, key, now));
    }),
  );
  if (!isNews) return false;
  await mkdir(dir, { recursive: true });
  await appendFile(agStoreFile(dir), `${JSON.stringify(sample)}\n`, 'utf8');
  return true;
}

function formatPct(v: number, lang: 'vi' | 'en'): string {
  const clamped = Math.max(0, Math.min(100, v));
  let rounded: number;
  if (clamped === 0 || clamped === 100) rounded = clamped;
  else if (clamped < 0.1) rounded = Math.round(clamped * 100) / 100;
  else rounded = Math.round(clamped * 10) / 10;
  const text = String(rounded);
  return `${lang === 'vi' ? text.replace('.', ',') : text}%`;
}

const localDateTime = (resetsAt: number) => new Date(resetsAt * 1000).toLocaleString('sv-SE').slice(0, 16);

const PIPE_HINT = 'agy usage --json | node src/cli.ts log-quota';

/** Dòng ngắn cho lệnh `log-quota`. */
export function agStatusLine(samples: AgQuotaSample[], now: Date, lang: 'vi' | 'en' = 'en'): string {
  const vi = lang === 'vi';
  const groups = currentAgGroups(samples, now);
  if (!groups.length) {
    return vi
      ? `Antigravity: chưa có số hạn mức (pipe: ${PIPE_HINT})`
      : `Antigravity: no quota data yet (pipe: ${PIPE_HINT})`;
  }
  const parts = groups.map((g) => {
    const segs: string[] = [];
    if (g.fiveHour) {
      const reset = g.fiveHour.resetsAt !== undefined
        ? ` (${vi ? 'đặt lại' : 'resets'} ${localDateTime(g.fiveHour.resetsAt).slice(11)})`
        : '';
      segs.push(`5h ${formatPct(g.fiveHour.used, lang)}${reset}`);
    }
    if (g.weekly) {
      segs.push(`${vi ? 'tuần' : 'week'} ${formatPct(g.weekly.used, lang)}`);
    }
    return segs.length ? `${g.name}: ${segs.join(' · ')}` : `${g.name}: ${vi ? 'hết cửa sổ cũ' : 'expired'}`;
  });
  return `Antigravity · ${parts.join(' | ')}`;
}

/** Báo cáo đầy đủ cho lệnh `quota`. */
export function agQuotaReport(samples: AgQuotaSample[], now: Date, lang: 'vi' | 'en' = 'en'): string {
  const vi = lang === 'vi';
  if (!samples.length) {
    return vi
      ? [
        'Chưa ghi được số hạn mức Antigravity nào.',
        'Hãy pipe dữ liệu từ `agy` vào (quotacast chỉ đọc stdin, không tự gọi mạng):',
        `  ${PIPE_HINT}`,
      ].join('\n')
      : [
        'No Antigravity quota numbers recorded yet.',
        'Pipe data from `agy` via stdin (quotacast never makes network calls):',
        `  ${PIPE_HINT}`,
      ].join('\n');
  }

  const line = (label: string, b: AgBucket | undefined) => {
    if (!b) return `  ${label}: ${vi ? 'chưa có số cho cửa sổ hiện tại' : 'no number for the current window'}`;
    const left = Math.max(0, 100 - b.used);
    const reset = b.resetsAt !== undefined
      ? (vi ? `, đặt lại ${localDateTime(b.resetsAt)}` : `, resets ${localDateTime(b.resetsAt)}`)
      : (vi ? ' (chưa kích hoạt đồng hồ reset)' : ' (reset timer not started)');
    return vi
      ? `  ${label}: đã dùng ${formatPct(b.used, lang)}, còn ${formatPct(left, lang)}${reset}`
      : `  ${label}: ${formatPct(b.used, lang)} used, ${formatPct(left, lang)} left${reset}`;
  };

  const groups = currentAgGroups(samples, now);
  const out: string[] = [vi ? 'Hạn mức Antigravity (theo nhóm mô hình):' : 'Antigravity quota (by model group):'];
  for (const g of groups) {
    out.push('');
    out.push(`${g.name}:`);
    out.push(line(vi ? 'Hạn mức 5 giờ' : '5-hour limit', g.fiveHour));
    out.push(line(vi ? 'Hạn mức tuần ' : 'Weekly limit', g.weekly));
  }
  const last = new Date(samples[samples.length - 1]!.time).toLocaleString('sv-SE').slice(0, 16);
  out.push(
    '',
    vi
      ? `Số mới nhất ghi lúc ${last}. Đã ghi ${samples.length} lần thay đổi.`
      : `Latest number recorded at ${last}. ${samples.length} changes recorded.`,
    vi
      ? 'Nguồn: dữ liệu pipe từ `agy usage --json` qua stdin (lưu riêng tại han-muc-antigravity.jsonl).'
      : 'Source: piped from `agy usage --json` via stdin (stored separately in han-muc-antigravity.jsonl).',
  );
  return out.join('\n');
}
