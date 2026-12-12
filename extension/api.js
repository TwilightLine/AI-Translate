'use strict';

/**
 * 翻译客户端（扩展侧）。
 *
 * 与桌面端共用同一套提示词（shared/prompts.json），避免两处硬编码需要手工同步。
 * 直连模式：fetch 目标服务商，SSE 流式返回增量。
 * 转发模式：请求桌面端本地服务，一次性返回完整结果。
 */

(() => {
  const DEFAULT_TEMPERATURE = 0.3;

  function normalizeBaseUrl(baseUrl) {
    return String(baseUrl || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  }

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
            /* 忽略无法解析的行 */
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
    if (Array.isArray(delta.content)) {
      return delta.content.map(part => (typeof part === 'string' ? part : part && part.text) || '').join('');
    }
    return '';
  }

  function toFriendlyError(status, detail) {
    const hints = {
      400: '请求参数被拒绝，请检查模型名',
      401: 'API Key 无效或已过期',
      403: 'API Key 没有该模型的权限',
      404: '接口地址或模型名不存在',
      413: '请求内容过大',
      429: '触发限流或余额不足',
      500: '服务商内部错误',
      502: '服务商网关异常',
      503: '服务商暂时不可用',
      504: '服务商响应超时'
    };
    const hint = hints[status] || '';
    const error = new Error(hint || `接口返回 ${status}`);
    error.status = status;
    error.detail = String(detail || '').slice(0, 300);
    return error;
  }

  async function* streamChat({ baseUrl, apiKey, model, messages, temperature, maxTokens, signal }) {
    if (!apiKey) throw new Error('尚未配置 API Key');
    if (!model) throw new Error('尚未配置模型名');

    const url = `${normalizeBaseUrl(baseUrl)}/chat/completions`;
    const body = {
      model,
      messages,
      stream: true,
      temperature: typeof temperature === 'number' ? temperature : DEFAULT_TEMPERATURE
    };
    if (maxTokens) body.max_tokens = maxTokens;

    let response;
    try {
      response = await fetch(url, {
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
      if (err && err.name === 'AbortError') throw err;
      throw new Error('无法连接接口，请检查网络或代理');
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      let detail = raw;
      try {
        const parsed = JSON.parse(raw);
        detail = (parsed.error && parsed.error.message) || parsed.message || raw;
      } catch (_) {
        /* 保留原文 */
      }
      const error = toFriendlyError(response.status, detail);
      const retry = response.headers.get('retry-after');
      if (retry) error.retryMs = Math.max(0, Number(retry) * 1000 || Date.parse(retry) - Date.now() || 0);
      throw error;
    }

    const contentType = String(response.headers.get('content-type') || '');
    if (!contentType.includes('text/event-stream') || !response.body) {
      const data = await response.json();
      const content = extractDelta(data);
      if (content) yield content;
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
          queue.push({ error: new Error(String((event.json.error && event.json.error.message) || '模型返回错误')) });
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
        /* 忽略 */
      }
    }
  }

  function fillTemplate(template, vars) {
    return String(template).replace(/\{\{(\w+)\}\}/g, (match, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match
    );
  }

  function stripCodeFences(text) {
    return String(text)
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
  }

  /**
   * 译文后处理：清掉模型残留的 Markdown / LaTeX 标记。
   * 与桌面端 src/main/core/normalize.js 保持同一套规则，改动时两边同步，
   * 否则同一个网页在插件里和桌面端会出现不同的显示效果。
   */
  const LATEX_SYMBOLS = [
    ['\\qquad', '  '], ['\\quad', '  '], ['\\times', '×'], ['\\div', '÷'], ['\\cdot', '·'],
    ['\\pm', '±'], ['\\mp', '∓'], ['\\leq', '≤'], ['\\le', '≤'], ['\\geq', '≥'], ['\\ge', '≥'],
    ['\\neq', '≠'], ['\\ne', '≠'], ['\\approx', '≈'], ['\\equiv', '≡'], ['\\infty', '∞'],
    ['\\propto', '∝'], ['\\sum', '∑'], ['\\prod', '∏'], ['\\int', '∫'], ['\\partial', '∂'],
    ['\\sqrt', '√'], ['\\rightarrow', '→'], ['\\to', '→'], ['\\leftarrow', '←'],
    ['\\alpha', 'α'], ['\\beta', 'β'], ['\\gamma', 'γ'], ['\\delta', 'δ'], ['\\epsilon', 'ε'],
    ['\\theta', 'θ'], ['\\lambda', 'λ'], ['\\mu', 'μ'], ['\\pi', 'π'], ['\\rho', 'ρ'],
    ['\\sigma', 'σ'], ['\\phi', 'φ'], ['\\omega', 'ω'], ['\\Delta', 'Δ'], ['\\Omega', 'Ω'],
    ['\\%', '%'], ['\\&', '&'], ['\\_', '_'], ['\\,', ' '], ['\\;', ' '], ['\\!', '']
  ];

  const LATEX_WRAPPERS = ['\\text', '\\mathrm', '\\mathbf', '\\mathit', '\\left', '\\right', '\\displaystyle'];

  function normalizeTranslation(input) {
    if (input == null) return '';
    let text = String(input);
    if (!text) return '';

    text = text.replace(/```[a-zA-Z]*\n?([\s\S]*?)```/g, '$1');
    text = text.replace(/\\\[|\\\]|\\\(|\\\)|\$\$/g, '');
    text = text.replace(/\\([{}])/g, '$1');

    for (const wrapper of LATEX_WRAPPERS) {
      const escaped = wrapper.replace(/\\/g, '\\\\');
      text = text.replace(new RegExp(`${escaped}\\s*\\{([^{}]*)\\}`, 'g'), '$1');
      text = text.split(wrapper).join('');
    }

    for (const [command, symbol] of LATEX_SYMBOLS) {
      text = text.split(command).join(symbol);
    }

    text = text.replace(/(^|[\s(\[{<，。；：、,;])\\[a-zA-Z]{2,}/g, '$1');

    text = text.replace(/\*\*([^*\n]+)\*\*/g, '$1');
    text = text.replace(/__([^_\n]+)__/g, '$1');
    text = text.replace(/`([^`\n]+)`/g, '$1');
    text = text.replace(/~~([^~\n]+)~~/g, '$1');
    text = text.replace(/^#{1,6}\s+/gm, '');
    text = text.replace(/^[■▪▫◆◇●○]\s*/gm, '• ');

    text = text
      .split('\n')
      .map(line => line.replace(/[ \t]+$/g, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{3,}/g, '  ');

    return text.trim();
  }

  function languageName(languages, code) {
    return (languages && languages[code]) || code || '目标语言';
  }

  function buildTextMessages({ prompts, languages, text, source, target }) {
    return [
      { role: 'system', content: prompts.text.system },
      {
        role: 'user',
        content: fillTemplate(prompts.text.user, {
          text,
          target: languageName(languages, target),
          source: source === 'auto' ? '自动识别' : languageName(languages, source)
        })
      }
    ];
  }

  function buildBatchMessages({ prompts, languages, items, source, target }) {
    return [
      { role: 'system', content: prompts.batch.system },
      {
        role: 'user',
        content: fillTemplate(prompts.batch.user, {
          json: JSON.stringify(items),
          target: languageName(languages, target),
          source: source === 'auto' ? '自动识别' : languageName(languages, source)
        })
      }
    ];
  }

  function buildImageMessages({ prompts, languages, dataUrl, target }) {
    return [
      { role: 'system', content: prompts.image.system },
      {
        role: 'user',
        content: [
          { type: 'text', text: fillTemplate(prompts.image.user, { target: languageName(languages, target) }) },
          { type: 'image_url', image_url: { url: dataUrl } }
        ]
      }
    ];
  }

  self.AitApi = {
    streamChat,
    buildTextMessages,
    buildBatchMessages,
    buildImageMessages,
    stripCodeFences,
    normalizeTranslation,
    fillTemplate,
    normalizeBaseUrl,
    createSseParser,
    extractDelta
  };
})();
