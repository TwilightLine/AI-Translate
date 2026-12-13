'use strict';

/**
 * 配置层：单一事实来源。
 *
 * 设计约束（对应审查中"配置损坏静默丢失""端口无校验""假设置"等问题）：
 * 1. 每个字段都必须经过 schema 校验，非法值被拒绝而不是静默接受；
 * 2. 文件损坏时先备份成 .corrupt-<时间戳>.json，再用默认值启动，并把警告抛给 UI；
 * 3. 敏感字段（apiKey、配对令牌）走 Electron safeStorage（DPAPI）加密，不可用时仅保留在内存；
 * 4. 写盘使用「临时文件 + rename」保证原子性，避免半截文件。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SETTINGS_SCHEMA = {
  apiBaseUrl: { type: 'url', default: 'https://api.openai.com/v1' },
  apiKey: { type: 'secret', default: '' },
  textModel: { type: 'string', default: 'gpt-4o-mini', maxLength: 120 },
  visionModel: { type: 'string', default: 'gpt-4o-mini', maxLength: 120 },
  sourceLanguage: { type: 'language', default: 'auto' },
  targetLanguage: { type: 'language', default: 'zh-CN' },
  temperature: { type: 'number', default: 0.3, min: 0, max: 2 },
  selectionEnabled: { type: 'boolean', default: true },
  screenshotEnabled: { type: 'boolean', default: true },
  copyFallbackEnabled: { type: 'boolean', default: true },
  localServerEnabled: { type: 'boolean', default: false },
  localPort: { type: 'number', default: 37821, min: 1024, max: 65535, integer: true },
  cacheEnabled: { type: 'boolean', default: true },
  cacheTtlHours: { type: 'number', default: 168, min: 0, max: 8760, integer: true },
  privacyAccepted: { type: 'boolean', default: false }
};

const SETTING_KEYS = Object.keys(SETTINGS_SCHEMA);

const FALLBACK_LANGUAGES = {
  auto: '自动检测',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  fr: 'Français',
  de: 'Deutsch',
  es: 'Español',
  ru: 'Русский'
};

function defaultSettings() {
  const out = {};
  for (const [key, rule] of Object.entries(SETTINGS_SCHEMA)) out[key] = rule.default;
  return out;
}

function loadLanguages(sharedDir) {
  const candidates = [
    path.join(sharedDir || '', 'languages.json')
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) return parsed;
    } catch (_) {
      /* 忽略，走内置表 */
    }
  }
  return { ...FALLBACK_LANGUAGES };
}

function validateValue(key, value, ctx) {
  const rule = SETTINGS_SCHEMA[key];
  if (!rule) return { ok: false, error: `未知配置项 ${key}` };

  switch (rule.type) {
    case 'boolean':
      if (typeof value !== 'boolean') return { ok: false, error: '必须是布尔值' };
      return { ok: true, value };

    case 'number': {
      const n = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: '必须是数字' };
      if (rule.integer && !Number.isInteger(n)) return { ok: false, error: '必须是整数' };
      if (rule.min !== undefined && n < rule.min) return { ok: false, error: `不能小于 ${rule.min}` };
      if (rule.max !== undefined && n > rule.max) return { ok: false, error: `不能大于 ${rule.max}` };
      return { ok: true, value: n };
    }

    case 'string': {
      const s = String(value == null ? '' : value).trim();
      if (s.length > (rule.maxLength || 500)) return { ok: false, error: '内容过长' };
      return { ok: true, value: s };
    }

    case 'secret': {
      const s = String(value == null ? '' : value).trim();
      if (s.length > 4096) return { ok: false, error: '内容过长' };
      return { ok: true, value: s };
    }

    case 'url': {
      const s = String(value == null ? '' : value).trim().replace(/\/+$/, '');
      if (!s) return { ok: false, error: '不能为空' };
      let parsed;
      try {
        parsed = new URL(s);
      } catch (_) {
        return { ok: false, error: '不是合法的 URL' };
      }
      if (!/^https?:$/.test(parsed.protocol)) return { ok: false, error: '只支持 http/https' };
      return { ok: true, value: s };
    }

    case 'language': {
      const s = String(value == null ? '' : value).trim();
      if (!ctx.languages.includes(s)) return { ok: false, error: '不支持的语言' };
      return { ok: true, value: s };
    }

    default:
      return { ok: false, error: '未知类型' };
  }
}

class ConfigStore {
  constructor({ dir, sharedDir }) {
    this.dir = dir;
    this.filePath = path.join(dir, 'config.json');
    this.languages = loadLanguages(sharedDir);
    this.data = { settings: defaultSettings(), peers: [] };
    this.warnings = [];
    this.listeners = new Set();
    this.storage = null;          // safeStorage 实例，prepare() 后确定
    this.apiKey = '';             // 解密后的明文只存在内存里
    this.peerTokens = new Map();  // clientId -> 明文令牌，供同步鉴权使用
    this.secretQueue = Promise.resolve();
    this.load();
  }

  /**
   * 异步准备：解密历史密钥、探测系统凭据是否可用。
   * 读取路径保持同步（get/getAll），写入路径异步落盘，避免把整个调用链改成 async。
   */
  async prepare() {
    this.storage = await this.resolveStorage();

    if (this.data.secrets && this.data.secrets.apiKey) {
      const sealed = this.data.secrets.apiKey;
      this.apiKey = await this.openSecret(sealed);
      if (sealed.plain) {
        this.data.secrets.apiKey = await this.sealSecret(this.apiKey);
        this.migrate = true;
      }
    }
    for (const peer of this.data.peers) {
      const token = await this.openSecret(peer.token);
      if (token) this.peerTokens.set(peer.clientId, token);
      if (peer.token.plain) {
        peer.token = await this.sealSecret(token);
        this.migrate = true;
      }
    }
    if (this.migrate) this.save();
    return this;
  }

  async resolveStorage() {
    if (!process.versions.electron) return null; // 单元测试环境没有 Electron
    try {
      const { safeStorage } = require('electron');
      if (!safeStorage) return null;
      if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
        const available = await safeStorage.isAsyncEncryptionAvailable();
        return available ? safeStorage : null;
      }
      return safeStorage.isEncryptionAvailable() ? safeStorage : null;
    } catch (_) {
      return null;
    }
  }

  /* ---------------- 持久化 ---------------- */

  load() {
    let raw = null;
    try {
      if (fs.existsSync(this.filePath)) raw = fs.readFileSync(this.filePath, 'utf8');
    } catch (err) {
      this.warnings.push(`读取配置失败：${err.message}`);
    }

    if (raw != null) {
      try {
        const parsed = JSON.parse(raw);

        // 旧版配置是平铺结构（apiKey / localToken / popupDelayMs 都在顶层），
        // 当前格式改成 { settings, peers, secrets }。不迁移的话升级后 API Key 会"消失"，
        // 所有开关也会回落到默认值——这正是升级后"什么都没反应"的一部分原因。
        const isLegacy = !parsed.settings && (
          Object.prototype.hasOwnProperty.call(parsed, 'apiKey') ||
          Object.prototype.hasOwnProperty.call(parsed, 'localToken') ||
          Object.prototype.hasOwnProperty.call(parsed, 'popupDelayMs') ||
          Object.prototype.hasOwnProperty.call(parsed, 'selectionEnabled')
        );

        if (isLegacy) {

          this.warnings.push('检测到早期配置，已自动迁移到当前格式');
        }

        const source = isLegacy ? { settings: parsed, peers: [], secrets: {} } : parsed;
        const settings = defaultSettings();
        for (const k of SETTING_KEYS) {
          if (k !== 'apiKey' && Object.hasOwn(source.settings || {}, k)) settings[k] = source.settings[k];
        }
        delete settings.apiKey;

        // 逐项校验，非法项回落到默认值并记录，不让整份配置作废
        for (const key of SETTING_KEYS) {
          if (key === "apiKey") continue;
          const checked = validateValue(key, settings[key], this.languageContext());
          if (!checked.ok) {
            this.warnings.push(`配置项 ${key} 非法（${checked.error}），已重置为默认值`);
            settings[key] = SETTINGS_SCHEMA[key].default;
          } else {
            settings[key] = checked.value;
          }
        }

        this.data = {
          settings,
          peers: Array.isArray(source.peers)
            ? source.peers.filter(peer => peer && peer.clientId && peer.token)
            : [],
          secrets: source.secrets && typeof source.secrets === 'object' ? { ...source.secrets } : {}
        };

        if (!this.data.secrets.apiKey && source.settings?.apiKey) {
          this.data.secrets.apiKey = { plain: String(source.settings.apiKey) };
        }
        this.migrate = isLegacy || Boolean(source.settings?.apiKey || source.settings?.localToken);
      } catch (err) {
        this.backupCorruptFile();
        this.warnings.push(`配置文件损坏（${err.message}），已备份并恢复默认设置`);
        this.data = { settings: defaultSettings(), peers: [], secrets: {} };
      }
    }

    if (!this.data.secrets || typeof this.data.secrets !== 'object') this.data.secrets = {};

    // 首次启动就把默认配置落盘，方便用户查看/备份，也让"配置文件在哪"这件事可被解释
    if (raw == null) this.save();
  }

  backupCorruptFile() {
    try {
      const target = `${this.filePath}.corrupt-${Date.now()}`;
      fs.renameSync(this.filePath, target);
      this.warnings.push(`原配置已备份为 ${path.basename(target)}`);
    } catch (_) {
      /* 备份失败不阻断启动 */
    }
  }

  save() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({
        settings: Object.fromEntries(SETTING_KEYS.filter(k => k !== 'apiKey').map(k => [k,this.data.settings[k]])),
        secrets: this.data.secrets?.apiKey?.enc ? {apiKey: {enc: this.data.secrets.apiKey.enc}} : {},
        peers: this.data.peers.filter(p => p.token?.enc).map(p => ({...p,token:{enc:p.token.enc}}))
      }, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      this.warnings.push(`保存配置失败：${err.message}`);
    }
  }

  /* ---------------- 敏感字段 ---------------- */

  async sealSecret(plain) {
    if (!plain) return null;
    const storage = this.storage;
    if (storage) {
      try {
        const buffer = typeof storage.encryptStringAsync === 'function'
          ? await storage.encryptStringAsync(plain)
          : storage.encryptString(plain);
        return { enc: buffer.toString('base64') };
      } catch (_) {
        /* 不写入明文 */
      }
    }
    this.warnings.push('系统加密不可用，密钥仅在本次运行中有效。');
    return null;
  }

  async openSecret(sealed) {
    if (!sealed) return '';
    if (sealed.plain) return String(sealed.plain);
    if (!sealed.enc) return '';
    const storage = this.storage;
    if (!storage) return '';
    try {
      if (typeof storage.decryptStringAsync === 'function') {
        const buffer = Buffer.from(sealed.enc, 'base64');
        const first = await storage.decryptStringAsync(buffer);
        if (first && first.shouldReEncrypt) {
          const second = await storage.decryptStringAsync(buffer);
          return String((second && second.result) || '');
        }
        return String((first && first.result) || '');
      }
      return storage.decryptString(Buffer.from(sealed.enc, 'base64'));
    } catch (_) {
      return '';
    }
  }

  /** 密钥落盘串行化，避免并发写入互相覆盖 */
  queueSeal(apiKeyValue) {
    this.secretQueue = this.secretQueue
      .then(async () => {
        const sealed = await this.sealSecret(apiKeyValue);
        this.sessionOnly = Boolean(apiKeyValue && !sealed);
        this.data.secrets ||= {};
        if (sealed) this.data.secrets.apiKey = sealed;
        else delete this.data.secrets.apiKey;
        this.save();
      })
      .catch(err => console.error('[config] 密钥落盘失败:', err.message));
    return this.secretQueue;
  }

  /* ---------------- 读写 ---------------- */

  languageContext() {
    return { languages: Object.keys(this.languages) };
  }

  get(key) {
    if (key === 'apiKey') return this.apiKey;
    return this.data.settings[key];
  }

  getAll() {
    const settings = { ...this.data.settings };
    const apiKey = this.apiKey;
    return {
      ...settings,
      apiKey,
      hasApiKey: Boolean(apiKey),
      secureStorage: Boolean(this.storage),
      languages: this.languages,
      warnings: this.warnings.slice()
    };
  }

  /**
   * 批量更新。返回 { ok, errors, config }；非法项整体拒绝，不做部分写入。
   */
  set(patch) {
    if (!patch || typeof patch !== 'object') return { ok: false, errors: ['无效的配置内容'], config: this.getAll() };

    const errors = [];
    const next = {};
    for (const [key, value] of Object.entries(patch)) {
      if (!SETTINGS_SCHEMA[key]) {
        errors.push(`未知配置项 ${key}`);
        continue;
      }
      const checked = validateValue(key, value, this.languageContext());
      if (!checked.ok) {
        errors.push(`${key}：${checked.error}`);
        continue;
      }
      next[key] = checked.value;
    }

    if (errors.length) return { ok: false, errors, config: this.getAll() };

    for (const [key, value] of Object.entries(next)) {
      if (key === 'apiKey') {
        this.apiKey = value;
        this.queueSeal(value);
        continue;
      }
      this.data.settings[key] = value;
    }

    this.save();
    for (const fn of this.listeners) {
      try {
        fn(this.getAll());
      } catch (err) {
        console.error('[config] 监听器异常:', err.message);
      }
    }
    return { ok: true, errors: [], config: this.getAll() };
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  clearWarnings() {
    this.warnings = [];
  }

  /* ---------------- 配对（桌面端转发模式） ---------------- */

  listPeers() {
    return this.data.peers.map(p => ({ clientId: p.clientId, name: p.name, createdAt: p.createdAt }));
  }

  findPeer(clientId) {
    return this.data.peers.find(p => p.clientId === clientId) || null;
  }

  async upsertPeer({ clientId, name, token }) {
    const sealed = await this.sealSecret(token);
    if (!token) return false;
    const now = Date.now();
    const existing = this.findPeer(clientId);
    if (existing) {
      existing.name = name || existing.name;
      existing.token = sealed;
      existing.updatedAt = now;
    } else {
      this.data.peers.push({ clientId, name: name || '浏览器插件', token: sealed, createdAt: now });
    }
    this.peerTokens.set(String(clientId), String(token));
    this.save();
    return true;
  }

  verifyPeer(clientId, token) {
    if (!clientId || !token) return false;
    const expected = this.peerTokens.get(String(clientId));
    if (!expected) return false;
    const a = Buffer.from(String(expected));
    const b = Buffer.from(String(token));
    if (a.length !== b.length) return false;
    try {
      return crypto.timingSafeEqual(a, b);
    } catch (_) {
      return false;
    }
  }

  removePeer(clientId) {
    const id = String(clientId);
    this.data.peers = this.data.peers.filter(p => p.clientId !== id);
    this.peerTokens.delete(id);
    this.save();
  }

  /* ---------------- 配对码 ---------------- */

  issuePairingCode(ttlMs = 5 * 60 * 1000) {
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    this.pairing = { code, expiresAt: Date.now() + ttlMs };
    return { code, expiresAt: this.pairing.expiresAt };
  }

  getPairingCode() {
    if (!this.pairing) return null;
    if (Date.now() > this.pairing.expiresAt) {
      this.pairing = null;
      return null;
    }
    return { code: this.pairing.code, expiresAt: this.pairing.expiresAt };
  }

  consumePairingCode(code) {
    const current = this.getPairingCode();
    if (!current) return { ok: false, error: '配对码已过期，请在桌面端点“重新生成”' };
    const a = Buffer.from(String(current.code));
    const b = Buffer.from(String(code || ''));
    const same = a.length === b.length && crypto.timingSafeEqual(a, b);
    if (!same) return { ok: false, error: '配对码不正确' };
    this.pairing = null;
    return { ok: true };
  }
}

let instance = null;

function initConfig(options) {
  instance = new ConfigStore(options);
  return instance;
}

function getConfig() {
  if (!instance) throw new Error('配置尚未初始化');
  return instance;
}

module.exports = { initConfig, getConfig, SETTINGS_SCHEMA, SETTING_KEYS, defaultSettings };
