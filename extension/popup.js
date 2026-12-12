'use strict';

(() => {
  const $ = id => document.getElementById(id);
  let settings = {};

  function send(message) {
    return chrome.runtime.sendMessage(message).catch(err => ({ ok: false, error: err.message }));
  }

  function setStatus(text, isError) {
    const el = $('status');
    el.textContent = text || '';
    el.className = `status${isError ? ' err' : ''}`;
  }

  async function activeTab() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab;
  }

  function renderModeTag() {
    $('modeTag').textContent = settings.mode === 'desktop'
      ? `桌面端 :${settings.desktopPort}`
      : '直连接口';
  }

  function renderSelection() {
    $('selectionState').textContent = settings.selectionEnabled ? '已开启' : '未开启';
  }

  async function load() {
    const response = await send({ type: 'ait:settings:get' });
    settings = (response && response.settings) || {};

    const languagesResponse = await fetch(chrome.runtime.getURL('shared/languages.json'))
      .then(r => r.json())
      .catch(() => ({}));

    const target = $('targetLanguage');
    target.replaceChildren(
      ...Object.entries(languagesResponse)
        .filter(([code]) => code !== 'auto')
        .map(([code, label]) => new Option(label, code))
    );
    if (settings.targetLanguage) target.value = settings.targetLanguage;
    $('renderMode').value = settings.renderMode || 'replace';

    renderModeTag();
    renderSelection();

    if (!settings.apiKey && settings.mode !== 'desktop') {
      $('btnTranslate').textContent = '开始设置翻译服务';
      setStatus('只需配置一次。选择服务商并填写自己的 API Key。');
    }
  }

  async function save(patch) {
    const response = await send({ type: 'ait:settings:set', patch });
    if (response && response.ok) settings = response.settings;
    return response;
  }

  async function ensureContentAndSend(message) {
    const tab = await activeTab();
    if (!tab || !tab.id) {
      setStatus('找不到当前标签页', true);
      return false;
    }
    if (/^(chrome|edge|about|chrome-extension):/i.test(tab.url || '')) {
      setStatus('浏览器内置页面无法翻译', true);
      return false;
    }
    const ensured = await send({ type: 'ait:ensure-content', tabId: tab.id });
    if (!ensured || !ensured.ok) {
      setStatus(`无法注入脚本：${(ensured && ensured.error) || '未知错误'}`, true);
      return false;
    }
    try {
      await chrome.tabs.sendMessage(tab.id, message);
      return true;
    } catch (err) {
      setStatus(`操作失败：${err.message}`, true);
      return false;
    }
  }

  $('targetLanguage').addEventListener('change', event => save({ targetLanguage: event.target.value }));
  $('renderMode').addEventListener('change', event => save({ renderMode: event.target.value }));

  $('btnTranslate').addEventListener('click', async () => {
    if (!settings.apiKey && settings.mode !== 'desktop') return chrome.runtime.openOptionsPage();
    setStatus('正在翻译…');
    const ok = await ensureContentAndSend({ type: 'ait:page-translate' });
    if (ok) window.close();
  });

  $('btnRestore').addEventListener('click', async () => {
    const ok = await ensureContentAndSend({ type: 'ait:page-restore' });
    if (ok) {
      setStatus('已恢复原文');
      setTimeout(() => window.close(), 400);
    }
  });

  $('btnShot').addEventListener('click', async () => {
    setStatus('准备截图…');
    const ok = await ensureContentAndSend({ type: 'ait:shot' });
    if (ok) window.close();
  });

  $('linkOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });

  load().catch(err => setStatus(`读取设置失败：${err.message}`, true));
})();
