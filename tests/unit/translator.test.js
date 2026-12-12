'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Translator } = require('../../src/main/core/translator');
const { TranslationCache } = require('../../src/main/core/cache');

const SHARED_DIR = path.join(__dirname, '..', '..', 'extension', 'shared');

function makeConfig(overrides = {}) {
  const settings = {
    apiBaseUrl: 'https://mock.local/v1',
    apiKey: 'test-key',
    hasApiKey: true,
    textModel: 'mock-text',
    visionModel: 'mock-vision',
    sourceLanguage: 'auto',
    targetLanguage: 'zh-CN',
    temperature: 0.3,
    cacheEnabled: true,
    ...overrides
  };
  return { getAll: () => ({ ...settings }), get: key => settings[key] };
}

function makeTranslator(overrides) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-translator-'));
  const cache = new TranslationCache({ filePath: path.join(dir, 'cache.json'), debounceMs: 5 });
  return new Translator({ config: makeConfig(overrides), cache, sharedDir: SHARED_DIR });
}

function sseBody(text) {
  const encoder = new TextEncoder();
  const chunks = [...text].map(char => encoder.encode(`data: {"choices":[{"delta":{"content":"${char}"}}]}\n\n`));
  chunks.push(encoder.encode('data: [DONE]\n\n'));
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonBody(payload) {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function withFetch(handler, fn) {
  const original = global.fetch;
  global.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      global.fetch = original;
    });
}

test('单条翻译：流式增量回调拿到的是累积全文', async () => {
  const translator = makeTranslator();
  const snapshots = [];

  await withFetch(
    async () => sseBody('你好世界'),
    async () => {
      const result = await translator.translate({
        text: 'Hello world',
        onDelta: text => snapshots.push(text)
      });
      assert.equal(result.text, '你好世界');
      assert.equal(result.cached, false);
      assert.ok(snapshots.length >= 1);
      assert.equal(snapshots[snapshots.length - 1], '你好世界');
      assert.equal(snapshots[0], '你', '第一次回调应是第一个增量累积后的值');
    }
  );
});

test('相同文本第二次命中缓存，不再请求接口', async () => {
  const translator = makeTranslator();
  let calls = 0;

  await withFetch(
    async () => {
      calls += 1;
      return sseBody('缓存值');
    },
    async () => {
      await translator.translate({ text: 'repeat me' });
      const second = await translator.translate({ text: 'repeat me' });
      assert.equal(second.text, '缓存值');
      assert.equal(second.cached, true);
      assert.equal(calls, 1);
    }
  );
});

test('并发翻译同一段文本只发一次请求', async () => {
  const translator = makeTranslator();
  let calls = 0;

  await withFetch(
    async () => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 40));
      return sseBody('去重结果');
    },
    async () => {
      const [a, b] = await Promise.all([
        translator.translate({ text: 'same text' }),
        translator.translate({ text: 'same text' })
      ]);
      assert.equal(a.text, '去重结果');
      assert.equal(b.text, '去重结果');
      assert.equal(calls, 1);
    }
  );
});

test('未配置 Key 直接抛错，不发请求', async () => {
  const translator = makeTranslator({ hasApiKey: false, apiKey: '' });
  let called = false;

  await withFetch(
    async () => {
      called = true;
      return sseBody('x');
    },
    async () => {
      await assert.rejects(() => translator.translate({ text: 'hi' }), /API Key/);
      assert.equal(called, false);
    }
  );
});

test('空文本返回空结果且不发请求', async () => {
  const translator = makeTranslator();
  let called = false;

  await withFetch(
    async () => {
      called = true;
      return sseBody('x');
    },
    async () => {
      const result = await translator.translate({ text: '   ' });
      assert.equal(result.text, '');
      assert.equal(called, false);
    }
  );
});

test('批量翻译返回与输入等长的数组', async () => {
  const translator = makeTranslator();

  await withFetch(
    async (url, options) => {
      const payload = JSON.parse(options.body);
      const prompt = payload.messages[1].content;
      const matched = prompt.match(/<input_json>\n([\s\S]*?)\n<\/input_json>/);
      const items = matched ? JSON.parse(matched[1]) : [];
      return jsonBody({
        choices: [
          {
            message: {
              content: JSON.stringify(items.map(item => ({ id: item.id, text: `译:${item.text}` })))
            }
          }
        ]
      });
    },
    async () => {
      const results = await translator.translateBatch({ texts: ['a', 'b', '  ', 'c'] });
      assert.deepEqual(results, ['译:a', '译:b', '', '译:c']);
    }
  );
});

test('批量失败时回退原文而不是抛错', async () => {
  const translator = makeTranslator();

  await withFetch(
    async () => {
      throw new Error('network down');
    },
    async () => {
      const results = await translator.translateBatch({ texts: ['alpha', 'beta'] });
      assert.deepEqual(results, ['alpha', 'beta'], '失败项必须回退成原文，让页面至少不丢内容');
    }
  );
});

test('批量里命中缓存的条目不再请求', async () => {
  const translator = makeTranslator();
  const requested = [];

  await withFetch(
    async (url, options) => {
      const payload = JSON.parse(options.body);
      const prompt = payload.messages[1].content;
      const matched = prompt.match(/<input_json>\n([\s\S]*?)\n<\/input_json>/);
      const items = matched ? JSON.parse(matched[1]) : [];
      requested.push(...items.map(item => item.text));
      return jsonBody({
        choices: [
          { message: { content: JSON.stringify(items.map(item => ({ id: item.id, text: `译:${item.text}` }))) } }
        ]
      });
    },
    async () => {
      await translator.translateBatch({ texts: ['one', 'two'] });
      requested.length = 0;
      const second = await translator.translateBatch({ texts: ['one', 'two'] });
      assert.deepEqual(second, ['译:one', '译:two']);
      assert.deepEqual(requested, [], '全部命中缓存时不应再发请求');
    }
  );
});

test('图片翻译用整图哈希做缓存键，不同图片不会互相命中', async () => {
  const translator = makeTranslator();
  let calls = 0;

  await withFetch(
    async () => {
      calls += 1;
      return sseBody(`图片${calls}的译文`);
    },
    async () => {
      const a = 'data:image/png;base64,AAAA';
      const b = 'data:image/png;base64,BBBB';

      const first = await translator.translateImage({ dataUrl: a });
      const second = await translator.translateImage({ dataUrl: b });
      const again = await translator.translateImage({ dataUrl: a });

      assert.equal(first.text, '图片1的译文');
      assert.equal(second.text, '图片2的译文');
      assert.equal(again.text, '图片1的译文');
      assert.equal(again.cached, true);
      assert.equal(calls, 2, '两张图必须各请求一次，第三张命中缓存');
    }
  );
});

test('非法图片格式被拒绝', async () => {
  const translator = makeTranslator();
  await assert.rejects(() => translator.translateImage({ dataUrl: 'not-an-image' }), /图片格式/);
});

test('批量翻译带 signal 时不会把 signal 当成 fetch 实现', async () => {
  const translator = makeTranslator();
  const controller = new AbortController();

  await withFetch(
    async (url, options) => {
      const payload = JSON.parse(options.body);
      const prompt = payload.messages[1].content;
      const matched = prompt.match(/<input_json>\n([\s\S]*?)\n<\/input_json>/);
      const items = matched ? JSON.parse(matched[1]) : [];
      return jsonBody({
        choices: [
          { message: { content: JSON.stringify(items.map(item => ({ id: item.id, text: `译:${item.text}` }))) } }
        ]
      });
    },
    async () => {
      const results = await translator.translateBatch({
        texts: ['alpha', 'beta'],
        signal: controller.signal
      });
      assert.deepEqual(results, ['译:alpha', '译:beta']);
    }
  );
});

test('图片翻译带 signal 时同样正常', async () => {
  const translator = makeTranslator();
  const controller = new AbortController();

  await withFetch(
    async () => sseBody('图片译文'),
    async () => {
      const result = await translator.translateImage({
        dataUrl: 'data:image/png;base64,AAAA',
        signal: controller.signal
      });
      assert.equal(result.text, '图片译文');
    }
  );
});

test('限流和鉴权错误不放大为逐条请求', async () => {
  for (const status of [401, 429]) {
    let count = 0;
    await withFetch(async () => {
      count++;
      return new Response('{}', { status });
    }, async () => {
      await assert.rejects(makeTranslator().translateBatch({ texts: ['one','two','three'] }), { status });
      assert.equal(count, 1);
    });
  }
});

test('同名模型切换服务地址时隔离缓存', async () => {
  const translator = makeTranslator();
  let count = 0;
  await withFetch(async () => jsonBody({choices:[{message:{content:'reply' + ++count}}]}), async () => {
    await translator.translate({text:'same'});
    translator.config = makeConfig({ apiBaseUrl:'https://other.local/v1' });
    await translator.translate({text:'same'});
    assert.equal(count, 2);
  });
});
