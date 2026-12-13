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
    lastOrigin = originOf(settings.apiBaseUrl);
    $('apiKey').value = settings.apiKey || '';
    if (settings.keyError) $('apiKey').placeholder = '无法解密，请重新输入密钥';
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

  let lastOrigin = '';
  const originOf = input => {
    try { return new URL(input).origin; } catch { return ''; }
  };
  function clearProvider() {
    for (const id of ['apiKey','textModel','visionModel']) $(id).value = '';
    $('models').replaceChildren();
    $('apiKey').type = 'password';
    $('btnReveal').textContent = '显示';
  }
  function changed() {
    const origin = originOf(value('apiBaseUrl'));
    if (origin !== lastOrigin) {
      clearProvider();
      lastOrigin = origin;
      setStatus('statusApi','接口域名已变更，请重新填写对应的密钥与模型。','warn');
    }
  }
  $('apiBaseUrl').addEventListener('input', changed);
  for (const [id, url] of Object.entries({
    useDeepSeek:'https://api.deepseek.com/v1',
    useOpenAI:'https://api.openai.com/v1',
    useCustom:''
  })) {
    $(id).addEventListener('click', () => {
      $('apiBaseUrl').value = url;
      changed();
      $(url ? 'apiKey' : 'apiBaseUrl').focus();
    });
  }
  function endpoint() {
    const url = new URL(value('apiBaseUrl'));
    if (url.origin !== lastOrigin) {
      changed();
      throw new Error('接口已变更，请重新输入对应密钥。');
    }
    const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
    if (url.username || url.password || url.search || url.hash ||
        !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
      throw new Error('请使用 HTTPS 接口地址或本机 HTTP 地址，不要包含账号、查询参数或密钥。');
    }
    return url;
  }
  $('loadModels').addEventListener('click', async () => {
    const key = value('apiKey');
    const base = value('apiBaseUrl');
    if (!key) return setStatus('statusApi','请先填写 API Key。','warn');
    $('loadModels').disabled = true;
    try {
      const url = endpoint();
      if (!await chrome.permissions.request({origins:[url.protocol+'//'+url.hostname+'/*']})) {
        return setStatus('statusApi','未获得域名授权，没有发送请求。','warn');
      }
      if (key !== value('apiKey') || base !== value('apiBaseUrl')) return;
      setStatus('statusApi','正在获取模型列表…');
      const response = await fetch(base.replace(/\/+$/, '').replace(/\/chat\/completions$/, '') + '/models', {
        headers:{ Authorization:'Bearer ' + key }, redirect:'error', signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (key !== value('apiKey') || base !== value('apiBaseUrl')) return;
      const ids = (data.data || []).map(item=>item.id).filter(id=>typeof id === 'string' && id);
      if (!ids.length) throw new Error('没有返回模型');
      $('models').replaceChildren(...ids.map(id=>new Option(id,id)));
      $('textModel').focus();
      setStatus('statusApi','已获取 ' + ids.length + ' 个模型。请在文本模型框中选择支持对话的模型，再保存。');
    } catch (e) {
      setStatus('statusApi','无法获取列表（' + e.message + '）。可直接填写服务商提供的模型 ID。','warn');
    } finally {
      $('loadModels').disabled = false;
    }
  });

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
      const url = endpoint();
      origin = url.protocol + '//' + url.hostname;
    } catch (e) {
      setStatus('statusApi', e.message, 'err');
      return;
    }

    // 权限请求必须在用户手势的同步栈里发起，所以先 request 再保存
    chrome.permissions
      .request({ origins: [`${origin}/*`] })
      .then(async granted => {
        if (!granted) return setStatus('statusApi', '未获得域名授权，已保留原有设置。', 'warn');
        if (baseUrl !== value('apiBaseUrl') || apiKey !== value('apiKey')) return;
        await save(
          { apiBaseUrl: baseUrl, apiKey, textModel, visionModel, temperature },
          'statusApi',
          '已保存。打开外文网页，点击插件中的整页翻译即可使用。'
        );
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
