'use strict';

(() => {
  const bridge = window.bridge;
  const canvas = document.getElementById('canvas');
  const ctx = canvas.getContext('2d');
  const sizeEl = document.getElementById('size');

  const context = bridge.capture.context() || { displayId: '', origin: { x: 0, y: 0 } };
  const origin = context.origin || { x: 0, y: 0 };

  let start = null;
  let current = null;
  let dragging = false;

  function resize() {
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * ratio);
    canvas.height = Math.round(window.innerHeight * ratio);
    canvas.style.width = `${window.innerWidth}px`;
    canvas.style.height = `${window.innerHeight}px`;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    draw();
  }

  function selectionRect() {
    if (!start || !current) return null;
    return {
      x: Math.min(start.x, current.x),
      y: Math.min(start.y, current.y),
      width: Math.abs(current.x - start.x),
      height: Math.abs(current.y - start.y)
    };
  }

  function draw() {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    ctx.fillStyle = 'rgba(10,12,14,0.45)';
    ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);

    const rect = selectionRect();
    if (!rect) return;

    ctx.clearRect(rect.x, rect.y, rect.width, rect.height);
    ctx.strokeStyle = '#4ec9b0';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(rect.x + 0.5, rect.y + 0.5, rect.width - 1, rect.height - 1);

    // 三分线，帮助对齐
    ctx.strokeStyle = 'rgba(78,201,176,0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(rect.x + rect.width / 3, rect.y);
    ctx.lineTo(rect.x + rect.width / 3, rect.y + rect.height);
    ctx.moveTo(rect.x + (rect.width * 2) / 3, rect.y);
    ctx.lineTo(rect.x + (rect.width * 2) / 3, rect.y + rect.height);
    ctx.moveTo(rect.x, rect.y + rect.height / 3);
    ctx.lineTo(rect.x + rect.width, rect.y + rect.height / 3);
    ctx.moveTo(rect.x, rect.y + (rect.height * 2) / 3);
    ctx.lineTo(rect.x + rect.width, rect.y + (rect.height * 2) / 3);
    ctx.stroke();
  }

  function updateSizeLabel(rect) {
    if (!rect || rect.width < 6 || rect.height < 6) {
      sizeEl.hidden = true;
      return;
    }
    sizeEl.hidden = false;
    sizeEl.textContent = `${Math.round(rect.width)} × ${Math.round(rect.height)}`;
    const top = rect.y > 28 ? rect.y - 26 : rect.y + rect.height + 8;
    sizeEl.style.left = `${Math.max(4, rect.x)}px`;
    sizeEl.style.top = `${Math.max(4, top)}px`;
  }

  canvas.addEventListener('mousedown', event => {
    if (event.button !== 0) return;
    dragging = true;
    start = { x: event.clientX, y: event.clientY };
    current = { ...start };
    draw();
    updateSizeLabel(null);
  });

  canvas.addEventListener('mousemove', event => {
    if (!dragging) return;
    current = { x: event.clientX, y: event.clientY };
    draw();
    updateSizeLabel(selectionRect());
  });

  canvas.addEventListener('mouseup', event => {
    if (!dragging) return;
    dragging = false;
    current = { x: event.clientX, y: event.clientY };
    const rect = selectionRect();
    if (!rect || rect.width < 8 || rect.height < 8) {
      bridge.capture.cancel();
      return;
    }
    // clientX/Y 是相对本遮罩窗口的 DIP，加上该显示器的原点得到绝对屏幕坐标
    bridge.capture.region({
      displayId: context.displayId,
      region: {
        x: origin.x + rect.x,
        y: origin.y + rect.y,
        width: rect.width,
        height: rect.height
      }
    });
  });

  canvas.addEventListener('contextmenu', event => {
    event.preventDefault();
    bridge.capture.cancel();
  });

  window.addEventListener('keydown', event => {
    if (event.key === 'Escape') bridge.capture.cancel();
  });

  // 注意：不能监听 blur 取消。多显示器时每块屏各有一个遮罩，
  // 点击另一块屏会让本窗口失焦，从而误关整个框选。超时兜底放在主进程。

  window.addEventListener('resize', resize);
  resize();
})();
