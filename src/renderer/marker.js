'use strict';

(() => {
  const bridge = window.bridge;
  const dot = document.getElementById('dot');

  let armed = false;
  let armTimer = null;

  function arm(delayMs) {
    armed = false;
    if (armTimer) clearTimeout(armTimer);
    armTimer = setTimeout(() => {
      armed = true;
    }, Math.max(120, Number(delayMs) || 400));
  }

  dot.addEventListener('mouseenter', () => {
    // 圆点刚出现时不响应悬停，避免鼠标本来就在圆点位置上导致误展开
    if (armed) bridge.marker.hover();
  });

  dot.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    bridge.marker.hover();
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') bridge.marker.dismiss();
  });

  // 主进程每次显示圆点都会发 marker:state，用来重置 armed，避免鼠标本来就在圆点上时立刻展开
  bridge.marker.onState(() => arm(400));

  arm(400);
})();
