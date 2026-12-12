'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { initConfig } = require('../../src/main/core/config');
const { LocalServer } = require('../../src/main/server');

const SHARED_DIR = path.join(__dirname, '..', '..', 'extension', 'shared');

const fakeTranslator = {
  translate: async ({ text }) => ({ text: `译:${text}` }),
  translateBatch: async ({ texts }) => texts.map(text => `译:${text}`),
  translateImage: async () => ({ text: '图片译文' })
};

function setup(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-server-'));
  const config = initConfig({ dir, sharedDir: SHARED_DIR });
  config.set({ localServerEnabled: true, localPort: port });
  const server = new LocalServer({ config, translator: fakeTranslator, logger: { log() {}, error() {}, warn() {} } });
  return { config, server, dir };
}

let nextPort = 43100;
function uniquePort() {
  nextPort += 1;
  return nextPort;
}

test('未启用时不监听端口', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-server-off-'));
  const config = initConfig({ dir, sharedDir: SHARED_DIR });
  const server = new LocalServer({ config, translator: fakeTranslator, logger: { log() {}, error() {}, warn() {} } });

  const result = await server.start();
  assert.equal(result.skipped, true);
  assert.equal(server.running, false);
});

test('启用后可以 ping，且不需要鉴权', async () => {
  const port = uniquePort();
  const { server } = setup(port);
  await server.start();

  const response = await fetch(`http://127.0.0.1:${port}/ping`);
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.pairing, true);

  await server.stop();
});

test('配对：错误码拒绝、正确码发放令牌、令牌不可重复使用', async () => {
  const port = uniquePort();
  const { server, config } = setup(port);
  await server.start();

  const bad = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: '000000', clientId: 'c1', clientName: '测试' })
  });
  assert.equal(bad.status, 403);

  const issued = config.issuePairingCode();
  const good = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.code, clientId: 'c1', clientName: '测试' })
  });
  assert.equal(good.status, 200);
  const data = await good.json();
  assert.match(data.token, /^[0-9a-f]{64}$/);

  // 同一配对码不能再用
  const reuse = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.code, clientId: 'c2', clientName: '另一个' })
  });
  assert.equal(reuse.status, 403);

  await server.stop();
});

test('没有令牌访问业务接口返回 401', async () => {
  const port = uniquePort();
  const { server } = setup(port);
  await server.start();

  const response = await fetch(`http://127.0.0.1:${port}/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hello' })
  });
  assert.equal(response.status, 401);

  await server.stop();
});

test('伪造客户端身份或错令牌都会被拒绝', async () => {
  const port = uniquePort();
  const { server, config } = setup(port);
  await server.start();

  const issued = config.issuePairingCode();
  const paired = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.code, clientId: 'c1', clientName: '测试' })
  }).then(r => r.json());

  const wrongToken = await fetch(`http://127.0.0.1:${port}/translate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Id': 'c1',
      'X-Auth-Token': 'deadbeef'
    },
    body: JSON.stringify({ text: 'hello' })
  });
  assert.equal(wrongToken.status, 401);

  const wrongClient = await fetch(`http://127.0.0.1:${port}/translate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Id': 'c2',
      'X-Auth-Token': paired.token
    },
    body: JSON.stringify({ text: 'hello' })
  });
  assert.equal(wrongClient.status, 401, '令牌必须与客户端 ID 绑定');

  await server.stop();
});

test('配对后可以正常翻译、批量翻译、读配置', async () => {
  const port = uniquePort();
  const { server, config } = setup(port);
  await server.start();

  const issued = config.issuePairingCode();
  const { token } = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.code, clientId: 'c1', clientName: '测试' })
  }).then(r => r.json());

  const headers = {
    'Content-Type': 'application/json',
    'X-Client-Id': 'c1',
    'X-Auth-Token': token
  };

  const single = await fetch(`http://127.0.0.1:${port}/translate`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ text: 'hello' })
  }).then(r => r.json());
  assert.equal(single.result, '译:hello');

  const batch = await fetch(`http://127.0.0.1:${port}/translate-batch`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ texts: ['a', 'b'] })
  }).then(r => r.json());
  assert.deepEqual(batch.results, ['译:a', '译:b']);

  const cfg = await fetch(`http://127.0.0.1:${port}/config`, {
    headers: { 'X-Client-Id': 'c1', 'X-Auth-Token': token }
  }).then(r => r.json());
  assert.equal(cfg.configured, false);
  assert.equal(cfg.targetLanguage, 'zh-CN');

  await server.stop();
});

test('请求体不是合法 JSON 时返回 500 而不是崩溃', async () => {
  const port = uniquePort();
  const { server, config } = setup(port);
  await server.start();

  const issued = config.issuePairingCode();
  const { token } = await fetch(`http://127.0.0.1:${port}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: issued.code, clientId: 'c1', clientName: '测试' })
  }).then(r => r.json());

  const response = await fetch(`http://127.0.0.1:${port}/translate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Id': 'c1',
      'X-Auth-Token': token
    },
    body: '{ not json'
  });
  assert.ok([400, 500].includes(response.status));

  const ping = await fetch(`http://127.0.0.1:${port}/ping`);
  assert.equal(ping.status, 200, '异常请求不应影响服务可用性');

  await server.stop();
});

test('端口被占用时返回可读错误，而不是静默失败', async () => {
  const port = uniquePort();
  const first = setup(port);
  await first.server.start();

  const second = setup(port);
  const result = await second.server.start();
  assert.equal(result.running, false);
  assert.match(result.error, /端口/);

  await first.server.stop();
});
