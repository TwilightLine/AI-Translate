'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { computeBubbleBounds, BubbleFlow } = require('../../src/main/ui/bubble-flow');

const AREA = { x: 0, y: 0, width: 1707, height: 1019 };
const WIDTH = 420;
const HEIGHT = 200;

function makeFlow() {
  return new BubbleFlow({
    windows: {
      setPosition() {},
      setSize() {},
      send() {},
      hide() {},
      get: () => null
    },
    translator: { translate: async () => ({ text: '' }) },
    config: { get: () => true },
    coord: { toDipPoint: p => p, toDipRect: r => r },
    logger: { log() {}, warn() {}, error() {} }
  });
}

function place(anchor) {
  return computeBubbleBounds({ anchor, width: WIDTH, height: HEIGHT, area: AREA });
}

test('普通选区：气泡出现在选区右下角', () => {
  const bounds = place({ x: 400, y: 300, width: 200, height: 20 });
  assert.equal(bounds.x, 400 + 200 - 40, '左边缘应从选区右端回压 40px');
  assert.equal(bounds.y, 300 + 20 + 8, '顶边应在选区下方 8px');
  assert.equal(bounds.width, WIDTH);
  assert.equal(bounds.height, HEIGHT);
});

test('选区贴近右边界时改为左下角', () => {
  const bounds = place({ x: 1400, y: 300, width: 200, height: 20 });
  assert.equal(bounds.x, 1400 - WIDTH + 40, '右边缘应贴住选区左端');
  assert.ok(bounds.x + WIDTH <= AREA.width - 8 + 1);
});

test('选区贴近底部时翻到上方', () => {
  const bounds = place({ x: 400, y: 950, width: 200, height: 20 });
  assert.equal(bounds.y, 950 - HEIGHT - 8);
  assert.ok(bounds.y + HEIGHT <= AREA.height - 8 + 1);
});

test('超宽选区：仍然被夹在工作区内，不越界', () => {
  const bounds = place({ x: 100, y: 500, width: 1600, height: 20 });
  assert.ok(bounds.x >= 8, '左边界不小于 8');
  assert.ok(bounds.x + WIDTH <= AREA.width - 8 + 1, '右边界不超出工作区');
  assert.ok(bounds.y >= 8);
  assert.ok(bounds.y + HEIGHT <= AREA.height - 8 + 1);
});

test('只有鼠标点（无选区矩形）时出现在点的右下方', () => {
  const bounds = place({ x: 500, y: 400, width: 0, height: 0 });
  assert.equal(bounds.x, 500 + 16);
  assert.equal(bounds.y, 400 + 8);
});

test('左上角选区不会被推出屏幕', () => {
  const bounds = place({ x: 0, y: 0, width: 120, height: 18 });
  assert.ok(bounds.x >= 8);
  assert.ok(bounds.y >= 8);
});

test('多显示器工作区有偏移时按工作区原点计算', () => {
  const area = { x: 1920, y: 0, width: 1280, height: 1024 };
  const bounds = computeBubbleBounds({
    anchor: { x: 2000, y: 300, width: 200, height: 20 },
    width: WIDTH,
    height: HEIGHT,
    area
  });
  assert.equal(bounds.x, 2000 + 200 - 40);
  assert.ok(bounds.x + WIDTH <= area.x + area.width - 8 + 1);
});

test('computeMarkerPosition 不依赖缺失的 import（回归：clampToWorkArea is not defined）', () => {
  const flow = makeFlow();
  const position = flow.computeMarkerPosition({ x: 100, y: 100, width: 60, height: 20 });
  assert.ok(Number.isFinite(position.x), 'x 应为有限数');
  assert.ok(Number.isFinite(position.y), 'y 应为有限数');
});

test('positionBubble 不抛错', () => {
  const flow = makeFlow();
  flow.anchor = { x: 200, y: 200, width: 100, height: 20 };
  flow.bubbleHeight = 200;
  assert.doesNotThrow(() => flow.positionBubble());
});

test('handleSelection 能走完"显示圆点"的完整流程', async () => {
  const calls = [];
  const flow = new BubbleFlow({
    windows: {
      setPosition: (...args) => calls.push(['setPosition', ...args]),
      setSize() {},
      send() {},
      hide() {},
      get: () => null,
      showInactive: async name => {
        calls.push(['showInactive', name]);
      }
    },
    translator: { translate: async () => ({ text: '译文' }) },
    config: { get: () => true },
    coord: { toDipPoint: point => point, toDipRect: rect => rect },
    logger: { log() {}, warn() {}, error() {} }
  });

  await flow.handleSelection({
    text: 'hello world',
    rect: { x: 300, y: 200, width: 90, height: 18 },
    point: null
  });

  assert.equal(flow.phase, 'selecting', '应进入"已选中"状态');
  assert.ok(
    calls.some(call => call[0] === 'setPosition'),
    '应计算并设置圆点位置'
  );
  assert.ok(
    calls.some(call => call[0] === 'showInactive' && call[1] === 'marker'),
    '应显示圆点窗口'
  );
});

test('固定态收到新选区时锚点不变、尺寸变化不重定位（回归：气泡跳到鼠标旁）', async () => {
  const calls = [];
  const flow = new BubbleFlow({
    windows: {
      setPosition: (...args) => calls.push(['setPosition', ...args]),
      setSize: (...args) => calls.push(['setSize', ...args]),
      send() {},
      hide() {},
      get: () => ({ isVisible: () => true, getPosition: () => [0, 0] }),
      showInactive: async () => {}
    },
    translator: { translate: async () => ({ text: '译文' }) },
    config: { get: () => true },
    coord: { toDipPoint: point => point, toDipRect: rect => rect },
    logger: { log() {}, warn() {}, error() {} }
  });

  await flow.handleSelection({
    text: 'first selection',
    rect: { x: 100, y: 100, width: 60, height: 20 },
    point: null
  });
  const anchorAfterFirst = { ...flow.anchor };

  flow.togglePin();
  assert.equal(flow.phase, 'pinned', '应进入固定态');

  // 用户去别处点击/划词：新锚点在鼠标附近
  await flow.handleSelection({ text: 'second', rect: null, point: { x: 800, y: 640 } });

  assert.deepEqual(flow.anchor, anchorAfterFirst, '固定态锚点必须保持不变');

  calls.length = 0;
  flow.resizeBubble(320);
  assert.equal(
    calls.filter(call => call[0] === 'setPosition').length,
    0,
    '固定态下高度变化不应重新定位'
  );
});
