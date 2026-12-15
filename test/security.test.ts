import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../src/config.ts';
import { runControl } from '../src/control.ts';
import { approx, percentSpan } from '../src/messages.ts';
import { readSignals } from '../src/signals.ts';
import { defaultStoreDir } from '../src/store.ts';

test('chưa có mã nào gửi gì lên mạng', async () => {
  const dir = new URL('../src/', import.meta.url);
  for (const name of await readdir(dir)) {
    assert.ok(!/\bfetch\(|node:(https?|net|dgram|tls)\b|XMLHttpRequest|WebSocket\(/.test(await readFile(new URL(name, dir), 'utf8')), name);
  }
});

test('tín hiệu: chỉ ra con số; câu văn nói về lỗi không bị coi là log', () => {
  const text = 'sửa lỗi giúp tôi trong a.ts và A.TS, b.json';
  assert.deepEqual(readSignals(text), { lang: 'vi', chars: text.length, files: 2, hasLog: false });
  assert.equal(readSignals('npm ERR! code 1').hasLog, true);
  assert.equal(readSignals([{ type: 'text', text: 'Traceback (most recent call last)' }]).hasLog, true);
  assert.deepEqual(readSignals('<system-reminder>x.ts</system-reminder>ok'), { lang: 'en', chars: 2, files: 0, hasLog: false });
  assert.deepEqual(readSignals(undefined), { chars: 0, files: 0, hasLog: false });
});

test('hiển thị khoảng % nhỏ và khoảng số trong messages.ts (en & vi)', () => {
  assert.equal(approx(percentSpan('vi', 0.02, 0.08)), 'dưới 0,1%');
  assert.equal(approx(percentSpan('en', 0.02, 0.08)), 'under 0.1%');
  assert.equal(approx(percentSpan('vi', 1.2, 9.5)), '~1,2–9,5%');
  assert.equal(approx(percentSpan('en', 1.2, 9.5)), '~1.2–9.5%');
});

test('config & defaultStoreDir: đọc và đổi cấu hình song ngữ en / vi an toàn trên kho tạm', async () => {
  const store = await mkdtemp(path.join(tmpdir(), 'tf-ag-config-'));
  const prevEnv = process.env.TOKEN_FORECAST_DIR;
  try {
    process.env.TOKEN_FORECAST_DIR = store;
    assert.equal(defaultStoreDir(), store);

    const listed = await runControl(['config'], store);
    assert.equal(listed.ok, true);
    assert.match(listed.text, /language\s+= "en"/);

    const toVi = await runControl(['config', 'language=vi'], store);
    assert.equal(toVi.ok, true);
    assert.match(toVi.text, /Đã đổi ngôn ngữ thành tiếng Việt/);
    assert.equal((await readConfig(store)).ngon_ngu, 'vi');

    const toEn = await runControl(['cau-hinh', 'language=en'], store);
    assert.equal(toEn.ok, true);
    assert.match(toEn.text, /Changed the language to English/);

    const bad = await runControl(['config', 'big-command=-5'], store);
    assert.equal(bad.ok, false);
  } finally {
    if (prevEnv === undefined) delete process.env.TOKEN_FORECAST_DIR;
    else process.env.TOKEN_FORECAST_DIR = prevEnv;
    await rm(store, { recursive: true, force: true });
  }
});
