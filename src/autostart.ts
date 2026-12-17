// Quản lý chạy ngầm & tự khởi động Windows (Current User, Startup VBS + PID lock, 0 thư viện ngoài, không cần Admin).
import { execFile, spawn } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Lang } from './messages.ts';

export const AUTOSTART_FILE_NAME = 'quotacast-antigravity.vbs';
export const PID_FILE_NAME = 'watch.pid';

export function defaultStartupDir(env: NodeJS.ProcessEnv = process.env): string {
  const appData = env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function defaultPidFile(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'quotacast-antigravity', PID_FILE_NAME);
}

/** Bọc 1 tham số dòng lệnh Windows an toàn (giữ nguyên dấu ngoặc kép bên trong nếu có). */
export function quoteWinArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/** Tạo nội dung file VBScript cho thư mục Startup (chạy ẩn hoàn toàn, không nháy cửa sổ console). */
export function buildAutostartVbs(nodePath: string, cliPath: string, extraArgs: readonly string[] = []): string {
  const cmdLine = [nodePath, cliPath, 'enable', ...extraArgs].map(quoteWinArg).join(' ');
  const vbsLiteral = cmdLine.replace(/"/g, '""');
  return [
    "' Quotacast Antigravity autostart launcher (Current User, hidden window)",
    `CreateObject("WScript.Shell").Run "${vbsLiteral}", 0, False`,
    '',
  ].join('\r\n');
}

export function parsePidText(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

export async function readPidFile(pidFile: string): Promise<number | null> {
  try {
    return parsePidText(await readFile(pidFile, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Kiểm tra PID còn sống VÀ đúng là tiến trình `node` (tránh kill nhầm tiến trình khác khi OS tái sử dụng PID). */
export async function isNodeProcess(pid: number, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;

  if (platform === 'win32') {
    return new Promise<boolean>((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).ProcessName`],
        { timeout: 5000, windowsHide: true },
        (err, stdout) => {
          if (err) { resolve(false); return; }
          resolve(stdout.trim().toLowerCase() === 'node');
        },
      );
    });
  }

  return new Promise<boolean>((resolve) => {
    execFile('ps', ['-p', String(pid), '-o', 'comm='], { timeout: 3000 }, (err, stdout) => {
      if (err) { resolve(false); return; }
      const comm = path.basename(stdout.trim()).toLowerCase();
      resolve(comm === 'node' || comm === 'node.exe');
    });
  });
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function defaultSpawnWatch(nodePath: string, cliPath: string, extraArgs: readonly string[]): number {
  const child = spawn(nodePath, [cliPath, 'watch', '--alert', ...extraArgs], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  if (!child.pid || child.pid <= 0) {
    throw new Error('Failed to start background watch process.');
  }
  return child.pid;
}

function defaultKillPid(pid: number): boolean {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}

export interface AutostartOptions {
  platform?: NodeJS.Platform;
  startupDir?: string;
  pidFile?: string;
  nodePath?: string;
  cliPath?: string;
  /** Ngôn ngữ hiển thị thẻ cảnh báo (`en` mặc định, `vi` sẽ lưu `--lang vi` vào Startup VBS và tiến trình ngầm). */
  lang?: Lang;
  extraArgs?: readonly string[];
  isNodePid?: (pid: number) => Promise<boolean>;
  spawnWatch?: (nodePath: string, cliPath: string, extraArgs: readonly string[]) => number;
  killPid?: (pid: number) => boolean;
}

export interface EnableResult {
  ok: boolean;
  unsupported?: boolean;
  alreadyRunning: boolean;
  pid: number | null;
  autostartFile: string;
  pidFile: string;
}

export interface DisableResult {
  ok: boolean;
  unsupported?: boolean;
  stoppedPid: number | null;
  removedPidFile: boolean;
  removedAutostart: boolean;
  autostartFile: string;
  pidFile: string;
}

export interface StatusResult {
  running: boolean;
  pid: number | null;
  autostartEnabled: boolean;
  autostartFile: string;
  pidFile: string;
}

function resolveCtx(options: AutostartOptions) {
  const platform = options.platform ?? process.platform;
  const startupDir = options.startupDir ?? defaultStartupDir();
  const autostartFile = path.join(startupDir, AUTOSTART_FILE_NAME);
  const pidFile = options.pidFile ?? defaultPidFile();
  const nodePath = options.nodePath ?? process.execPath;
  const cliPath = options.cliPath ?? path.resolve(process.argv[1] ?? '');
  const baseArgs = [...(options.extraArgs ?? [])];
  const hasLangFlag = baseArgs.some((a) => a === '--lang' || a.startsWith('--lang='));
  if (!hasLangFlag && options.lang === 'vi') {
    baseArgs.push('--lang', 'vi');
  }
  const extraArgs: readonly string[] = baseArgs;
  const isNodePid = options.isNodePid ?? ((pid: number) => isNodeProcess(pid, platform));
  const spawnWatch = options.spawnWatch ?? defaultSpawnWatch;
  const killPid = options.killPid ?? defaultKillPid;
  return { platform, startupDir, autostartFile, pidFile, nodePath, cliPath, extraArgs, isNodePid, spawnWatch, killPid };
}

export async function enableAutostart(options: AutostartOptions = {}): Promise<EnableResult> {
  const ctx = resolveCtx(options);
  if (ctx.platform !== 'win32') {
    return {
      ok: false,
      unsupported: true,
      alreadyRunning: false,
      pid: null,
      autostartFile: ctx.autostartFile,
      pidFile: ctx.pidFile,
    };
  }

  await mkdir(ctx.startupDir, { recursive: true });
  await mkdir(path.dirname(ctx.pidFile), { recursive: true });

  const vbs = buildAutostartVbs(ctx.nodePath, ctx.cliPath, ctx.extraArgs);
  await writeFile(ctx.autostartFile, vbs, 'utf8');

  const existingPid = await readPidFile(ctx.pidFile);
  if (existingPid !== null && await ctx.isNodePid(existingPid)) {
    return {
      ok: true,
      alreadyRunning: true,
      pid: existingPid,
      autostartFile: ctx.autostartFile,
      pidFile: ctx.pidFile,
    };
  }

  const pid = ctx.spawnWatch(ctx.nodePath, ctx.cliPath, ctx.extraArgs);
  await writeFile(ctx.pidFile, `${pid}\n`, 'utf8');

  return {
    ok: true,
    alreadyRunning: false,
    pid,
    autostartFile: ctx.autostartFile,
    pidFile: ctx.pidFile,
  };
}

export async function disableAutostart(options: AutostartOptions = {}): Promise<DisableResult> {
  const ctx = resolveCtx(options);
  if (ctx.platform !== 'win32') {
    return {
      ok: false,
      unsupported: true,
      stoppedPid: null,
      removedPidFile: false,
      removedAutostart: false,
      autostartFile: ctx.autostartFile,
      pidFile: ctx.pidFile,
    };
  }

  let stoppedPid: number | null = null;
  const hadPidFile = await fileExists(ctx.pidFile);
  const existingPid = await readPidFile(ctx.pidFile);
  if (existingPid !== null && await ctx.isNodePid(existingPid)) {
    if (ctx.killPid(existingPid)) stoppedPid = existingPid;
  }
  if (hadPidFile) {
    await rm(ctx.pidFile, { force: true });
  }

  const hadAutostart = await fileExists(ctx.autostartFile);
  if (hadAutostart) {
    await rm(ctx.autostartFile, { force: true });
  }

  return {
    ok: true,
    stoppedPid,
    removedPidFile: hadPidFile,
    removedAutostart: hadAutostart,
    autostartFile: ctx.autostartFile,
    pidFile: ctx.pidFile,
  };
}

export async function getAutostartStatus(options: AutostartOptions = {}): Promise<StatusResult> {
  const ctx = resolveCtx(options);
  const existingPid = await readPidFile(ctx.pidFile);
  const running = existingPid !== null && await ctx.isNodePid(existingPid);
  const autostartEnabled = await fileExists(ctx.autostartFile);
  return {
    running,
    pid: running ? existingPid : null,
    autostartEnabled,
    autostartFile: ctx.autostartFile,
    pidFile: ctx.pidFile,
  };
}

export function formatEnableResult(res: EnableResult, lang: Lang): string {
  const vi = lang === 'vi';
  if (res.unsupported) {
    return vi
      ? '[quotacast] Lệnh enable chỉ hỗ trợ trên Windows.'
      : '[quotacast] The enable command is only supported on Windows.';
  }
  if (res.alreadyRunning) {
    return vi
      ? `[quotacast] Đang chạy sẵn ngầm (PID ${res.pid}). Tự khởi động Windows: đã bật.`
      : `[quotacast] Already running in background (PID ${res.pid}). Windows autostart: enabled.`;
  }
  return vi
    ? `[quotacast] Đã bật tự khởi động Windows và khởi chạy ngầm watch --alert (PID ${res.pid}).`
    : `[quotacast] Enabled Windows autostart and started watch --alert in background (PID ${res.pid}).`;
}

export function formatDisableResult(res: DisableResult, lang: Lang): string {
  const vi = lang === 'vi';
  if (res.unsupported) {
    return vi
      ? '[quotacast] Lệnh disable chỉ hỗ trợ trên Windows.'
      : '[quotacast] The disable command is only supported on Windows.';
  }
  const procText = res.stoppedPid !== null
    ? (vi ? `Đã dừng tiến trình ngầm (PID ${res.stoppedPid})` : `Stopped background process (PID ${res.stoppedPid})`)
    : (vi ? 'Tiến trình ngầm đã dừng sẵn' : 'Background process was already stopped');
  const startText = res.removedAutostart
    ? (vi ? 'đã gỡ tự khởi động Windows' : 'removed Windows autostart')
    : (vi ? 'tự khởi động Windows đã tắt sẵn' : 'Windows autostart was already disabled');
  return `[quotacast] ${procText}; ${startText}.`;
}

export function formatStatusResult(res: StatusResult, lang: Lang): string {
  const vi = lang === 'vi';
  const procLine = res.running
    ? (vi ? `Tiến trình ngầm: đang chạy (PID ${res.pid})` : `Background watch: running (PID ${res.pid})`)
    : (vi ? 'Tiến trình ngầm: đã dừng' : 'Background watch: stopped');
  const startLine = res.autostartEnabled
    ? (vi ? 'Tự khởi động Windows: đang bật' : 'Windows autostart: enabled')
    : (vi ? 'Tự khởi động Windows: đang tắt' : 'Windows autostart: disabled');
  return `[quotacast] ${procLine}\n[quotacast] ${startLine}`;
}
