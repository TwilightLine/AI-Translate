'use strict';

(() => {
  const $ = id => document.getElementById(id);
  let settings = {};

  function send(message) {
    return chrome.runtime.sendMessage(message).catch(err => ({ ok: false, error: err.message }));
  }

  function setStatus(id, message, type = 'ok') {
    const el = $(id);
    if (!el) return;
    el.textContent = message || '';
    el.className = `status ${type}`;
  }

  function value(id) {
    const el = $(id);
    return el ? String(el.value || '').trim() : '';
  }

  function checked(id) {
    return Boolean($(id) && $(id).checked);
  }

  /* ---------------- 渲染 ---------------- */

  function fillLanguages(languages) {
    const entries = Object.entries(languages || {});
    if (!entries.length) return;
    $('sourceLanguage').replaceChildren(...entries.map(([code, label]) => new Option(label, code)));
    $('targetLanguage').replaceChildren(
      ...entries.filter(([code]) => code !== 'auto').map(([code, label]) => new Option(label, code))
    );
  }

  function render() {
    $('apiBaseUrl').value = settings.apiBaseUrl || '';
    $('apiKey').value = settings.apiKey || '';
    $('textModel').value = settings.textModel || '';
    $('visionModel').value = settings.visionModel || '';
    $('temperature').value = String(settings.temperature ?? 0.3);
    $('temperatureValue').textContent = Number(settings.temperature ?? 0.3).toFixed(1);

    $('mode').value = settings.mode || 'direct';
    $('desktopBox').classList.toggle('hidden', $('mode').value !== 'desktop');
    $('desktopPort').value = String(settings.desktopPort || 37821);

    if (settings.sourceLanguage) $('sourceLanguage').value = settings.sourceLanguage;
    if (settings.targetLanguage) $('targetLanguage').value = settings.targetLanguage;
    $('pageConcurrency').value = String(settings.pageConcurrency || 3);
    $('renderMode').value = settings.renderMode || 'replace';
    $('autoTranslate').checked = Boolean(settings.autoTranslate);
    $('selectionEnabled').checked = Boolean(settings.selectionEnabled);
  }

  async function reload() {
    const response = await send({ type: 'ait:settings:get' });
    if (response && response.ok) settings = response.settings;
    return settings;
  }

  async function save(patch, statusId, message = '已保存') {
    const response = await send({ type: 'ait:settings:set', patch });
    if (!response || !response.ok) {
      setStatus(statusId, (response && response.error) || '保存失败', 'err');
      return false;
    }
    settings = response.settings;
    setStatus(statusId, message, 'ok');
    return true;
  }

  /* ---------------- 接口 ---------------- */

  $('btnReveal').addEventListener('click', () => {
    const input = $('apiKey');
    const revealing = input.type === 'password';
    input.type = revealing ? 'text' : 'password';
    $('btnReveal').textContent = revealing ? '隐藏' : '显示';
  });

  $('temperature').addEventListener('input', event => {
    $('temperatureValue').textContent = Number(event.target.value).toFixed(1);
  });

  $('btnSaveApi').addEventListener('click', () => {
    const baseUrl = value('apiBaseUrl');
    const apiKey = value('apiKey');
    const textModel = value('textModel');
    const visionModel = value('visionModel');
    const temperature = Number($('temperature').value);

    if (!baseUrl || !apiKey || !textModel) {
      setStatus('statusApi', '请先填写接口地址、API Key 和文本模型', 'err');
      return;
    }

    let origin;
    try {
      origin = new URL(baseUrl).origin;
    } catch (_) {
      setStatus('statusApi', '接口地址不是合法的 URL', 'err');
      return;
    }

    // 权限请求必须在用户手势的同步栈里发起，所以先 request 再保存
    chrome.permissions
      .request({ origins: [`${origin}/*`] })
      .then(async granted => {
        const ok = await save(
          { apiBaseUrl: baseUrl, apiKey, textModel, visionModel, temperature },
          'statusApi',
          granted ? `已保存，并授权访问 ${origin}` : '已保存，但未授权访问该域名，翻译会失败'
        );
        if (ok && !granted) setStatus('statusApi', '已保存，但未授权访问该域名，请在地址栏左侧的扩展权限里允许', 'warn');
      })
      .catch(err => setStatus('statusApi', `授权失败：${err.message}`, 'err'));
  });

  /* ---------------- 运行方式 ---------------- */

  $('mode').addEventListener('change', async event => {
    const mode = event.target.value;
    $('desktopBox').classList.toggle('hidden', mode !== 'desktop');
    await save({ mode }, 'statusDesktop');
  });

  $('btnPair').addEventListener('click', async () => {
    const port = Number($('desktopPort').value) || 37821;
    const code = value('pairCode');
    if (!/^\d{6}$/.test(code)) {
      setStatus('statusDesktop', '请输入 6 位数字配对码', 'err');
      return;
    }
    setStatus('statusDesktop', '正在配对…');
    const response = await send({ type: 'ait:desktop:pair', port, code });
    if (response && response.ok) {
      settings = response.settings;
      render();
      $('pairCode').value = '';
      setStatus('statusDesktop', '配对成功，现在可以通过桌面端翻译', 'ok');
    } else {
      setStatus('statusDesktop', (response && response.error) || '配对失败', 'err');
    }
  });

  $('btnPing').addEventListener('click', async () => {
    const port = Number($('desktopPort').value) || 37821;
    setStatus('statusDesktop', '正在检测…');
    const response = await send({ type: 'ait:desktop:ping', port });
    if (response && response.ok) {
      setStatus('statusDesktop', `已连接：${response.service || 'AI Translate'}（协议 v${response.version || 2}）`, 'ok');
    } else {
      setStatus('statusDesktop', (response && response.error) || '未检测到桌面端', 'err');
    }
  });

  $('btnUnpair').addEventListener('click', async () => {
    const response = await send({ type: 'ait:desktop:unpair' });
    if (response && response.ok) {
      settings = response.settings;
      render();
      setStatus('statusDesktop', '已解除配对，已切回直连模式', 'ok');
    }
  });

  /* ---------------- 翻译 ---------------- */

  $('btnSaveTranslate').addEventListener('click', () =>
    save(
      {
        sourceLanguage: value('sourceLanguage'),
        targetLanguage: value('targetLanguage'),
        pageConcurrency: Number(value('pageConcurrency')),
        renderMode: value('renderMode'),
        autoTranslate: checked('autoTranslate')
      },
      'statusTranslate'
    )
  );

  /* ---------------- 划词 ---------------- */

  $('selectionEnabled').addEventListener('change', event => {
    const enabled = event.target.checked;

    if (!enabled) {
      send({ type: 'ait:selection:set', enabled: false }).then(() => {
        setStatus('statusSelection', '已关闭，不再向任何页面注入脚本', 'ok');
      });
      return;
    }

    // 同样必须在手势同步栈里 request
    chrome.permissions
      .request({ origins: ['*://*/*'] })
      .then(async granted => {
        if (!granted) {
          $('selectionEnabled').checked = false;
          setStatus('statusSelection', '未授权网页访问权限，划词未开启', 'err');
          return;
        }
        const response = await send({ type: 'ait:selection:set', enabled: true });
        if (response && response.ok) {
          setStatus('statusSelection', '已开启，刷新网页后生效', 'ok');
        } else {
          $('selectionEnabled').checked = false;
          setStatus('statusSelection', (response && response.error) || '开启失败', 'err');
        }
      })
      .catch(err => {
        $('selectionEnabled').checked = false;
        setStatus('statusSelection', `授权失败：${err.message}`, 'err');
      });
  });

  /* ---------------- 启动 ---------------- */

  async function init() {
    await reload();

    const languages = await fetch(chrome.runtime.getURL('shared/languages.json'))
      .then(response => response.json())
      .catch(() => ({}));
    fillLanguages(languages);

    render();

    const ping = await send({ type: 'ait:desktop:ping', port: settings.desktopPort || 37821 });
    if (ping && ping.ok) {
      setStatus('statusDesktop', `桌面端已就绪（${ping.service || 'AI Translate'}）`, 'ok');
    }
  }

  init().catch(err => setStatus('statusApi', `初始化失败：${err.message}`, 'err'));
})();
