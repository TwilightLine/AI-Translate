'use strict';

/**
 * OpenAI 兼容接口客户端。
 *
 * 只做一件事：把 messages 发出去，把文本增量吐回来。
 * 缓存、去重、提示词、业务编排都不在这里（见 translator.js），避免职责叠加。
 */

class AiError extends Error {
  constructor(message, { code = 'AI_ERROR', status = 0, hint = '', detail = '' } = {}) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.status = status;
    this.hint = hint;
    this.detail = detail;
  }

  /** 给用户看的完整文本：主体 + 可操作建议 */
  get userMessage() {
    return this.hint ? `${this.message}（${this.hint}）` : this.message;
  }
}

function normalizeBaseUrl(baseUrl) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new AiError('尚未配置 API 地址', { code: 'NO_BASE_URL', hint: '请在设置中填写接口地址' });
  return trimmed.replace(/\/chat\/completions$/, '');
}

/** 增量 SSE 解析：容忍跨 chunk 的行、CRLF、注释行、非法 JSON */
function createSseParser(onData) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        let line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') {
          onData({ done: true });
          continue;
        }
        try {
          onData({ json: JSON.parse(payload) });
        } catch (_) {
          /* 忽略无法解析的心跳/异常行 */
        }
      }
    }
  };
}

function extractDelta(json) {
  const choice = json && json.choices && json.choices[0];
  if (!choice) return '';
  const delta = choice.delta || choice.message || {};
  if (typeof delta.content === 'string') return delta.content;
  // 部分兼容服务返回 content 数组
  if (Array.isArray(delta.content)) {
    return delta.content.map(part => (typeof part === 'string' ? part : part && part.text) || '').join('');
  }
  return '';
}

async function toAiError(response) {
  let raw = '';
  try {
    raw = await response.text();
  } catch (_) {
    /* 忽略 */
  }
  let detail = raw;
  try {
    const parsed = JSON.parse(raw);
    detail = (parsed.error && parsed.error.message) || parsed.message || raw;
  } catch (_) {
    /* 保留原始文本 */
  }

  const status = response.status;
  const hints = {
    400: '请求参数被服务商拒绝，请检查模型名是否可用',
    401: 'API Key 无效或已过期',
    403: 'API Key 没有该模型的访问权限',
    404: '接口地址或模型名不存在',
    413: '请求内容过大',
    429: '触发限流或余额不足，请稍后再试',
    500: '服务商内部错误，请稍后重试',
    502: '服务商网关异常，请稍后重试',
    503: '服务商暂时不可用，请稍后重试',
    504: '服务商响应超时，请稍后重试'
  };

  return new AiError(`接口返回 ${status}`, {
    code: `HTTP_${status}`,
    status,
    hint: hints[status] || '',
    detail: String(detail || '').slice(0, 300)
  });
}

/** 是否有内容增量（有些兼容实现只在最后一帧给 content） */
function hasDelta(json) {
  return extractDelta(json).length > 0;
}

/**
 * 流式对话。yield 文本增量。
 *
 * 所有可选项（含 signal 与测试用的 fetchImpl）都收在同一个对象里。
 * 之前把 fetchImpl 放在第二个位置参数，调用方一旦多传一个 signal 就会把它覆盖掉，
 * 表现为 "fetchImpl is not a function"——这类错误只能靠日志里的 detail 才看得见。
 */
async function* streamChat({ baseUrl, apiKey, model, messages, temperature, maxTokens, signal, fetchImpl = fetch }) {
  if (!apiKey) throw new AiError('尚未配置 API Key', { code: 'NO_KEY', hint: '请在设置中填写 API Key' });
  if (!model) throw new AiError('尚未配置模型名', { code: 'NO_MODEL', hint: '请在设置中填写模型' });

  const url = `${normalizeBaseUrl(baseUrl)}/chat/completions`;
  const body = {
    model,
    messages,
    stream: true,
    temperature: typeof temperature === 'number' ? temperature : 0.3
  };
  if (maxTokens) body.max_tokens = maxTokens;

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        Accept: 'text/event-stream'
      },
      body: JSON.stringify(body),
      signal
    });
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) throw err;
    throw new AiError('无法连接 AI 接口', { code: 'NETWORK', hint: '请检查网络、代理或接口地址', detail: String(err && err.message || err) });
  }

  if (!response.ok) throw await toAiError(response);

  const contentType = String(response.headers.get('content-type') || '');

  // 兼容：部分服务忽略 stream:true，直接返回完整 JSON
  if (!contentType.includes('text/event-stream') || !response.body) {
    const data = await response.json();
    const content = extractDelta(data) || (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    if (typeof content !== 'string') throw new AiError('模型返回格式异常', { code: 'BAD_FORMAT' });
    yield content;
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let finished = false;

  const parser = createSseParser(event => {
    if (event.done) {
      finished = true;
      return;
    }
    if (event.json) {
      if (event.json.error) {
        queue.push({ error: new AiError('模型返回错误', { code: 'STREAM_ERROR', detail: String(event.json.error.message || '') }) });
        finished = true;
        return;
      }
      const delta = extractDelta(event.json);
      if (delta) queue.push({ delta });
    }
  });

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
      while (queue.length) {
        const item = queue.shift();
        if (item.error) throw item.error;
        yield item.delta;
      }
      if (finished) break;
    }
    parser.push(decoder.decode());
    while (queue.length) {
      const item = queue.shift();
      if (item.error) throw item.error;
      yield item.delta;
    }
  } finally {
    try {
      await reader.cancel();
    } catch (_) {
      /* 已经结束时忽略 */
    }
  }
}

module.exports = { AiError, streamChat, normalizeBaseUrl, createSseParser, extractDelta, hasDelta };
