'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  createSseParser,
  extractDelta,
  normalizeBaseUrl,
  streamChat,
  AiError
} = require('../../src/main/core/provider');

const BASE = {
  baseUrl: 'https://x/v1',
  apiKey: 'k',
  model: 'm',
  messages: [{ role: 'user', content: 'hi' }]
};

function streamResponse(chunks, contentType = 'text/event-stream') {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': contentType }
  });
}

async function collect(generator) {
  const parts = [];
  for await (const delta of generator) parts.push(delta);
  return parts.join('');
}

test('normalizeBaseUrl 去掉尾部斜杠与重复路径', () => {
  assert.equal(normalizeBaseUrl('https://api.x.com/v1/'), 'https://api.x.com/v1');
  assert.equal(normalizeBaseUrl('https://api.x.com/v1/chat/completions'), 'https://api.x.com/v1');
  assert.throws(() => normalizeBaseUrl(''), AiError);
});

test('SSE 解析能处理跨 chunk 的半行', () => {
  const events = [];
  const parser = createSseParser(event => events.push(event));

  parser.push('data: {"choices":[{"delta":{"content":"你');
  parser.push('好"}}]}\n\n');
  parser.push('data: [DONE]\n');

  const payloads = events.filter(event => event.json);
  assert.equal(payloads.length, 1);
  assert.equal(extractDelta(payloads[0].json), '你好');
  assert.ok(events.some(event => event.done));
});

test('SSE 解析忽略注释行与损坏的 JSON', () => {
  const events = [];
  const parser = createSseParser(event => events.push(event));
  parser.push(': keep-alive\n');
  parser.push('data: {not json}\n');
  parser.push('data: {"choices":[{"delta":{"content":"ok"}}]}\n');
  assert.equal(events.filter(event => event.json).length, 1);
});

test('extractDelta 兼容 content 数组与 message 字段', () => {
  assert.equal(extractDelta({ choices: [{ delta: { content: 'a' } }] }), 'a');
  assert.equal(extractDelta({ choices: [{ delta: { content: [{ text: 'x' }, 'y'] } }] }), 'xy');
  assert.equal(extractDelta({ choices: [{ message: { content: 'm' } }] }), 'm');
  assert.equal(extractDelta({}), '');
});

test('streamChat 按增量返回文本', async () => {
  const fetchImpl = async () =>
    streamResponse([
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"好"}}]}\n\n',
      'data: [DONE]\n\n'
    ]);

  const text = await collect(streamChat({ ...BASE, fetchImpl }));
  assert.equal(text, '你好');
});

test('streamChat 兼容忽略 stream 参数、直接返回 JSON 的服务', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '一次性结果' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });

  const text = await collect(streamChat({ ...BASE, fetchImpl }));
  assert.equal(text, '一次性结果');
});

test('streamChat 把 HTTP 错误翻译成可读提示', async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' }
    });

  await assert.rejects(
    () => collect(streamChat({ ...BASE, fetchImpl })),
    err => {
      assert.ok(err instanceof AiError);
      assert.equal(err.status, 401);
      assert.match(err.userMessage, /API Key/);
      return true;
    }
  );
});

test('streamChat 未配置 Key 时立刻报错', async () => {
  await assert.rejects(
    () =>
      collect(
        streamChat({
          ...BASE,
          apiKey: '',
          fetchImpl: async () => {
            throw new Error('不应被调用');
          }
        })
      ),
    /API Key/
  );
});

test('取消请求时抛 AbortError 而不是普通网络错误', async () => {
  const controller = new AbortController();
  const fetchImpl = async () => {
    controller.abort();
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };

  await assert.rejects(
    () => collect(streamChat({ ...BASE, signal: controller.signal, fetchImpl })),
    err => err.name === 'AbortError'
  );
});

test('带 signal 的调用不会被当成 fetch 实现（回归：fetchImpl is not a function）', async () => {
  const controller = new AbortController();
  let receivedOptions = null;

  const fetchImpl = async (url, options) => {
    receivedOptions = options;
    return streamResponse(['data: [DONE]\n\n']);
  };

  await collect(streamChat({ ...BASE, signal: controller.signal, fetchImpl }));

  assert.ok(receivedOptions, '请求必须真的发出去');
  assert.equal(receivedOptions.signal, controller.signal, 'signal 应原样透传给 fetch');
});

test('不传 fetchImpl 时使用全局 fetch', async () => {
  const original = global.fetch;
  let called = 0;
  global.fetch = async () => {
    called += 1;
    return streamResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', 'data: [DONE]\n\n']);
  };

  try {
    const text = await collect(streamChat(BASE));
    assert.equal(text, 'ok');
    assert.equal(called, 1);
  } finally {
    global.fetch = original;
  }
});
