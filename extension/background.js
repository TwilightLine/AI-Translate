'use strict';

/**
 * 后台服务（MV3）。
 *
 * 职责：
 * 1. 设置存取（缺失键一律回落到默认值，不再出现 endpoint=undefined 这类问题）；
 * 2. 翻译请求：直连服务商（默认）或转发给桌面端（可选）；
 * 3. 向内容脚本提供流式增量（Port）与批量结果（message）；
 * 4. 按需注入内容脚本——默认不侵入任何页面，用户开启划词后才注册。
 */

importScripts('api.js','vault.js');
chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'}).catch(() => {});
for (const field of ['apiKey','desktopToken']) {
  vault.get(field).catch(() => console.warn('[ait] 请在设置中重新保存密钥或配对'));
}

const DEFAULTS = {
  mode: 'direct',            // direct | desktop
  apiBaseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  textModel: 'gpt-4o-mini',
  visionModel: 'gpt-4o-mini',
  sourceLanguage: 'auto',
  targetLanguage: 'zh-CN',
  temperature: 0.3,
  pageConcurrency: 3,
  selectionEnabled: false,   // 网页划词
  autoTranslate: false,      // 动态内容自动翻译
  renderMode: 'replace',     // replace | bilingual
  desktopPort: 37821,
  desktopClientId: ''
};

const BATCH_CHUNK_SIZE = 20;

/* ---------------- 设置 ---------------- */

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS).filter(k => k !== 'apiKey'));
  try { stored.apiKey = await vault.get('apiKey'); }
  catch { stored.apiKey = ''; stored.keyError = true; }
  const settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (stored[key] !== undefined && stored[key] !== null) settings[key] = stored[key];
  }
  if (stored.keyError) settings.keyError = true;
  return settings;
}

async function setSettings(patch) {
  const clean = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) clean[key] = value;
  }
  if (Object.hasOwn(clean,'apiKey')) {
    await vault.set('apiKey',clean.apiKey);
    delete clean.apiKey;
  }
  if (Object.keys(clean).length) await chrome.storage.local.set(clean);
  return getSettings();
}

async function getClientId() {
  const stored = await chrome.storage.local.get('clientId');
  if (stored.clientId) return stored.clientId;
  const id = `ext-${crypto.randomUUID()}`;
  await chrome.storage.local.set({ clientId: id });
  return id;
}

/* ---------------- 共享资源 ---------------- */

let sharedPromise = null;

function loadShared() {
  if (!sharedPromise) {
    sharedPromise = (async () => {
      const [prompts, languages] = await Promise.all([
        fetch(chrome.runtime.getURL('shared/prompts.json')).then(response => response.json()),
        fetch(chrome.runtime.getURL('shared/languages.json')).then(response => response.json())
      ]);
      return { prompts, languages };
    })();
  }
  return sharedPromise;
}

/* ---------------- 桌面端转发 ---------------- */

async function desktopRequest(path, payload, signal) {
  const settings = await getSettings();
  const desktopToken = await vault.get('desktopToken');
  if (!desktopToken || !settings.desktopClientId) {
    throw new Error('尚未与桌面端配对，请在扩展设置页填入配对码');
  }

  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 180000);

  try {
    const response = await fetch(`http://127.0.0.1:${settings.desktopPort}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Id': settings.desktopClientId,
        'X-Auth-Token': desktopToken
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    if (response.status === 401) {
      // 令牌失效（桌面端重装/解除配对）：清掉本地令牌，下次由用户重新配对
      await chrome.storage.local.remove('desktopToken');
      throw new Error('桌面端拒绝授权，请重新配对');
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`桌面端返回 ${response.status}${text ? `：${text.slice(0, 120)}` : ''}`);
    }

    return await response.json();
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('桌面端响应超时');
    throw err;
  } finally {
    signal?.removeEventListener('abort', abort);
    clearTimeout(timer);
  }
}

async function pairDesktop({ port, code, clientName }) {
  const clientId = await getClientId();
  const normalizedPort = Number(port) || DEFAULTS.desktopPort;

  const response = await fetch(`http://127.0.0.1:${normalizedPort}/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, clientId, clientName: clientName || '浏览器插件' })
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `配对失败（${response.status}）`);
  }

  const data = await response.json();
  await vault.set('desktopToken',data.token);
  await chrome.storage.local.set({
    desktopPort: normalizedPort,
    desktopClientId: clientId,
    mode: 'desktop'
  });
  if (data.targetLanguage) await chrome.storage.local.set({ targetLanguage: data.targetLanguage });
  return true;
}

async function pingDesktop(port) {
  const normalizedPort = Number(port) || DEFAULTS.desktopPort;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(`http://127.0.0.1:${normalizedPort}/ping`, { signal: controller.signal });
    if (!response.ok) return { ok: false, error: `桌面端返回 ${response.status}` };
    const data = await response.json();
    return { ok: true, service: data.service, version: data.version };
  } catch (_) {
    return { ok: false, error: '未检测到桌面端服务（请确认已启用本地转发服务）' };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 翻译 ---------------- */

function providerOptions(settings, messages, model) {
  return {
    baseUrl: settings.apiBaseUrl,
    apiKey: settings.apiKey,
    model: model || settings.textModel,
    temperature: settings.temperature,
    messages
  };
}

async function translateOne({ text, source, target, signal }) {
  const settings = await getSettings();

  if (settings.mode === 'desktop') {
    const data = await desktopRequest('/translate', {
      text,
      sourceLanguage: source || settings.sourceLanguage,
      targetLanguage: target || settings.targetLanguage
    });
    return data.result || '';
  }

  const { prompts, languages } = await loadShared();
  const messages = self.AitApi.buildTextMessages({
    prompts,
    languages,
    text,
    source: source || settings.sourceLanguage,
    target: target || settings.targetLanguage
  });

  let output = '';
  for await (const delta of self.AitApi.streamChat({ ...providerOptions(settings, messages), signal })) {
    output += delta;
  }
  return self.AitApi.normalizeTranslation(self.AitApi.stripCodeFences(output));
}

const activeBatches = new Map();
const translations = new Map();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local') translations.clear();
});

async function translateBatch({ texts, source, target }, signal) {
  const settings = await getSettings();
  const list = Array.isArray(texts) ? texts.map(item => String(item == null ? '' : item)) : [];
  const results = new Array(list.length).fill('');

  if (!list.length) return { results, failed: 0 };

  if (settings.mode === 'desktop') {
    const data = await desktopRequest('/translate-batch', {
      texts: list,
      sourceLanguage: source || settings.sourceLanguage,
      targetLanguage: target || settings.targetLanguage
    }, signal);
    return { results: data.results || results, failed: 0 };
  }

  const { prompts, languages } = await loadShared();
  const prefix = JSON.stringify([settings.apiBaseUrl, settings.textModel, settings.temperature,
    source || settings.sourceLanguage, target || settings.targetLanguage]);
  const keys = list.map(text => prefix + text.trim());
  const pending = [];
  for (let i = 0; i < list.length; i++) {
    const cached = translations.get(keys[i]);
    if (cached && cached.expires > Date.now()) results[i] = cached.value;
    else if (list[i].trim()) pending.push(i);
  }

  let failed = 0;

  for (let start = 0; start < pending.length; start += BATCH_CHUNK_SIZE) {
    const chunk = pending.slice(start, start + BATCH_CHUNK_SIZE);
    const items = chunk.map(index => ({ id: index, text: list[index].trim() }));

    try {
      const messages = self.AitApi.buildBatchMessages({
        prompts,
        languages,
        items,
        source: source || settings.sourceLanguage,
        target: target || settings.targetLanguage
      });

      let raw = '';
      for await (const delta of self.AitApi.streamChat({ ...providerOptions(settings, messages), signal })) raw += delta;

      const parsed = JSON.parse(self.AitApi.stripCodeFences(raw));
      if (!Array.isArray(parsed)) throw new Error('返回结构不是数组');

      for (const item of parsed) {
        if (!item) continue;
        const id = Number(item.id);
        if (chunk.includes(id) && typeof item.text === 'string' && item.text) {
          results[id] = self.AitApi.normalizeTranslation(item.text);
        }
      }
    } catch (err) {
      if (!(err instanceof SyntaxError) && err.message !== '返回结构不是数组') throw err;
    }
    for (const i of chunk) {
      if (!results[i]) { failed++; continue; }
      if (signal.aborted || keys[i].length + results[i].length > 8000) continue;
      if (translations.size >= 1000) translations.delete(translations.keys().next().value);
      translations.set(keys[i], { value: results[i], expires: Date.now() + 600000 });
    }
  }
  return { results, failed };
}

async function translateImage(dataUrl) {
  const settings = await getSettings();

  if (settings.mode === 'desktop') {
    const data = await desktopRequest('/translate-image', { image: dataUrl });
    return data.result || '';
  }

  const { prompts, languages } = await loadShared();
  const messages = self.AitApi.buildImageMessages({
    prompts,
    languages,
    dataUrl,
    target: settings.targetLanguage
  });

  let output = '';
  if (!settings.visionModel) throw new Error('请先在插件设置中填写支持图片输入的视觉模型');
  for await (const delta of self.AitApi.streamChat(
    providerOptions(settings, messages, settings.visionModel)
  )) {
    output += delta;
  }
  return self.AitApi.normalizeTranslation(self.AitApi.stripCodeFences(output));
}

/* ---------------- 流式通道 ---------------- */

function safePost(port, payload) {
  try {
    port.postMessage(payload);
  } catch (_) {
    /* 侧边被关闭 */
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'ait-translate') return;

  let controller = null;

  port.onMessage.addListener(async message => {
    if (message.type === 'cancel') {
      if (controller) controller.abort();
      return;
    }

    if (message.type !== 'start') return;

    if (controller) controller.abort();
    controller = new AbortController();
    const signal = controller.signal;

    try {
      const settings = await getSettings();
      const text = String(message.text || '').trim();
      if (!text) throw new Error('没有可翻译的内容');

      if (settings.mode === 'desktop') {
        safePost(port, { type: 'delta', text: '正在通过桌面端翻译…' });
        const result = await translateOne({ text, source: message.source, target: message.target, signal });
        safePost(port, { type: 'done', text: result });
        return;
      }

      const { prompts, languages } = await loadShared();
      const messages = self.AitApi.buildTextMessages({
        prompts,
        languages,
        text,
        source: message.source || settings.sourceLanguage,
        target: message.target || settings.targetLanguage
      });

      let output = '';
      for await (const delta of self.AitApi.streamChat({ ...providerOptions(settings, messages), signal })) {
        output += delta;
        safePost(port, { type: 'delta', text: self.AitApi.normalizeTranslation(output) });
      }
      safePost(port, { type: 'done', text: self.AitApi.normalizeTranslation(self.AitApi.stripCodeFences(output)) });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      safePost(port, { type: 'error', error: (err && err.message) || '翻译失败' });
    } finally {
      controller = null;
    }
  });

  port.onDisconnect.addListener(() => {
    if (controller) controller.abort();
  });
});

/* ---------------- 内容脚本 ---------------- */

const CONTENT_SCRIPT_ID = 'ait-selection';

async function ensureContentScript(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: 'ait:ping' });
    if (response && response.ok) return true;
  } catch (_) {
    /* 未注入，继续注入 */
  }
  await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  return true;
}

async function applySelectionRegistration(enabled) {
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: [CONTENT_SCRIPT_ID] });
  const exists = registered.length > 0;

  if (!enabled) {
    if (exists) await chrome.scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] });
    return { enabled: false };
  }

  const granted = await chrome.permissions.contains({ origins: ['*://*/*'] });
  if (!granted) {
    throw new Error('启用网页划词需要“读取和更改网页数据”权限，请在设置页重新开启并允许');
  }

  if (!exists) {
    await chrome.scripting.registerContentScripts([
      {
        id: CONTENT_SCRIPT_ID,
        matches: ['http://*/*', 'https://*/*'],
        js: ['content.js'],
        runAt: 'document_idle',
        allFrames: false,
        persistAcrossSessions: true
      }
    ]);
  }
  return { enabled: true };
}

/* ---------------- 消息 ---------------- */

const MESSAGE_HANDLERS = {
  'ait:settings:get': async (_, sender) => {
    const settings = await getSettings();
    if (!sender.url?.startsWith(chrome.runtime.getURL(''))) delete settings.apiKey;
    return { ok: true, settings };
  },

  'ait:settings:set': async message => ({ ok: true, settings: await setSettings(message.patch) }),

  'ait:selection:set': async message => {
    const result = await applySelectionRegistration(Boolean(message.enabled));
    await setSettings({ selectionEnabled: Boolean(message.enabled) });
    return { ok: true, ...result };
  },

  'ait:batch:cancel': async (message, sender) => {
    const key = sender.tab?.id + '/' + message.job;
    for (const controller of activeBatches.get(key) || []) controller.abort();
    return { ok: true };
  },

  'ait:translate:batch': async (message, sender) => {
    const key = sender.tab?.id + '/' + message.job;
    const controllers = activeBatches.get(key) || new Set();
    activeBatches.set(key, controllers);
    const controller = new AbortController();
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      return { ok: true, ...await translateBatch(message, controller.signal) };
    } catch (err) {
      return { ok: false, status: err.status, retryMs: err.retryMs, error: controller.signal.aborted ? '请求超时或已取消' : err.message };
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
      if (!controllers.size) activeBatches.delete(key);
    }
  },

  'ait:translate:image': async message => {
    const text = await translateImage(message.dataUrl);
    return { ok: true, text };
  },

  'ait:desktop:pair': async message => {
    await pairDesktop({ port: message.port, code: message.code, clientName: message.clientName });
    return { ok: true, settings: await getSettings() };
  },

  'ait:desktop:ping': async message => ({ ok: true, ...(await pingDesktop(message.port)) }),

  'ait:desktop:unpair': async () => {
    await vault.set('desktopToken','');
    await setSettings({ mode: 'direct' });
    return { ok: true, settings: await getSettings() };
  },

  'ait:capture': async message => {
    const tab = message.tabId ? { id: message.tabId } : await getActiveTab();
    if (!tab || !tab.id) throw new Error('找不到当前标签页');
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
    return { ok: true, dataUrl };
  },

  'ait:ensure-content': async message => {
    await ensureContentScript(message.tabId);
    return { ok: true };
  }
};

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[message && message.type];
  if (!handler) return false;

  if (!sender.url?.startsWith(chrome.runtime.getURL('')) &&
      ['ait:settings:set','ait:desktop:pair','ait:desktop:unpair'].includes(message.type)) return false;
  handler(message, sender)
    .then(sendResponse)
    .catch(err => sendResponse({ ok: false, error: (err && err.message) || '未知错误' }));

  return true;
});

/* ---------------- 右键菜单 ---------------- */

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'ait-page',
      title: '翻译整个网页',
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: 'ait-selection',
      title: '翻译选中文字',
      contexts: ['selection']
    });
    chrome.contextMenus.create({
      id: 'ait-restore',
      title: '恢复网页原文',
      contexts: ['page']
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab || !tab.id) return;

  try {
    await ensureContentScript(tab.id);
    if (info.menuItemId === 'ait-page') {
      chrome.tabs.sendMessage(tab.id, { type: 'ait:page-translate' });
    } else if (info.menuItemId === 'ait-restore') {
      chrome.tabs.sendMessage(tab.id, { type: 'ait:page-restore' });
    } else if (info.menuItemId === 'ait-selection') {
      chrome.tabs.sendMessage(tab.id, {
        type: 'ait:translate-selection',
        text: info.selectionText || ''
      });
    }
  } catch (err) {
    console.warn('[ait] 右键菜单执行失败:', err.message);
  }
});
