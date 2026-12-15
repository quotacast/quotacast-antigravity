#!/usr/bin/env node
// Đồng bộ tự động các khối thông số tĩnh từ mã nguồn vào docs/01-ke-hoach.md và docs/02-ky-thuat.md.
// 0 thư viện ngoài, 0 gọi mạng, không chạy npm test bên trong (tránh vòng lặp đệ quy).
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULTS } from '../src/config.ts';
import { ALIASES, KEYS } from '../src/control.ts';
import { CALIBRATION, MIN_ALL, MIN_ANY, MIN_GROUP, WIDE } from '../src/forecast.ts';
import { INTERACTIONS, TOPICS, TYPES } from '../src/labels.ts';
import { MIN_ROUGH, MIN_WEIGHTS } from '../src/percent.ts';
import { MODELS } from '../src/pricing.ts';
import { PROVEN } from '../src/variables.ts';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DOC_FILES = ['docs/01-ke-hoach.md', 'docs/02-ky-thuat.md'] as const;

/** Mô tả dự phòng cho các file không có dòng comment mô tả ở đầu file. */
const FILE_FALLBACK_DESC: Record<string, string> = {
  'cli.ts': 'Điểm vào dòng lệnh (CLI): phân tích cờ `--dir`, `--conversation`, `--prompt`, `--kho`, `--bench` và điều phối các lệnh Antigravity.',
  'format.ts': 'Định dạng bảng dự án, bảng lệnh và bảng mô hình ra terminal (chỉ số, không nội dung).',
  'types.ts': 'Khai báo kiểu dữ liệu cốt lõi (`Usage`, `Totals`, `Step`, `Command`, `Project`, `Report`).',
};

const esc = (s: string) => s.replace(/\|/g, '\\|');
const normNL = (s: string) => s.replace(/\r\n/g, '\n');

function mdTable(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`),
  ].join('\n');
}

async function readSrcSummary(rootDir: string): Promise<{ name: string; desc: string }[]> {
  const srcDir = path.join(rootDir, 'src');
  const names = (await readdir(srcDir)).filter((n) => n.endsWith('.ts')).sort((a, b) => a.localeCompare(b));
  const items: { name: string; desc: string }[] = [];
  for (const name of names) {
    const content = normNL(await readFile(path.join(srcDir, name), 'utf8'));
    const fileLines = content.split('\n');
    const firstLine = fileLines[0]?.trim() ?? '';
    const secondLine = fileLines[1]?.trim() ?? '';
    let desc = FILE_FALLBACK_DESC[name];
    if (!desc) {
      if (firstLine.startsWith('//')) {
        desc = firstLine.replace(/^\/\/\s*/, '').trim();
        if (/[:,]$/.test(desc) && secondLine.startsWith('//')) {
          desc = `${desc} ${secondLine.replace(/^\/\/\s*/, '').trim()}`;
        }
      } else {
        desc = 'Module nội bộ trong `src/`.';
      }
    }
    items.push({ name, desc });
  }
  return items;
}

function parseCliHelp(cliSource: string): { commands: [string, string][]; flags: [string, string][] } {
  const normalized = normNL(cliSource);
  const match = /const HELP_VI = `([\s\S]*?)`;/.exec(normalized) ?? /const HELP = `([\s\S]*?)`;/.exec(normalized);
  if (!match) throw new Error('Không tìm thấy khối HELP_VI hoặc HELP trong src/cli.ts');
  const commands: [string, string][] = [];
  const flags: [string, string][] = [];
  for (const raw of match[1]!.split('\n').slice(1)) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    const flagMatch = /^\s{2}(--[a-z0-9-]+(?:\s+<[^>]+>)?)\s{2,}(.+)$/.exec(line);
    if (flagMatch) {
      flags.push([`\`${flagMatch[1]!.trim()}\``, flagMatch[2]!.trim()]);
      continue;
    }
    const cmdMatch = /^\s{2}([a-z][a-z0-9-]*(?:\s+(?:<[^>]+>|\[[^\]]+\]|on\|off|show))?)\s+(.+)$/.exec(line);
    if (cmdMatch) {
      commands.push([`\`${cmdMatch[1]!.trim()}\``, cmdMatch[2]!.trim()]);
      continue;
    }
    // Dòng mô tả nối tiếp (ví dụ --truoc nằm dưới chi-phi-cong-cu).
    const cont = /^\s{10,}(.+)$/.exec(line);
    if (cont && commands.length) {
      const last = commands[commands.length - 1]!;
      last[1] = `${last[1]} ${cont[1]!.trim()}`;
    }
  }
  return { commands, flags };
}

async function buildBlocks(rootDir: string): Promise<Record<string, string>> {
  const pkg = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'));
  const srcFiles = await readSrcSummary(rootDir);
  const testFiles = (await readdir(path.join(rootDir, 'test'))).filter((n) => n.endsWith('.test.ts')).sort();
  const cliSource = await readFile(path.join(rootDir, 'src', 'cli.ts'), 'utf8');
  const { commands, flags } = parseCliHelp(cliSource);
  const runtimeDeps = Object.keys(pkg.dependencies ?? {}).length;

  const projectMeta = mdTable(
    ['Thông số', 'Giá trị hiện tại trong mã nguồn'],
    [
      ['Tên gói & giấy phép', `\`${pkg.name}\` · ${pkg.license}`],
      ['Phiên bản trên `package.json`', `\`${pkg.version}\``],
      ['Yêu cầu Node.js', `\`${pkg.engines?.node ?? ''}\` (chạy thẳng TypeScript, không cần build)`],
      ['Thư viện chạy kèm (runtime deps)', `\`${runtimeDeps}\` (zero runtime dependencies)`],
      ['Nền tảng hỗ trợ', 'Antigravity CLI (chỉ đọc cục bộ, 0 lời gọi mạng)'],
      ['Quy mô mã nguồn', `\`${srcFiles.length}\` file trong \`src/\` · \`${testFiles.length}\` file test trong \`test/\``],
      ['Bảng giá API công khai (`src/pricing.ts`)', `\`${MODELS.length}\` mô hình (mô hình ngoài bảng trả \`null\`, hiển thị \`?\`)`],
    ],
  );

  const srcFilesTable = mdTable(
    ['File (`src/`)', 'Vai trò'],
    srcFiles.map((f) => [`\`${f.name}\``, f.desc]),
  );

  const forecastTable = mdTable(
    ['Hằng số / tập mã', 'Giá trị', 'Nguồn'],
    [
      ['`MIN_ANY`', String(MIN_ANY), '`src/forecast.ts` — dưới mức này chỉ có mức tối thiểu'],
      ['`MIN_GROUP`', String(MIN_GROUP), '`src/forecast.ts` — số lệnh tối thiểu để dùng nhóm riêng'],
      ['`MIN_ALL`', String(MIN_ALL), '`src/forecast.ts` — dưới mức này khoảng bị nới rộng'],
      ['`WIDE`', `lo = ${WIDE.lo}, hi = ${WIDE.hi}`, '`src/forecast.ts` — hệ số nới tối thiểu khi ít dữ liệu'],
      ['`CALIBRATION`', `recent = ${CALIBRATION.recent}, target = ${CALIBRATION.target}, cap = ${CALIBRATION.cap}, minRatios = ${CALIBRATION.minRatios}`, '`src/forecast.ts` — hiệu chỉnh `widening(ratios)` bất đối xứng `{ lo, hi }` (3 nhánh theo tổng mục tiêu `target`)'],
      ['`PROVEN`', PROVEN.map((s) => `\`${s}\``).join(', '), '`src/variables.ts` — tín hiệu đã chứng minh được phép lọc nhóm'],
      ['`MIN_ROUGH` / `MIN_WEIGHTS`', `${MIN_ROUGH} / ${MIN_WEIGHTS}`, '`src/percent.ts` — số khoảng sạch cho quy đổi thô / hồi quy 4 loại token'],
      ['`TYPES` (ý định)', TYPES.map((t) => `\`${t}\``).join(', '), '`src/labels.ts`'],
      ['`TOPICS` (chủ đề)', TOPICS.map((t) => `\`${t}\``).join(', '), '`src/labels.ts`'],
      ['`INTERACTIONS` (kiểu tương tác)', INTERACTIONS.map((t) => `\`${t}\``).join(', '), '`src/labels.ts`'],
    ],
  );

  const configTable = mdTable(
    ['Khóa CLI (`config`)', 'Khóa lưu JSON', 'Mặc định'],
    Object.entries(KEYS).map(([cliKey, internalKey]) => [
      `\`${cliKey}\``,
      `\`${internalKey}\``,
      `\`${JSON.stringify(DEFAULTS[internalKey])}\``,
    ]),
  );

  const forecastConstants = [
    '#### Hằng số lõi dự báo, quy đổi & bộ nhãn',
    '',
    forecastTable,
    '',
    '#### Ngưỡng cảnh báo & cấu hình mặc định (`src/config.ts`)',
    '',
    configTable,
  ].join('\n');

  const aliasesLine = Object.entries(ALIASES)
    .map(([vi, en]) => `\`${vi}\` → \`${en}\``)
    .join(' · ');

  const cliCommands = [
    '#### Lệnh dòng lệnh (`node src/cli.ts <lệnh>`)',
    '',
    mdTable(['Lệnh', 'Tác dụng'], commands),
    '',
    '#### Cờ dòng lệnh',
    '',
    mdTable(['Cờ', 'Tác dụng'], flags),
    '',
    `Tên phụ tiếng Việt (\`ALIASES\`): ${aliasesLine}.`,
  ].join('\n');

  return {
    'project-meta': projectMeta,
    'src-files': srcFilesTable,
    'forecast-constants': forecastConstants,
    'cli-commands': cliCommands,
  };
}

export interface DriftItem {
  file: string;
  block: string;
}

export interface SyncResult {
  ok: boolean;
  drifted: DriftItem[];
  updated: string[];
}

const BLOCK_RE = /<!-- AUTO:START:([a-z0-9-]+) -->\n([\s\S]*?)\n<!-- AUTO:END:\1 -->/g;

export async function syncDocs(options: { check?: boolean; rootDir?: string } = {}): Promise<SyncResult> {
  const rootDir = options.rootDir ?? DEFAULT_ROOT;
  const check = options.check === true;
  const blocks = await buildBlocks(rootDir);
  const drifted: DriftItem[] = [];
  const updated: string[] = [];

  for (const rel of DOC_FILES) {
    const abs = path.join(rootDir, rel);
    const raw = await readFile(abs, 'utf8');
    const eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const normalized = normNL(raw);
    let foundAny = false;

    const next = normalized.replace(BLOCK_RE, (full, id: string, body: string) => {
      foundAny = true;
      if (!Object.hasOwn(blocks, id)) {
        throw new Error(`Khối AUTO không xác định "${id}" trong ${rel}`);
      }
      const expected = blocks[id]!;
      if (body !== expected) {
        drifted.push({ file: rel, block: id });
      }
      return `<!-- AUTO:START:${id} -->\n${expected}\n<!-- AUTO:END:${id} -->`;
    });

    if (!foundAny) {
      drifted.push({ file: rel, block: '(thiếu đánh dấu AUTO:START/END)' });
      continue;
    }

    if (next !== normalized && !check) {
      await writeFile(abs, eol === '\r\n' ? next.replace(/\n/g, '\r\n') : next, 'utf8');
      updated.push(rel);
    }
  }

  return { ok: drifted.length === 0, drifted, updated };
}

async function main() {
  const check = process.argv.includes('--check');
  const res = await syncDocs({ check });
  if (check) {
    if (!res.ok) {
      console.error('Tài liệu trong docs/ đang lệch so với mã nguồn:');
      for (const d of res.drifted) console.error(`  - ${d.file} [khối: ${d.block}]`);
      console.error('Hãy chạy: npm run docs:sync');
      process.exitCode = 1;
      return;
    }
    console.log('docs:sync --check OK (mọi khối AUTO đều khớp mã nguồn).');
    return;
  }
  if (res.updated.length) {
    console.log(`Đã đồng bộ: ${res.updated.join(', ')}`);
  } else {
    console.log('Tất cả khối AUTO trong docs/ đã khớp mã nguồn, không cần ghi lại.');
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}
