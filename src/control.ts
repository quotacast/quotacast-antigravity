// Lệnh điều khiển cấu hình cục bộ (dùng cho `config` / `cau-hinh`). Chạy hoàn toàn trên máy.
import { clean, configFile, readConfig, type Config } from './config.ts';
import { readJson, scrubStore, writeJson } from './store.ts';

/** Tên tiếng Anh → tên lưu trong file cấu hình. Tên tiếng Việt vẫn dùng được. */
export const KEYS: Record<string, keyof Config> = {
  'language': 'ngon_ngu',
  'big-command': 'nguong_lenh_lon',
  'battery': 'muc_pin',
  'bloat-points': 'phinh_diem',
  'bloat-ratio': 'phinh_ty_le',
  'group-min': 'nhom_toi_thieu',
  'save-text': 'luu_chu',
};

/** Tên tiếng Việt cũ là tên phụ. */
export const ALIASES: Record<string, string> = {
  'cau-hinh': 'config',
  'han-muc': 'quota',
  'ghi-han-muc': 'log-quota',
  'benh': 'diagnose',
  'sau-lenh': 'review',
  'theo-doi': 'watch',
};

export interface Result { ok: boolean; text: string }

function parseValue(key: keyof Config, raw: string): unknown {
  if (raw === 'on') return true;
  if (raw === 'off') return key === 'muc_pin' ? [] : false;
  if (key === 'muc_pin' && /^\d+(,\d+)*$/.test(raw)) return raw.split(',').map(Number);
  try { return JSON.parse(raw); } catch { return raw; }
}

const listing = (config: Config) => Object.entries(KEYS)
  .map(([english, key]) => `  ${english.padEnd(15)} = ${JSON.stringify(config[key]).padEnd(8)} (${key})`).join('\n');

const NAMES: Partial<Record<keyof Config, [string, string]>> = {
  ngon_ngu: ['ngôn ngữ', 'language'],
  nguong_lenh_lon: ['ngưỡng lệnh lớn', 'big-command threshold'],
  muc_pin: ['mức báo pin yếu', 'battery warning levels'],
  phinh_diem: ['ngưỡng phình theo điểm %', 'bloat threshold in points'],
  phinh_ty_le: ['ngưỡng phình theo tỷ lệ', 'bloat threshold ratio'],
  nhom_toi_thieu: ['số lệnh tối thiểu mỗi nhóm', 'minimum group size'],
  luu_chu: ['lưu chữ trên máy (save-text)', 'local text saving (save-text)'],
};

/** Một câu ngắn xác nhận giá trị vừa đổi. */
function changed(config: Config, key: keyof Config): string {
  const vi = config.ngon_ngu === 'vi';
  const name = (NAMES[key] ?? [key, key])[vi ? 0 : 1], value = config[key];
  const off = value === false || (Array.isArray(value) && !value.length);
  if (off || value === true) return vi ? `Đã ${off ? 'tắt' : 'bật'} ${name}.` : `Turned ${off ? 'off' : 'on'} the ${name}.`;
  const shown = Array.isArray(value) ? value.join(', ')
    : key === 'ngon_ngu' ? (vi ? 'tiếng Việt' : 'English')
    : vi ? String(value).replace('.', ',') : String(value);
  return vi ? `Đã đổi ${name} thành ${shown}.` : `Changed the ${name} to ${shown}.`;
}

/** Trả về khóa vừa đổi, hoặc null nếu khóa hay giá trị không hợp lệ. */
async function setValue(store: string, change: string): Promise<keyof Config | null> {
  const at = change.indexOf('=');
  if (at < 1) return null;
  const name = change.slice(0, at).trim();
  const key = Object.hasOwn(KEYS, name) ? KEYS[name] : Object.values(KEYS).find((k) => k === name);
  if (!key) return null;
  const value = parseValue(key, change.slice(at + 1).trim());
  const saved = await readJson<Record<string, unknown>>(configFile(store), {});
  const next = { ...saved, [key]: value };
  if (JSON.stringify(clean(next)[key]) !== JSON.stringify(value)) return null;
  await writeJson(configFile(store), next);
  return key;
}

export function help(lang: Config['ngon_ngu']): string {
  return lang === 'vi'
    ? 'Lệnh: config · config <khóa>=<giá trị> (ví dụ language=vi, big-command=0.25)'
    : 'Commands: config · config <key>=<value> (e.g. language=vi, big-command=0.25)';
}

export async function runControl(words: string[], store: string): Promise<Result> {
  const [first = '', ...rest] = words;
  const command = Object.hasOwn(ALIASES, first) ? ALIASES[first]! : first;
  const config = await readConfig(store);
  const vi = () => config.ngon_ngu === 'vi';
  const invalid = () => ({ ok: false, text: `${vi() ? 'Không hiểu lệnh, mục hoặc giá trị.' : 'Unknown command, key or value.'} ${help(config.ngon_ngu)}` });

  if (command === 'config') {
    if (rest.length) {
      const key = await setValue(store, rest.join(''));
      if (!key) return invalid();
      if (key === 'luu_chu' && !(await readConfig(store)).luu_chu) await scrubStore(store);
      return { ok: true, text: changed(await readConfig(store), key) };
    }
    return { ok: true, text: `${configFile(store)}\n${listing(config)}` };
  }
  return invalid();
}
