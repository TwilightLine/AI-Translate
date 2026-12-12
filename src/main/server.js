'use strict';

/**
 * 可选的本地转发服务（企业/团队模式）。
 *
 * 设计前提：插件默认直连 AI 接口，**不需要**这个服务。它只在「想让 Key 不落到每个员工浏览器里」
 * 时才启用，且默认关闭——攻击面默认不存在。
 *
 * 鉴权不再依赖 Origin（旧实现只校验 chrome-extension:// 前缀，任何本机扩展都能换到长期 token），
 * 改为「6 位一次性配对码 + 客户端 ID 白名单 + DPAPI 加密存储的长期令牌」：
 * - 配对码由用户在桌面端设置页读出，说明用户在场；
 * - 令牌与 clientId 绑定，换客户端必须重新配对；
 * - /pair 有速率限制，配对码 5 分钟过期、用一次即失效。
 */

const http = require('http');
const crypto = require('crypto');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const PAIR_WINDOW_MS = 60 * 1000;
const PAIR_MAX_ATTEMPTS = 5;
const SERVICE_NAME = 'AI Translate Desktop Bridge';

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  const headers = { 'Cache-Control': 'no-store' };
  if (/^chrome-extension:\/\//i.test(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Client-Id, X-Auth-Token';
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function sendJson(req, res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...corsHeaders(req),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function friendlyListenError(err, port) {
  if (err && err.code === 'EADDRINUSE') return `端口 ${port} 已被占用，请在设置中更换端口`;
  if (err && err.code === 'EACCES') return `没有权限监听端口 ${port}，请换用 1024 以上的端口`;
  return `本地服务启动失败：${(err && err.message) || err}`;
}

class LocalServer {
  constructor({ config, translator, logger = console }) {
    this.config = config;
    this.translator = translator;
    this.logger = logger;
    this.server = null;
    this.port = null;
    this.lastError = null;
    this.pairAttempts = [];
  }

  get running() {
    return Boolean(this.server && this.server.listening);
  }

  status() {
    return {
      running: this.running,
      port: this.port,
      lastError: this.lastError,
      pairingCode: this.config.getPairingCode(),
      peers: this.config.listPeers(),
      enabled: this.config.get('localServerEnabled')
    };
  }

  async start() {
    if (!this.config.get('localServerEnabled')) {
      return { running: false, skipped: true };
    }
    if (this.running) return { running: true, port: this.port };

    const port = this.config.get('localPort');

    return new Promise(resolve => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch(err => {
          this.logger.error('[server] 请求处理异常:', err.message);
          try {
            sendJson(req, res, 500, { error: '内部错误' });
          } catch (_) {
            /* 响应可能已发出 */
          }
        });
      });

      server.on('error', err => {
        this.lastError = friendlyListenError(err, port);
        this.logger.error('[server]', this.lastError);
        this.server = null;
        this.port = null;
        resolve({ running: false, error: this.lastError });
      });

      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.port = port;
        this.lastError = null;
        this.logger.log(`[server] 本地转发服务已启动 http://127.0.0.1:${port}`);
        resolve({ running: true, port });
      });
    });
  }

  async stop() {
    if (!this.server) return;
    await new Promise(resolve => {
      this.server.close(() => resolve());
    });
    this.server = null;
    this.port = null;
  }

  async restart() {
    await this.stop();
    return this.start();
  }

  allowPairAttempt() {
    const now = Date.now();
    this.pairAttempts = this.pairAttempts.filter(time => now - time < PAIR_WINDOW_MS);
    if (this.pairAttempts.length >= PAIR_MAX_ATTEMPTS) return false;
    this.pairAttempts.push(now);
    return true;
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    if (pathname === '/ping') {
      sendJson(req, res, 200, {
        ok: true,
        service: SERVICE_NAME,
        version: 2,
        pairing: true
      });
      return;
    }

    if (pathname === '/pair' && req.method === 'POST') {
      await this.handlePair(req, res);
      return;
    }

    const clientId = String(req.headers['x-client-id'] || '');
    const token = String(req.headers['x-auth-token'] || '');
    if (!this.config.verifyPeer(clientId, token)) {
      sendJson(req, res, 401, { error: '未授权，请在桌面端设置页重新配对' });
      return;
    }

    if (req.method !== 'POST' && pathname !== '/config') {
      sendJson(req, res, 405, { error: '方法不支持' });
      return;
    }

    if (pathname === '/config') {
      const cfg = this.config.getAll();
      sendJson(req, res, 200, {
        targetLanguage: cfg.targetLanguage,
        sourceLanguage: cfg.sourceLanguage,
        configured: cfg.hasApiKey
      });
      return;
    }

    const body = await readJson(req);

    if (pathname === '/translate') {
      const result = await this.translator.translate({
        text: body.text,
        source: body.sourceLanguage,
        target: body.targetLanguage
      });
      sendJson(req, res, 200, { result: result.text });
      return;
    }

    if (pathname === '/translate-batch') {
      const results = await this.translator.translateBatch({
        texts: body.texts,
        source: body.sourceLanguage,
        target: body.targetLanguage
      });
      sendJson(req, res, 200, { results });
      return;
    }

    if (pathname === '/translate-image') {
      const result = await this.translator.translateImage({
        dataUrl: body.image,
        target: body.targetLanguage
      });
      sendJson(req, res, 200, { result: result.text });
      return;
    }

    sendJson(req, res, 404, { error: '接口不存在' });
  }

  async handlePair(req, res) {
    if (!this.allowPairAttempt()) {
      sendJson(req, res, 429, { error: '配对尝试过于频繁，请稍后再试' });
      return;
    }

    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      sendJson(req, res, 400, { error: err.message });
      return;
    }

    const clientId = String(body.clientId || '').trim().slice(0, 128);
    const clientName = String(body.clientName || '浏览器插件').trim().slice(0, 64);

    if (!clientId) {
      sendJson(req, res, 400, { error: '缺少客户端标识' });
      return;
    }

    const check = this.config.consumePairingCode(body.code);
    if (!check.ok) {
      sendJson(req, res, 403, { error: check.error });
      return;
    }

    const token = crypto.randomBytes(32).toString('hex');
    if (!(await this.config.upsertPeer({ clientId, name: clientName, token }))) {
      sendJson(req, res, 500, { error: '无法保存配对信息' });
      return;
    }

    const cfg = this.config.getAll();
    this.logger.log(`[server] 已配对客户端：${clientName} (${clientId.slice(0, 12)}…)`);
    sendJson(req, res, 200, {
      token,
      targetLanguage: cfg.targetLanguage,
      sourceLanguage: cfg.sourceLanguage
    });
  }
}

module.exports = { LocalServer, friendlyListenError };
