import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AUTOSTART_FILE_NAME,
  buildAutostartVbs,
  defaultPidFile,
  defaultStartupDir,
  disableAutostart,
  enableAutostart,
  formatDisableResult,
  formatEnableResult,
  formatStatusResult,
  getAutostartStatus,
  isNodeProcess,
  parsePidText,
  quoteWinArg,
  readPidFile,
} from '../src/autostart.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

test('autostart: buildAutostartVbs bọc đường dẫn có dấu cách và chạy ẩn (0, False)', () => {
  assert.equal(quoteWinArg('enable'), 'enable');
  assert.equal(quoteWinArg('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"');

  const vbs = buildAutostartVbs(
    'C:\\Program Files\\nodejs\\node.exe',
    'C:\\My Tools\\quotacast\\dist\\cli.js',
    ['--max-burn', '20'],
  );
  assert.match(vbs, /CreateObject\("WScript\.Shell"\)\.Run /);
  assert.match(vbs, /, 0, False/);
  assert.ok(vbs.includes('""C:\\Program Files\\nodejs\\node.exe""'));
  assert.ok(vbs.includes('""C:\\My Tools\\quotacast\\dist\\cli.js""'));
  assert.ok(vbs.includes(' enable --max-burn 20'));
});

test('autostart: parsePidText, đường dẫn mặc định và isNodeProcess trên PID thật', async () => {
  assert.equal(parsePidText('12345\n'), 12345);
  assert.equal(parsePidText('  42 '), 42);
  assert.equal(parsePidText('0'), null);
  assert.equal(parsePidText('-5'), null);
  assert.equal(parsePidText('abc'), null);
  assert.equal(parsePidText(''), null);

  assert.ok(defaultStartupDir({ APPDATA: 'C:\\FakeAppData' }).endsWith(path.join('FakeAppData', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')));
  assert.ok(defaultPidFile({ LOCALAPPDATA: 'C:\\FakeLocal' }).endsWith(path.join('FakeLocal', 'quotacast-antigravity', 'watch.pid')));

  assert.equal(await isNodeProcess(process.pid), true);
  assert.equal(await isNodeProcess(999_999_999), false);
});

test('autostart: vòng đời enable -> chống trùng PID -> status -> disable (100% trong thư mục tạm)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qc-autostart-'));
  const startupDir = path.join(root, 'Startup');
  const pidFile = path.join(root, 'local', 'watch.pid');
  try {
    const aliveNodePids = new Set<number>();
    const spawnedCalls: { nodePath: string; cliPath: string; extraArgs: readonly string[] }[] = [];
    const killedPids: number[] = [];
    let nextPid = 40001;

    const baseOpts = {
      platform: 'win32' as const,
      startupDir,
      pidFile,
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      cliPath: 'C:\\tools\\quotacast\\dist\\cli.js',
      isNodePid: async (pid: number) => aliveNodePids.has(pid),
      spawnWatch: (nodePath: string, cliPath: string, extraArgs: readonly string[]) => {
        spawnedCalls.push({ nodePath, cliPath, extraArgs });
        const pid = nextPid++;
        aliveNodePids.add(pid);
        return pid;
      },
      killPid: (pid: number) => {
        killedPids.push(pid);
        return aliveNodePids.delete(pid);
      },
    };

    // Trước khi bật: cả 2 đều tắt.
    const st0 = await getAutostartStatus(baseOpts);
    assert.deepEqual(
      { running: st0.running, pid: st0.pid, autostartEnabled: st0.autostartEnabled },
      { running: false, pid: null, autostartEnabled: false },
    );
    assert.match(formatStatusResult(st0, 'vi'), /đã dừng[\s\S]*đang tắt/);
    assert.match(formatStatusResult(st0, 'en'), /stopped[\s\S]*disabled/);

    // Bật lần 1: tạo file VBS, spawn 1 bản, lưu PID.
    const en1 = await enableAutostart({ ...baseOpts, extraArgs: ['--interval', '2000'] });
    assert.equal(en1.ok, true);
    assert.equal(en1.alreadyRunning, false);
    assert.equal(en1.pid, 40001);
    assert.equal(spawnedCalls.length, 1);
    assert.deepEqual(spawnedCalls[0]!.extraArgs, ['--interval', '2000']);
    assert.equal(await exists(path.join(startupDir, AUTOSTART_FILE_NAME)), true);
    assert.equal(await readPidFile(pidFile), 40001);
    const vbsText = await readFile(path.join(startupDir, AUTOSTART_FILE_NAME), 'utf8');
    assert.ok(vbsText.includes('--interval 2000'));
    assert.match(formatEnableResult(en1, 'vi'), /PID 40001/);

    // Bật lần 2 khi tiến trình cũ còn sống: KHÔNG spawn bản thứ 2.
    const en2 = await enableAutostart(baseOpts);
    assert.equal(en2.ok, true);
    assert.equal(en2.alreadyRunning, true);
    assert.equal(en2.pid, 40001);
    assert.equal(spawnedCalls.length, 1);
    assert.match(formatEnableResult(en2, 'vi'), /Đang chạy sẵn.*PID 40001/);
    assert.match(formatEnableResult(en2, 'en'), /Already running.*PID 40001/);

    // Kiểm tra status: đang chạy + tự khởi động đang bật.
    const st1 = await getAutostartStatus(baseOpts);
    assert.equal(st1.running, true);
    assert.equal(st1.pid, 40001);
    assert.equal(st1.autostartEnabled, true);
    assert.match(formatStatusResult(st1, 'vi'), /đang chạy \(PID 40001\)[\s\S]*đang bật/);

    // Tắt: dừng đúng PID node, xóa PID file & gỡ file Startup VBS.
    const dis1 = await disableAutostart(baseOpts);
    assert.equal(dis1.ok, true);
    assert.equal(dis1.stoppedPid, 40001);
    assert.equal(dis1.removedPidFile, true);
    assert.equal(dis1.removedAutostart, true);
    assert.deepEqual(killedPids, [40001]);
    assert.equal(await exists(pidFile), false);
    assert.equal(await exists(path.join(startupDir, AUTOSTART_FILE_NAME)), false);
    assert.match(formatDisableResult(dis1, 'vi'), /PID 40001.*gỡ tự khởi động/);

    // Kiểm tra status sau khi gỡ sạch.
    const st2 = await getAutostartStatus(baseOpts);
    assert.equal(st2.running, false);
    assert.equal(st2.pid, null);
    assert.equal(st2.autostartEnabled, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('autostart: không kill nhầm PID không phải node và tự thay thế PID cũ đã chết', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qc-autostart-stale-'));
  const startupDir = path.join(root, 'Startup');
  const pidFile = path.join(root, 'local', 'watch.pid');
  try {
    await mkdir(path.dirname(pidFile), { recursive: true });
    await writeFile(pidFile, '55555\n', 'utf8');

    const killed: number[] = [];
    // PID 55555 tồn tại nhưng không phải node (isNodePid = false) -> disable KHÔNG được kill!
    const dis = await disableAutostart({
      platform: 'win32',
      startupDir,
      pidFile,
      isNodePid: async () => false,
      killPid: (pid) => { killed.push(pid); return true; },
    });
    assert.equal(dis.ok, true);
    assert.equal(dis.stoppedPid, null);
    assert.equal(dis.removedPidFile, true);
    assert.deepEqual(killed, []);
    assert.equal(await exists(pidFile), false);

    // PID cũ đã chết -> enable tự spawn PID mới và ghi đè watch.pid.
    await writeFile(pidFile, '66666\n', 'utf8');
    const en = await enableAutostart({
      platform: 'win32',
      startupDir,
      pidFile,
      nodePath: 'node.exe',
      cliPath: 'dist\\cli.js',
      isNodePid: async () => false,
      spawnWatch: () => 77777,
    });
    assert.equal(en.alreadyRunning, false);
    assert.equal(en.pid, 77777);
    assert.equal(await readPidFile(pidFile), 77777);

    // Nền tảng khác Windows -> báo lịch sự, không tạo file.
    const nonWinEn = await enableAutostart({ platform: 'linux', startupDir, pidFile });
    assert.equal(nonWinEn.ok, false);
    assert.equal(nonWinEn.unsupported, true);
    const nonWinDis = await disableAutostart({ platform: 'linux', startupDir, pidFile });
    assert.equal(nonWinDis.ok, false);
    assert.equal(nonWinDis.unsupported, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('autostart CLI: --help liệt kê đủ enable/disable/status và lệnh status chạy an toàn trong kho tạm', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qc-autostart-cli-'));
  try {
    const env = {
      ...process.env,
      APPDATA: path.join(root, 'Roaming'),
      LOCALAPPDATA: path.join(root, 'Local'),
      TOKEN_FORECAST_DIR: path.join(root, 'store'),
    };
    const helpRes = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8', env });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /\benable\b/);
    assert.match(helpRes.stdout, /\bdisable\b/);
    assert.match(helpRes.stdout, /\bstatus\b/);

    const statusRes = spawnSync(process.execPath, [cli, 'status'], { encoding: 'utf8', env });
    assert.equal(statusRes.status, 0);
    assert.match(statusRes.stdout, /stopped/);
    assert.match(statusRes.stdout, /disabled/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('autostart: enableAutostart lưu --lang vi vào Startup VBS & tiến trình ngầm (mặc định en không ghi thêm)', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'qc-autostart-lang-'));
  const startupDir = path.join(root, 'Startup');
  const pidFile = path.join(root, 'local', 'watch.pid');
  try {
    const spawned: (readonly string[])[] = [];
    const base = {
      platform: 'win32' as const,
      startupDir,
      pidFile,
      nodePath: 'node.exe',
      cliPath: 'dist\\cli.js',
      isNodePid: async () => false,
      spawnWatch: (_n: string, _c: string, extraArgs: readonly string[]) => {
        spawned.push(extraArgs);
        return 88881;
      },
    };

    await enableAutostart({ ...base, lang: 'en' });
    const vbsEn = await readFile(path.join(startupDir, AUTOSTART_FILE_NAME), 'utf8');
    assert.ok(!vbsEn.includes('--lang'));
    assert.deepEqual(spawned[0], []);

    await enableAutostart({ ...base, lang: 'vi' });
    const vbsVi = await readFile(path.join(startupDir, AUTOSTART_FILE_NAME), 'utf8');
    assert.ok(vbsVi.includes(' enable --lang vi'));
    assert.deepEqual(spawned[1], ['--lang', 'vi']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
