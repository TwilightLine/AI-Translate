'use strict';

(() => {
  const bridge = window.bridge;
  const $ = id => document.getElementById(id);

  const TABS = ['api', 'translate', 'extension', 'privacy', 'about'];
  let config = {};
  let info = {};

  /* ---------------- 通用 ---------------- */

  function switchTab(name) {
    const target = TABS.includes(name) ? name : 'api';
    for (const tab of document.querySelectorAll('.tab')) {
      tab.classList.toggle('active', tab.dataset.tab === target);
    }
    for (const panel of document.querySelectorAll('.panel')) {
      panel.classList.toggle('active', panel.id === `panel-${target}`);
    }
  }

  function setStatus(id, message, type = 'ok') {
    const el = $(id);
    if (!el) return;
    el.textContent = message;
    el.className = `status show ${type}`;
    if (el.__timer) clearTimeout(el.__timer);
    el.__timer = setTimeout(() => {
      el.className = 'status';
    }, type === 'err' ? 9000 : 5000);
  }

  function value(id) {
    const el = $(id);
    return el ? String(el.value || '').trim() : '';
  }

  function checked(id) {
    const el = $(id);
    return Boolean(el && el.checked);
  }

  /* ---------------- 填充 ---------------- */

  function fillLanguages(languages) {
    const entries = Object.entries(languages || {});
    if (!entries.length) return;
    const source = $('sourceLanguage');
    const target = $('targetLanguage');
    source.replaceChildren(...entries.map(([code, label]) => new Option(label, code)));
    target.replaceChildren(
      ...entries.filter(([code]) => code !== 'auto').map(([code, label]) => new Option(label, code))
    );
  }

  function applyConfig(next) {
    config = next || {};
    $('apiBaseUrl').value = config.apiBaseUrl || '';
    $('apiKey').value = config.apiKey || '';
    $('textModel').value = config.textModel || '';
    $('visionModel').value = config.visionModel || '';
    $('temperature').value = String(config.temperature ?? 0.3);
    $('temperatureValue').textContent = Number(config.temperature ?? 0.3).toFixed(1);

    fillLanguages(config.languages);
    if (config.sourceLanguage) $('sourceLanguage').value = config.sourceLanguage;
    if (config.targetLanguage) $('targetLanguage').value = config.targetLanguage;

    $('selectionEnabled').checked = Boolean(config.selectionEnabled);
    $('screenshotEnabled').checked = Boolean(config.screenshotEnabled);
    $('copyFallbackEnabled').checked = Boolean(config.copyFallbackEnabled);
    $('cacheEnabled').checked = Boolean(config.cacheEnabled);
    $('cacheTtlHours').value = String(config.cacheTtlHours ?? 168);

    $('localServerEnabled').checked = Boolean(config.localServerEnabled);
    $('localPort').value = String(config.localPort ?? 37821);

    $('privacyAccepted').checked = Boolean(config.privacyAccepted);

    if (info.extensionDir) $('extensionDir').textContent = info.extensionDir;

    if (Array.isArray(config.warnings) && config.warnings.length) {
      setStatus('statusApi', config.warnings.join('；'), 'warn');
    }
  }

  function renderServer(status) {
    const server = status || {};
    if (server.running) {
      $('serverState').textContent = `运行中 · 127.0.0.1:${server.port}`;
    } else if (server.lastError) {
      $('serverState').textContent = server.lastError;
    } else if (!server.enabled) {
      $('serverState').textContent = '未启用';
    } else {
      $('serverState').textContent = '未运行';
    }
    renderPeers(server.peers || []);
  }

  function renderPeers(peers) {
    const list = $('peerList');
    if (!peers.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = '暂无已配对客户端';
      list.replaceChildren(empty);
      return;
    }

    list.replaceChildren(
      ...peers.map(peer => {
        const row = document.createElement('div');
        row.className = 'peer';

        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = peer.name || '浏览器插件';

        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = peer.createdAt ? new Date(peer.createdAt).toLocaleDateString() : '';

        const remove = document.createElement('button');
        remove.textContent = '解除';
        remove.addEventListener('click', async () => {
          const next = await bridge.server.removePeer(peer.clientId);
          renderServer(next);
        });

        row.append(name, meta, remove);
        return row;
      })
    );
  }

  function showPairCard(issued) {
    if (!issued || !issued.code) return;
    $('pairCard').hidden = false;
    $('pairCode').textContent = issued.code;
    const minutes = Math.max(1, Math.round((issued.expiresAt - Date.now()) / 60000));
    $('pairExpire').textContent = `有效期约 ${minutes} 分钟，配对成功后立即失效`;
  }

  function renderAbout() {
    $('appVersion').textContent = info.version || '-';
    $('electronVersion').textContent = info.electron || '-';

    const selection = info.selection || {};
    $('hookState').textContent = selection.hookAvailable ? '正常' : `不可用${selection.hookError ? '：' + selection.hookError : ''}`;
    $('uiaState').textContent = selection.uiaAvailable ? '正常' : `不可用（${selection.uiaDisabledReason || '未知原因'}）`;

    const failures = Array.isArray(info.shortcuts) ? info.shortcuts : [];
    $('shortcutState').textContent = failures.length
      ? failures.map(item => `${item.accelerator}（${item.label}）已被其它程序占用`).join('；')
      : '正常';
    if (failures.length) $('shortcutState').style.color = '#e0b36a';

    $('logPath').textContent = info.logFile || '-';
  }

  /* ---------------- 保存 ---------------- */

  async function save(patch, statusId, okMessage = '已保存') {
    const result = await bridge.config.set(patch);
    if (!result || !result.ok) {
      setStatus(statusId, (result && result.errors ? result.errors.join('；') : '保存失败'), 'err');
      return false;
    }
    applyConfig(result.config);
    if (result.server) renderServer(result.server);
    setStatus(statusId, okMessage, 'ok');
    return true;
  }

  /* ---------------- 事件 ---------------- */

  function bind() {
    for (const tab of document.querySelectorAll('.tab')) {
      tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    }
    bridge.config.onTab(tab => switchTab(tab));

    $('temperature').addEventListener('input', event => {
      $('temperatureValue').textContent = Number(event.target.value).toFixed(1);
    });

    $('btnReveal').addEventListener('click', () => {
      const input = $('apiKey');
      const revealing = input.type === 'password';
      input.type = revealing ? 'text' : 'password';
      $('btnReveal').textContent = revealing ? '隐藏' : '显示';
    });

    $('btnSaveApi').addEventListener('click', () =>
      save(
        {
          apiBaseUrl: value('apiBaseUrl'),
          apiKey: value('apiKey'),
          textModel: value('textModel'),
          visionModel: value('visionModel'),
          temperature: Number($('temperature').value)
        },
        'statusApi'
      )
    );

    $('btnTest').addEventListener('click', async () => {
      const button = $('btnTest');
      button.disabled = true;
      setStatus('statusApi', '正在连接…', 'ok');
      try {
        const result = await bridge.config.test({
          apiBaseUrl: value('apiBaseUrl'),
          apiKey: value('apiKey'),
          textModel: value('textModel')
        });
        if (result.ok) setStatus('statusApi', `连接成功，模型返回：${result.sample || '（空）'}`, 'ok');
        else setStatus('statusApi', `连接失败：${result.error}`, 'err');
      } finally {
        button.disabled = false;
      }
    });

    $('btnSaveTranslate').addEventListener('click', () =>
      save(
        {
          sourceLanguage: value('sourceLanguage'),
          targetLanguage: value('targetLanguage'),
          selectionEnabled: checked('selectionEnabled'),
          screenshotEnabled: checked('screenshotEnabled'),
          copyFallbackEnabled: checked('copyFallbackEnabled'),
          cacheEnabled: checked('cacheEnabled'),
          cacheTtlHours: Number($('cacheTtlHours').value)
        },
        'statusTranslate'
      )
    );

    $('btnClearCache').addEventListener('click', async () => {
      const result = await bridge.app.clearCache();
      setStatus('statusTranslate', `缓存已清除（当前 ${result.size} 条）`, 'ok');
    });

    $('btnSaveExtension').addEventListener('click', () =>
      save(
        {
          localServerEnabled: checked('localServerEnabled'),
          localPort: Number($('localPort').value)
        },
        'statusExtension',
        '已保存，服务状态已更新'
      )
    );

    $('btnRegenerateCode').addEventListener('click', async () => {
      if (!checked('localServerEnabled')) {
        setStatus('statusExtension', '请先启用本地转发服务并保存，再生成配对码', 'warn');
        return;
      }
      const issued = await bridge.server.regenerateCode();
      showPairCard(issued);
      setStatus('statusExtension', '配对码已生成', 'ok');
    });

    $('btnOpenExtensionDir').addEventListener('click', () => bridge.app.openExtensionDir());
    $('btnInstallGuide').addEventListener('click', () => bridge.app.openInstallGuide());
    $('btnCopyExtensionDir').addEventListener('click', async () => {
      const dir = $('extensionDir').textContent || '';
      if (!dir) return;
      await bridge.app.copyText(dir);
      const button = $('btnCopyExtensionDir');
      button.textContent = '已复制';
      setTimeout(() => {
        button.textContent = '复制路径';
      }, 1200);
    });

    $('btnSavePrivacy').addEventListener('click', () =>
      save({ privacyAccepted: checked('privacyAccepted') }, 'statusPrivacy')
    );

    $('btnLicense').addEventListener('click', () => bridge.app.openLicense());
    $('btnLog').addEventListener('click', () => bridge.app.openLog());

    $('btnTestSelection').addEventListener('click', async () => {
      const button = $('btnTestSelection');
      button.disabled = true;
      setStatus('statusAbout', '正在读取系统选区…', 'ok');
      try {
        const result = await bridge.app.testSelection();
        if (result.hasSelection) {
          setStatus('statusAbout', `取词成功（${result.length} 字）：${result.preview}`, 'ok');
        } else {
          const reasons = {
            'no-textpattern': '当前焦点窗口没有向系统暴露文本模式（自绘界面 / 部分远程桌面）。可以换一个普通应用再试，或使用 Ctrl+Shift+T。',
            'no-focus': '系统没有报告焦点元素，请先点一下目标窗口后再点此按钮。',
            empty: '当前没有选中文字，请先选中一段文字再点此按钮。',
            'too-long': '选中的内容超过 2000 字，请缩短后再试。',
            timeout: '取词服务无响应，已自动重启，请再试一次。',
            busy: '上一次取词还没结束，请稍候重试。'
          };
          setStatus('statusAbout', `未取到文字：${reasons[result.reason] || result.reason || '未知原因'}`, 'err');
        }
      } finally {
        button.disabled = false;
      }
    });
  }

  /* ---------------- 启动 ---------------- */

  async function init() {
    bind();

    config = await bridge.config.get();
    info = await bridge.app.info();

    applyConfig(config);
    renderServer(info.server);
    renderAbout();

    const status = await bridge.server.status();
    renderServer(status);

    const params = new URLSearchParams(location.search);
    switchTab(params.get('tab') || 'api');
  }

  init().catch(err => {
    setStatus('statusApi', `初始化失败：${err.message}`, 'err');
    console.error(err);
  });
})();
