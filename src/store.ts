// Kho của quotacast trên máy (mặc định ~/.token-forecast). Chỉ chứa mã và con số.
// Lịch sử của Antigravity chỉ được đọc.
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { readConfig } from './config.ts';
import type { Label } from './labels.ts';
import { digests, type Digest } from './records.ts';
import type { Report } from './types.ts';

export function defaultStoreDir(): string {
  return process.env.TOKEN_FORECAST_DIR || path.join(homedir(), '.token-forecast');
}

const sessionDir = (store: string) => path.join(store, 'phien');
const safe = (name: string) => name.replace(/[^\p{L}\p{N}_-]/gu, '_').slice(0, 100);

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; } catch { return fallback; }
}

/** Ghi qua file tạm rồi đổi tên, để lệnh chạy song song không đọc phải file ghi dở. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(temp, JSON.stringify(value), 'utf8');
  try { await rename(temp, file); } catch (error) { await rm(temp, { force: true }); throw error; }
}

const noNote = (labels: Label[]) => labels.map(({ note: _note, ...rest }) => rest);

/** Bỏ mọi chữ tự do (tên phiên, recap, mô tả agent ghi); giữ số, mã và con trỏ. */
export function withoutText({ notes, ...d }: Digest): Digest {
  return {
    ...d,
    ...(notes && { notes: { recaps: [], summaries: notes.summaries } }),
    records: d.records.map(({ description: _description, ...r }) => ({ ...r, labels: noNote(r.labels), agents: r.agents.map((a) => ({ ...a, labels: noNote(a.labels) })) })),
  };
}

async function save(store: string, list: Digest[]) {
  const keep = (await readConfig(store)).luu_chu;
  for (const d of list) await writeJson(path.join(sessionDir(store), `${safe(d.session)}.json`), keep ? d : withoutText(d));
}

/** Ghi lại mọi bản tóm tắt đã lưu mà không còn chữ tự do (khi người dùng tắt save-text). */
export async function scrubStore(store: string) {
  await save(store, await readDigests(store));
}

/** Ghi bản tóm tắt mọi phiên từ một báo cáo lịch sử Antigravity. */
export async function learnReport(report: Report, store: string): Promise<Digest[]> {
  const list = digests(report);
  await save(store, list);
  return list;
}

export async function readDigests(store: string): Promise<Digest[]> {
  let names: string[];
  try { names = await readdir(sessionDir(store)); } catch { return []; }
  const list = await Promise.all(names.filter((n) => n.endsWith('.json'))
    .map((n) => readJson<Digest | null>(path.join(sessionDir(store), n), null)));
  return list.filter((d): d is Digest => Array.isArray(d?.records));
}
