'use strict';

(() => {
  const bridge = window.bridge;
  const bubble = document.getElementById('bubble');
  const head = document.getElementById('head');
  const originalEl = document.getElementById('original');
  const resultEl = document.getElementById('result');
  const statusEl = document.getElementById('status');
  const btnPin = document.getElementById('btnPin');
  const btnRetry = document.getElementById('btnRetry');
  const btnCopy = document.getElementById('btnCopy');
  const btnClose = document.getElementById('btnClose');

  let currentText = '';
  let currentOriginal = '';
  let pinned = false;
  let dragging = false;

  /* ---------- 高度上报 ---------- */

  // 三重触发（ResizeObserver / MutationObserver / 每次 render）会在流式输出时
  // 产生密集的 resize 请求，配合窗口 1px 取整误差就会形成"越拖越长"。
  // 现在只保留 ResizeObserver，加防抖 + 滞回：小于 6px 的变化不上报。
  let reportedHeight = 0;
  let resizeTimer = null;

  function scheduleReport() {
    if (resizeTimer) return;
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      const height = Math.ceil(bubble.getBoundingClientRect().height) + 16;
      if (Math.abs(height - reportedHeight) < 6) return;
      reportedHeight = height;
      bridge.bubble.resize(height);
    }, 80);
  }

  const observer = new ResizeObserver(() => scheduleReport());
  observer.observe(bubble);

  /* ---------- 渲染 ---------- */

  function render(data) {
    currentOriginal = data.original || '';
    currentText = data.text || '';
    pinned = Boolean(data.pinned);

    originalEl.textContent = currentOriginal;
    resultEl.textContent = currentText || (data.streaming ? '' : '—');
    resultEl.classList.toggle('error', Boolean(data.error));
    resultEl.classList.toggle('placeholder', !currentText && Boolean(data.streaming));

    if (data.streaming && currentText) {
      const caret = document.createElement('span');
      caret.className = 'caret';
      resultEl.appendChild(caret);
    }

    btnPin.classList.toggle('on', pinned);
    btnPin.textContent = pinned ? '已固定' : '固定';

    if (data.error) {
      statusEl.textContent = '翻译失败';
    } else if (data.streaming) {
      statusEl.textContent = currentText ? '流式输出中' : '正在请求模型';
    } else {
      statusEl.textContent = currentText ? `已完成 · ${currentText.length} 字` : '无内容';
    }
  }

  /* ---------- 交互 ---------- */

  btnClose.addEventListener('click', () => bridge.bubble.dismiss());

  btnCopy.addEventListener('click', async () => {
    if (!currentText) return;
    await bridge.bubble.copy(currentText);
    const previous = btnCopy.textContent;
    btnCopy.textContent = '已复制';
    setTimeout(() => {
      btnCopy.textContent = previous;
    }, 1200);
  });

  btnRetry.addEventListener('click', () => bridge.bubble.retranslate());

  btnPin.addEventListener('click', async () => {
    pinned = await bridge.bubble.togglePin();
    btnPin.classList.toggle('on', Boolean(pinned));
    btnPin.textContent = pinned ? '已固定' : '固定';
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') bridge.bubble.dismiss();
  });

  /* ---------- 拖动（pointer capture，不依赖系统窗口拖动） ---------- */

  head.addEventListener('pointerdown', async event => {
    if (event.button !== 0) return;
    if (event.target.closest('button')) return;
    const ok = await bridge.bubble.beginDrag({ screenX: event.screenX, screenY: event.screenY });
    if (!ok) return;
    dragging = true;
    try {
      head.setPointerCapture(event.pointerId);
    } catch (_) {
      /* 捕获失败时退化为窗口内拖动 */
    }
  });

  head.addEventListener('pointermove', event => {
    if (!dragging) return;
    bridge.bubble.dragTo({ screenX: event.screenX, screenY: event.screenY });
  });

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    bridge.bubble.endDrag();
  }

  head.addEventListener('pointerup', endDrag);
  head.addEventListener('pointercancel', endDrag);

  /* ---------- 数据 ---------- */

  bridge.bubble.onData(render);
  render({ original: '', text: '', streaming: true, pinned: false });
})();
