'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { initConfig } = require('../../src/main/core/config');

const SHARED_DIR = path.join(__dirname, '..', '..', 'extension', 'shared');

function newStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-config-'));
  return { store: initConfig({ dir, sharedDir: SHARED_DIR }), dir };
}

test('首次启动写入默认配置并生成配对令牌之外的安全默认值', () => {
  const { store, dir } = newStore();
  assert.equal(store.get('targetLanguage'), 'zh-CN');
  assert.equal(store.get('localServerEnabled'), false, '本地转发服务必须默认关闭');
  assert.equal(store.get('localPort'), 37821);
  assert.ok(fs.existsSync(path.join(dir, 'config.json')));
  assert.equal(store.get('hasApiKey'), undefined);
  assert.equal(store.getAll().hasApiKey, false);
});

test('合法配置可以写入并持久化', () => {
  const { store, dir } = newStore();
  const result = store.set({ targetLanguage: 'ja', localPort: 40001, temperature: 0.5 });
  assert.equal(result.ok, true);
  assert.equal(store.get('targetLanguage'), 'ja');

  const reloaded = initConfig({ dir, sharedDir: SHARED_DIR });
  assert.equal(reloaded.get('localPort'), 40001);
  assert.equal(reloaded.get('temperature'), 0.5);
});

test('非法值整体拒绝，不产生部分写入', () => {
  const { store } = newStore();
  const before = store.get('targetLanguage');

  const result = store.set({ localPort: 99999, targetLanguage: 'ja' });
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 1);
  assert.equal(store.get('targetLanguage'), before, '同一批次里的合法项也不应写入');
  assert.equal(store.get('localPort'), 37821);
});

test('端口、语言、URL 都会被校验', () => {
  const { store } = newStore();
  assert.equal(store.set({ localPort: 80 }).ok, false, '低于 1024 应拒绝');
  assert.equal(store.set({ targetLanguage: 'klingon' }).ok, false);
  assert.equal(store.set({ apiBaseUrl: 'ftp://x.com' }).ok, false);
  assert.equal(store.set({ apiBaseUrl: 'not a url' }).ok, false);
  assert.equal(store.set({ apiBaseUrl: 'https://api.deepseek.com/v1/' }).ok, true);
  assert.equal(store.get('apiBaseUrl'), 'https://api.deepseek.com/v1', '尾部斜杠应被规范掉');
});

test('配置文件损坏时备份并恢复默认，而不是静默丢数据', () => {
  const { dir } = newStore();
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{ broken json', 'utf8');

  const store = initConfig({ dir, sharedDir: SHARED_DIR });
  assert.equal(store.get('targetLanguage'), 'zh-CN');
  assert.ok(store.warnings.some(w => w.includes('损坏')));

  const backups = fs.readdirSync(dir).filter(name => name.includes('.corrupt-'));
  assert.equal(backups.length, 1, '损坏的原文件必须留档');
});

test('API Key 在无系统凭据时仅驻留内存但仍可读', () => {
  const { store } = newStore();
  assert.equal(store.set({ apiKey: 'sk-test-123' }).ok, true);
  assert.equal(store.get('apiKey'), 'sk-test-123');
  assert.equal(store.getAll().hasApiKey, true);
});

test('配对：登记、校验、解除', async () => {
  const { store } = newStore();
  await store.upsertPeer({ clientId: 'client-1', name: '测试插件', token: 'token-abc' });

  assert.equal(store.verifyPeer('client-1', 'token-abc'), true);
  assert.equal(store.verifyPeer('client-1', 'wrong'), false);
  assert.equal(store.verifyPeer('client-2', 'token-abc'), false);
  assert.equal(store.verifyPeer('client-1', ''), false);

  assert.equal(store.listPeers().length, 1);
  store.removePeer('client-1');
  assert.equal(store.verifyPeer('client-1', 'token-abc'), false);
  assert.equal(store.listPeers().length, 0);
});

test('配对码 6 位、一次性、可过期', () => {
  const { store } = newStore();
  const issued = store.issuePairingCode();
  assert.match(issued.code, /^\d{6}$/);

  const wrong = store.consumePairingCode(issued.code === '000000' ? '111111' : '000000');
  assert.equal(wrong.ok, false);
  assert.equal(store.consumePairingCode('1234567').ok, false, '长度不符也应拒绝');

  const first = store.consumePairingCode(issued.code);
  assert.equal(first.ok, true);

  const second = store.consumePairingCode(issued.code);
  assert.equal(second.ok, false, '配对码用一次即失效');
});

test('配对码过期后失效', async () => {
  const { store } = newStore();
  const issued = store.issuePairingCode(10);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(store.getPairingCode(), null);
  assert.equal(store.consumePairingCode(issued.code).ok, false);
});

test('onChange 在写入后触发一次', () => {
  const { store } = newStore();
  let count = 0;
  const off = store.onChange(() => {
    count += 1;
  });
  store.set({ temperature: 0.2 });
  assert.equal(count, 1);
  off();
  store.set({ temperature: 0.1 });
  assert.equal(count, 1, '取消订阅后不再触发');
});

test('早期平铺配置会被迁移：API Key 与开关都不丢', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-legacy-'));
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({
      apiBaseUrl: 'https://legacy.example/v1',
      apiKey: 'sk-legacy-key',
      textModel: 'legacy-model',
      visionModel: 'legacy-vision',
      sourceLanguage: 'auto',
      targetLanguage: 'ja',
      localPort: 40001,
      localToken: 'legacy-token',
      popupDelayMs: 260,
      selectionEnabled: false,
      screenshotEnabled: true,
      pageAutoTranslate: true,
      pageRenderMode: 'replace',
      privacyAccepted: true,
      temperature: 0.4
    }),
    'utf8'
  );

  const store = initConfig({ dir, sharedDir: SHARED_DIR });
  await store.prepare();

  assert.equal(store.get('apiKey'), 'sk-legacy-key', '升级后 API Key 必须保留');
  assert.equal(store.get('targetLanguage'), 'ja');
  assert.equal(store.get('localPort'), 40001);
  assert.equal(store.get('selectionEnabled'), false);
  assert.equal(store.get('temperature'), 0.4);
  assert.ok(store.warnings.some(w => w.includes('迁移')), '应提示发生过迁移');

  assert.ok(!fs.existsSync(path.join(dir, 'config.json.v1-backup')));

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.ok(!JSON.stringify(saved).includes('sk-legacy-key'));
  assert.ok(saved.settings, '写回的新文件应使用当前配置结构');
  assert.equal(saved.settings.apiBaseUrl, 'https://legacy.example/v1');
});
