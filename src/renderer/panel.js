'use strict';

(() => {
  const bridge = window.bridge;
  const titleEl = document.getElementById('title');
  const stateEl = document.getElementById('state');
  const resultEl = document.getElementById('result');
  const btnCopy = document.getElementById('btnCopy');

  let currentText = '';

  function render(data) {
    const payload = data || {};
    if (payload.title) titleEl.textContent = payload.title;

    currentText = payload.text || '';
    resultEl.textContent = currentText;

    const streaming = Boolean(payload.streaming);
    const error = Boolean(payload.error);

    resultEl.classList.toggle('error', error);
    resultEl.classList.toggle('placeholder', !currentText && streaming);
    if (!currentText && streaming) resultEl.textContent = '正在识别图片中的文字…';

    if (streaming && currentText) {
      const caret = document.createElement('span');
      caret.className = 'caret';
      resultEl.appendChild(caret);
    }

    if (error) {
      stateEl.textContent = '失败';
      stateEl.className = 'state error';
    } else if (streaming) {
      stateEl.textContent = '处理中';
      stateEl.className = 'state';
    } else {
      stateEl.textContent = '已完成';
      stateEl.className = 'state';
    }
  }

  btnCopy.addEventListener('click', async () => {
    if (!currentText) return;
    await bridge.panel.copy(currentText);
    btnCopy.textContent = '已复制';
    setTimeout(() => {
      btnCopy.textContent = '复制译文';
    }, 1200);
  });

  document.getElementById('btnRetry').addEventListener('click', () => bridge.panel.retranslate());
  document.getElementById('btnClose').addEventListener('click', () => bridge.panel.close());
  document.getElementById('btnSettings').addEventListener('click', () => bridge.app.openSettings('translate'));

  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') bridge.panel.close();
  });

  bridge.panel.onData(render);
})();
