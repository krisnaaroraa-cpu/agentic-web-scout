// OpenAI-compatible chat client used by the browser runtime.
//
// Two rules from the profile live here:
//  - the credential goes only into the Authorization header of the request to
//    the router the visitor selected, never into a URL, a prompt, a trace, an
//    action argument or a request to another site;
//  - a missing key stops the call with a clear setup error instead of failing
//    silently.

export const DEFAULT_ROUTER = Object.freeze({
  id: 'default-free',
  label: 'Free public router (no key)',
  baseUrl: 'https://text.pollinations.ai/openai',
  model: 'openai-fast',
  apiKey: '',
  requiresKey: false,
});

export class RouterError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'RouterError';
    this.detail = detail;
  }
}

function joinUrl(baseUrl, path) {
  const trimmed = String(baseUrl || '').replace(/\/+$/, '');
  if (!trimmed) throw new RouterError('No router is set. Open AI settings and choose a router.');
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  return trimmed + path;
}

const RETRY_CEILING_MS = 30000;

/** The wait a rate-limited router asked for: header first, then its message. */
function retryDelayMs(res, text) {
  const header = res.headers.get('retry-after');
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const when = Date.parse(header);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  }
  const match = /retry(?:Delay)?\D{0,24}?(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(text || '');
  if (match) return Math.round(Number(match[1]) * (match[2].toLowerCase() === 'ms' ? 1 : 1000));
  return null;
}

/** Send one chat completion. Streams when the router supports it. */
export async function chatCompletion({ router, messages, tools, signal, onToken, timeoutMs = 90000 }) {
  const url = joinUrl(router.baseUrl, '/chat/completions');
  if (router.requiresKey && !router.apiKey) {
    throw new RouterError('This router needs an API key. Open AI settings and add one, or switch back to the free router.');
  }
  const headers = { 'Content-Type': 'application/json' };
  // The published free router is keyless: it rejects a key it never asked for, so
  // a key is sent only to a router that needs one. A visitor's key never leaves
  // for an endpoint they did not choose.
  const keylessFreeRouter = router.baseUrl === DEFAULT_ROUTER.baseUrl && !router.requiresKey;
  if (router.apiKey && !keylessFreeRouter) headers.Authorization = `Bearer ${router.apiKey}`;

  const body = {
    model: router.model || 'openai',
    messages,
    temperature: 0.2,
    stream: Boolean(onToken),
  };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => controller.abort(new Error('cancelled'));
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    let res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
    if (!res.ok) {
      let text = await res.text().catch(() => '');
      if (res.status === 402 || res.status === 429 || res.status === 503) {
        // The router tells us how long to wait. Wait exactly that long, once,
        // and if the retry is refused too, fail visibly. A rate-limited call
        // must never turn into an answer, because a made-up number looks
        // exactly like a real one on screen.
        const waitMs = retryDelayMs(res, text);
        if (waitMs != null && waitMs <= RETRY_CEILING_MS) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal });
          if (res.ok) {
            if (body.stream && res.headers.get('content-type')?.includes('text/event-stream')) {
              return await readStream(res, onToken);
            }
            const retried = await res.json();
            return normalizeMessage(retried.choices?.[0]?.message || {});
          }
          text = await res.text().catch(() => '');
        }
        const seconds = waitMs != null ? Math.ceil(waitMs / 1000) : null;
        throw new RouterError(
          router.apiKey
            ? `This router is rate limiting requests${seconds ? ` and asked for ${seconds} seconds` : ''}. Nothing was answered, so nothing on the page changed. Wait and ask again, or switch router in AI settings.`
            : 'This router is rate limiting requests. The free hosted model allows about one reply every 45 seconds and a run needs a few. Wait a moment, use the demo planner, or add your own key in AI settings.',
          text.slice(0, 300),
        );
      }
      throw new RouterError(`Router returned ${res.status}.`, text.slice(0, 400));
    }
    if (body.stream && res.headers.get('content-type')?.includes('text/event-stream')) {
      return await readStream(res, onToken);
    }
    const json = await res.json();
    return normalizeMessage(json.choices?.[0]?.message || {});
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function readStream(res, onToken) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const calls = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let chunk;
      try { chunk = JSON.parse(payload); } catch { continue; }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) { content += delta.content; onToken(delta.content); }
      for (const tc of delta.tool_calls || []) {
        const i = tc.index ?? calls.length;
        calls[i] = calls[i] || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) calls[i].id = tc.id;
        // Some providers attach round-trip data to a tool call and reject the
        // follow-up request without it (Gemini needs its thought_signature
        // back). Keep whatever the provider sent, verbatim.
        if (tc.extra_content) calls[i].extra_content = tc.extra_content;
        if (tc.function?.name) calls[i].function.name += tc.function.name;
        if (tc.function?.arguments) calls[i].function.arguments += tc.function.arguments;
      }
    }
  }
  return normalizeMessage({ content, tool_calls: calls.filter(Boolean) });
}

function normalizeMessage(message) {
  const toolCalls = (message.tool_calls || []).map((call, i) => {
    const normalized = {
      id: call.id || `call_${i}_${Math.random().toString(36).slice(2, 8)}`,
      type: 'function',
      function: {
        name: call.function?.name || '',
        arguments: call.function?.arguments || '{}',
      },
    };
    if (call.extra_content) normalized.extra_content = call.extra_content;
    return normalized;
  });
  return { role: 'assistant', content: message.content || '', tool_calls: toolCalls };
}

/** Parse tool arguments without ever throwing into the agent loop. */
export function parseArguments(raw) {
  if (!raw || typeof raw !== 'string') return { ok: true, value: raw && typeof raw === 'object' ? raw : {} };
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return { ok: true, value };
    return { ok: false, error: 'arguments must be a JSON object' };
  } catch (error) {
    return { ok: false, error: `arguments are not valid JSON: ${error.message}` };
  }
}
