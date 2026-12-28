// Competition Scout browser runtime.
//
// Implements the browser half of the Worldwide Agentic Web MVP Profile 0.3:
// it fetches a site manifest and a resolved, data-only network definition,
// validates both before any model call, runs the agent graph in this tab on the
// visitor's router, dispatches site actions with schema validation and consent,
// and can load a named network from another agent site after the visitor
// approves that origin.
//
// What this file deliberately does NOT do:
//  - it never sends the visitor's key anywhere except the selected router;
//  - it never executes publisher-supplied JavaScript;
//  - it never forwards private context to another site unless a field is named
//    in that network's allow rule (none is, here).

// The version on this file's URL is passed down, so the whole module graph
// stays on one version even when a browser has older copies cached.
const V = new URL(import.meta.url).search;
const { validate } = await import('./schema.js' + V);
const { chatCompletion, parseArguments } = await import('./llm.js' + V);

export const DEFAULT_LIMITS = Object.freeze({
  maxSteps: 8,          // model turns per agent
  maxAgentCalls: 24,    // internal agent invocations per run
  maxRemoteCalls: 6,    // peer sites and MCP servers per run
  maxDepth: 3,          // composition depth, which also stops cycles
  timeoutMs: 150000,    // wall clock for the whole run
  historyLimit: 10,     // visitor turns carried into the model context
});

export class NetworkError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'NetworkError';
    this.detail = detail;
  }
}

const isHttp = (value) => /^https?:\/\//i.test(value || '');

export class AgentRuntime {
  constructor({ actions = [], onEvent = () => {}, fetchImpl = null, limits = {} } = {}) {
    this.actions = new Map();
    for (const action of actions) this.registerAction(action);
    this.onEvent = onEvent;
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  registerAction(action) {
    if (!action?.name || typeof action.handler !== 'function') {
      throw new NetworkError('A site action needs a name and a handler.');
    }
    if (action.effect !== 'read' && action.effect !== 'write') {
      throw new NetworkError(`Site action ${action.name} needs effect "read" or "write".`);
    }
    this.actions.set(action.name, action);
  }

  // A tool reference may name a site action with any of the prefixes the
  // published spec accepts, or with the bare action name. Resolve all of them
  // to one action, so the network file and the conformance check agree.
  actionNameFor(ref) {
    if (typeof ref !== 'string') return null;
    for (const prefix of ['site:', 'site_action:', 'action:']) {
      if (ref.startsWith(prefix)) {
        const name = ref.slice(prefix.length);
        return this.actions.has(name) ? name : null;
      }
    }
    return this.actions.has(ref) ? ref : null;
  }

  actionCatalog() {
    return [...this.actions.values()].map(({ name, purpose, effect, input_schema }) => ({ name, purpose, effect, input_schema }));
  }

  emit(type, data = {}) {
    try { this.onEvent({ type, at: new Date().toISOString(), ...data }); } catch { /* a trace must never break a run */ }
  }

  // ---------------------------------------------------------------- loading

  /** Split a peer-network URL into the site base and the network name. */
  resolveNetworkUrl(url) {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const name = parts.pop();
    if (!name) throw new NetworkError('That URL does not name a network. It should end with the network name, for example /agents/transit.');
    parsed.pathname = '/' + parts.join('/') + (parts.length ? '/' : '');
    return { base: parsed.href.replace(/\/?$/, '/'), name };
  }

  async fetchJson(url, { purpose = 'read a published agent file' } = {}) {
    let res;
    try {
      res = await this.fetchImpl(url, { headers: { Accept: 'application/json' }, mode: 'cors', credentials: 'omit' });
    } catch (error) {
      throw new NetworkError(`Could not reach ${url}.`, error.message);
    }
    if (!res.ok) throw new NetworkError(`${url} returned HTTP ${res.status}.`);
    try {
      return await res.json();
    } catch (error) {
      throw new NetworkError(`${url} did not return JSON.`, error.message);
    }
  }

  async loadManifest(baseUrl) {
    const url = new URL('agent-manifest.json', baseUrl).href;
    const manifest = await this.fetchJson(url);
    if (!Array.isArray(manifest.networks) || !manifest.networks.length) {
      throw new NetworkError('That site manifest lists no networks.');
    }
    return { manifest, url };
  }

  /** Load the exact network named in the URL. No fuzzy matching, ever. */
  async loadNetworkFromUrl(url) {
    const { base, name } = this.resolveNetworkUrl(url);
    const { manifest, url: manifestUrl } = await this.loadManifest(base);
    const entry = manifest.networks.find((network) => network.name === name);
    if (!entry) {
      throw new NetworkError(`The site at ${base} publishes no network named "${name}".`, { published: manifest.networks.map((n) => n.name) });
    }
    const definitionUrl = new URL(entry.hocon, base).href;
    const definition = await this.fetchJson(definitionUrl);
    const { errors } = this.validateNetwork(definition);
    if (errors.length) throw new NetworkError('The network definition failed validation.', errors);
    return { manifest, manifestUrl, definition, definitionUrl, base, name, entry };
  }

  /** Load this site's own network from its published files. */
  async loadOwnNetwork(baseUrl, name) {
    const { manifest } = await this.loadManifest(baseUrl);
    const entry = manifest.networks.find((n) => n.name === name);
    if (!entry) throw new NetworkError(`This site publishes no network named "${name}".`);
    const definition = await this.fetchJson(new URL(entry.hocon, baseUrl).href);
    return { manifest, definition, entry };
  }

  // ------------------------------------------------------------- validation

  validateNetwork(definition) {
    const errors = [];
    const warnings = [];
    const push = (msg) => errors.push(msg);

    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      return { errors: ['The network definition must be a JSON object.'], warnings };
    }
    if (typeof definition.name !== 'string' || !definition.name.trim()) push('The network needs a name.');
    if (!Array.isArray(definition.tools) || !definition.tools.length) push('The network needs a non-empty tools list.');

    const agents = new Map();
    for (const agent of definition.tools || []) {
      if (!agent || typeof agent !== 'object') { push('Every tool entry must be an object.'); continue; }
      if (typeof agent.name !== 'string' || !agent.name.trim()) { push('Every agent needs a name.'); continue; }
      if (agents.has(agent.name)) push(`Duplicate agent name "${agent.name}".`);
      agents.set(agent.name, agent);
      if (!agent.function || typeof agent.function.description !== 'string' || !agent.function.description.trim()) {
        push(`Agent "${agent.name}" needs function.description so a caller can decide when to use it.`);
      }
      if (agent.function?.parameters) {
        const params = agent.function.parameters;
        if (params.type !== 'object') push(`Agent "${agent.name}" parameters must be an object schema.`);
        if (params.properties && typeof params.properties !== 'object') push(`Agent "${agent.name}" parameters.properties must be an object.`);
        for (const key of params.required || []) {
          if (params.properties && !(key in params.properties)) {
            push(`Agent "${agent.name}" requires "${key}" but does not describe it in properties.`);
          }
        }
      }
      if (typeof agent.instructions !== 'string' || !agent.instructions.trim()) {
        push(`Agent "${agent.name}" needs instructions.`);
      }
      if (agent.tools && !Array.isArray(agent.tools)) push(`Agent "${agent.name}" tools must be a list.`);
    }

    const frontMan = definition.metadata?.front_man;
    if (!frontMan) push('metadata.front_man is required: it names the public entry point.');
    else if (!agents.has(frontMan)) push(`metadata.front_man "${frontMan}" is not an agent in this network.`);

    for (const [name, agent] of agents) {
      for (const ref of agent.tools || []) {
        if (typeof ref === 'string') {
          if (agents.has(ref)) continue;
          if (isHttp(ref)) continue;
          if (this.actionNameFor(ref)) continue;
          if (/^(site:|site_action:|action:)/.test(ref)) {
            warnings.push(`Agent "${name}" references site action "${ref}", which this site does not register. It will be reported as unavailable.`);
            continue;
          }
          push(`Agent "${name}" references "${ref}", which is not an agent in this network, a peer URL, or a site action.`);
        } else if (ref && typeof ref === 'object') {
          if (!isHttp(ref.url)) push(`Agent "${name}" has an external capability without an http(s) url.`);
        } else {
          push(`Agent "${name}" has an unusable tool reference.`);
        }
      }
    }

    if (definition.metadata?.sly_data) {
      const rules = definition.metadata.sly_data;
      if (typeof rules !== 'object') push('metadata.sly_data must map field names to an allow rule.');
    }
    return { errors, warnings };
  }

  // ------------------------------------------------------------------ tools

  buildToolIndex(agent, network, ctx = {}) {
    const index = new Map();
    const agents = new Map((network.tools || []).map((a) => [a.name, a]));
    // A visitor can point the front agent at one more agent site from AI
    // settings. It is added here, not in the published file, so the published
    // network stays exactly what its publisher shipped.
    const visitorPeer = ctx.profile?.peer;
    if (visitorPeer && isHttp(visitorPeer) && agent.name === network.metadata?.front_man) {
      try {
        const { name } = this.resolveNetworkUrl(visitorPeer);
        index.set(name, {
          kind: 'peer',
          name,
          url: visitorPeer,
          schema: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
          description: `Ask the agent network at ${visitorPeer} to do this part of the work. It runs in your browser on your router.`,
        });
      } catch { /* a URL with no network name is ignored, not fatal */ }
    }
    for (const ref of agent.tools || []) {
      if (typeof ref === 'string' && agents.has(ref)) {
        const target = agents.get(ref);
        index.set(ref, {
          kind: 'agent',
          name: ref,
          schema: target.function?.parameters || { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
          description: target.function?.description || `Delegate to ${ref}.`,
        });
      } else if (typeof ref === 'string' && isHttp(ref)) {
        const { name } = this.resolveNetworkUrl(ref);
        index.set(name, {
          kind: 'peer',
          name,
          url: ref,
          schema: { type: 'object', properties: { request: { type: 'string', description: 'What to ask that site\'s agent network.' } }, required: ['request'] },
          description: `Ask the agent network published at ${ref} to do this part of the work. It runs in your browser on your router.`,
        });
      } else if (typeof ref === 'string' && this.actionNameFor(ref)) {
        const action = this.actions.get(this.actionNameFor(ref));
        if (!action) continue; // validated as a warning; fail closed at call time
        index.set(action.name, {
          kind: 'site',
          name: action.name,
          effect: action.effect,
          purpose: action.purpose,
          schema: action.input_schema || { type: 'object', properties: {} },
          description: action.purpose,
        });
      } else if (ref && typeof ref === 'object' && isHttp(ref.url)) {
        for (const toolName of ref.tools || []) {
          index.set(toolName, {
            kind: 'mcp',
            name: toolName,
            url: ref.url,
            schema: { type: 'object', properties: {}, additionalProperties: true },
            description: `MCP tool ${toolName} on ${ref.url}.`,
            discovered: false,
          });
        }
      }
    }
    return index;
  }

  functionSchemas(index) {
    return [...index.values()].map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.schema },
    }));
  }

  // -------------------------------------------------------------------- run

  async run({ network, message, history = [], router, consent, confirm, profile, signal, stream = true }) {
    const started = Date.now();
    const ctx = {
      router,
      consent: consent || (async () => false),
      confirm: confirm || (async () => false),
      profile: profile || {},
      signal,
      depth: 0,
      network,
      budget: { agentCalls: 0, remoteCalls: 0 },
      consentMemo: new Map(),
      started,
      history,
      trace: [],
    };
    const frontMan = network.metadata?.front_man;
    if (!frontMan) throw new NetworkError('This network has no front agent.');
    this.emit('run_start', { network: network.name, front: frontMan, router: router.label, model: router.model });
    const text = await this._runAgent({ agentName: frontMan, network, task: message, ctx, stream, isFront: true });
    this.emit('run_end', { ms: Date.now() - started });
    return { text, ms: Date.now() - started };
  }

  _expired(ctx) {
    return Date.now() - ctx.started > this.limits.timeoutMs;
  }

  async _runAgent({ agentName, network, task, ctx, stream = false, isFront = false }) {
    const agent = (network.tools || []).find((a) => a.name === agentName);
    if (!agent) throw new NetworkError(`No agent named "${agentName}" in this network.`);
    if (ctx.depth > this.limits.maxDepth) {
      return this._fail(ctx, agentName, `Composition depth limit reached (${this.limits.maxDepth}). This usually means two sites call each other.`);
    }
    if (ctx.budget.agentCalls >= this.limits.maxAgentCalls) {
      return this._fail(ctx, agentName, `Agent call budget reached (${this.limits.maxAgentCalls}).`);
    }
    if (this._expired(ctx)) return this._fail(ctx, agentName, 'The run exceeded its time budget.');

    ctx.budget.agentCalls += 1;
    this.emit('agent_start', { agent: agentName, depth: ctx.depth, budget: { ...ctx.budget } });

    const index = this.buildToolIndex(agent, network, ctx);
    const tools = this.functionSchemas(index);
    const messages = [{ role: 'system', content: this._systemPrompt(agent, network, ctx, index) }];
    if (isFront) {
      for (const turn of (ctx.history || []).slice(-this.limits.historyLimit)) {
        messages.push({ role: turn.role === 'agent' ? 'assistant' : 'user', content: turn.text });
      }
    }
    messages.push({ role: 'user', content: task });

    let answer = '';
    for (let step = 0; step < this.limits.maxSteps; step += 1) {
      if (this._expired(ctx)) return this._fail(ctx, agentName, 'The run exceeded its time budget.');
      if (ctx.signal?.aborted) return this._fail(ctx, agentName, 'Stopped by the visitor.');
      this.emit('llm_call', { agent: agentName, step, model: ctx.router.model, router: ctx.router.label });

      let reply;
      try {
        reply = await this._model({
          agentName, agent, network, messages, tools,
          ctx,
          stream: stream && isFront && step === 0,
        });
      } catch (error) {
        this.emit('error', { where: `llm:${agentName}`, message: error.message });
        if (isFront && !answer) throw error;
        return `${answer}\n\n[The model call failed: ${error.message}]`.trim();
      }

      if (!reply.tool_calls.length) {
        answer = reply.content || answer;
        break;
      }

      messages.push({ role: 'assistant', content: reply.content || '', tool_calls: reply.tool_calls });
      for (const call of reply.tool_calls) {
        const tool = index.get(call.function.name);
        const parsed = parseArguments(call.function.arguments);
        let result;
        if (!tool) {
          result = { ok: false, error: `No capability named "${call.function.name}" is available to this agent.` };
        } else if (!parsed.ok) {
          result = { ok: false, error: parsed.error };
        } else {
          result = await this._dispatch({ tool, args: parsed.value, ctx, agentName });
        }
        this.emit('tool_result', { agent: agentName, tool: call.function.name, ok: result.ok !== false });
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(result).slice(0, 12000),
        });
        if (result.partial) answer = result.partial;
      }
      if (step === this.limits.maxSteps - 1) {
        answer = answer || 'I stopped at the step limit before finishing. Try a narrower request.';
      }
    }

    this.emit('agent_end', { agent: agentName, chars: answer.length });
    return answer;
  }

  /**
   * One model turn. The router decides how: a browser-local planner, or any
   * OpenAI-compatible endpoint the visitor selected. A loaded peer always uses
   * the caller's active router, never one of its own.
   */
  async _model({ agentName, agent, network, messages, tools, ctx, stream }) {
    if (ctx.router?.kind === 'local' && typeof ctx.router.chat === 'function') {
      return ctx.router.chat({ agentName, agent, network, messages, tools, ctx });
    }
    return chatCompletion({
      router: ctx.router,
      messages,
      tools: tools.length ? tools : null,
      signal: ctx.signal,
      onToken: stream ? (chunk) => this.emit('token', { text: chunk }) : null,
    });
  }

  _fail(ctx, agentName, message) {
    this.emit('error', { where: `agent:${agentName}`, message });
    return `I could not finish that: ${message}`;
  }

  _systemPrompt(agent, network, ctx, index) {
    const lines = [
      agent.instructions || '',
      '',
      `Network: ${network.name}${network.description ? ` - ${network.description}` : ''}`,
      'Ground every statement in tool output. If a tool did not return a fact, say you do not have it.',
    ];
    const actions = [...index.values()].filter((t) => t.kind === 'site');
    if (actions.length) {
      lines.push('', 'Capabilities on this site:');
      for (const action of actions) {
        lines.push(`- ${action.name} (${action.effect}): ${action.purpose}`);
      }
      if (actions.some((a) => a.effect === 'write')) {
        lines.push('Writes are confirmed by the visitor in the interface before they run. Never claim a write happened until its receipt comes back.');
        const track = actions.find((a) => a.effect === 'write' && /track/i.test(a.name) && !/untrack/i.test(a.name));
        if (track) {
          lines.push(`When the visitor asks to track or save a competition, call ${track.name} with its index id before you reply. "Plan and track" is two steps in one turn: plan it, then call ${track.name}.`);
        }
      }
    }
    const profile = ctx.profile || {};
    const known = Object.entries(profile).filter(([, v]) => v !== '' && v != null);
    if (known.length) {
      lines.push('', 'What the visitor told this site about themselves (use it, do not ask again):');
      for (const [key, value] of known) lines.push(`- ${key}: ${Array.isArray(value) ? value.join(', ') : value}`);
    }
    lines.push('', `Today is ${new Date().toISOString().slice(0, 10)}.`);
    return lines.join('\n');
  }

  // --------------------------------------------------------------- dispatch

  async _dispatch({ tool, args, ctx, agentName }) {
    this.emit('tool_call', { agent: agentName, tool: tool.name, kind: tool.kind, args });
    if (tool.kind === 'agent') {
      const task = typeof args.request === 'string' && args.request.trim() ? args.request : JSON.stringify(args);
      const text = await this._runAgent({
        agentName: tool.name,
        network: ctx.network,
        task,
        ctx: { ...ctx, depth: ctx.depth + 1 },
        stream: false,
      });
      return { ok: true, agent: tool.name, answer: text };
    }

    if (tool.kind === 'site') {
      const errors = validate(args, tool.schema);
      if (errors.length) return { ok: false, error: `Arguments rejected: ${errors.join('; ')}` };
      if (tool.effect === 'write') {
        const approved = await ctx.confirm({
          action: tool.name,
          purpose: tool.purpose,
          effect: tool.effect,
          args,
        });
        if (!approved) {
          this.emit('consent', { kind: 'write', action: tool.name, granted: false });
          return { ok: false, error: 'The visitor did not confirm this write, so nothing changed.' };
        }
        this.emit('consent', { kind: 'write', action: tool.name, granted: true });
      }
      const action = this.actions.get(tool.name);
      const requestId = `act_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      try {
        const result = await action.handler(args, { profile: ctx.profile });
        const receipt = { request_id: requestId, action: tool.name, effect: tool.effect, at: new Date().toISOString(), ...(result?.receipt || {}) };
        this.emit('receipt', receipt);
        return { ok: true, ...(result || {}), receipt };
      } catch (error) {
        this.emit('error', { where: `action:${tool.name}`, message: error.message });
        return {
          ok: false,
          error: `The action failed: ${error.message}`,
          outcome: tool.effect === 'write' ? 'unknown' : 'failed',
          note: tool.effect === 'write' ? 'The write may have partially happened. The site will not retry it automatically.' : undefined,
          receipt: { request_id: requestId, action: tool.name, effect: tool.effect, status: 'failed' },
        };
      }
    }

    if (tool.kind === 'peer') {
      return this._runPeer({ tool, args, ctx });
    }

    if (tool.kind === 'mcp') {
      return this._callMcp({ tool, args, ctx });
    }

    return { ok: false, error: `Unsupported capability kind "${tool.kind}".` };
  }

  async _askConsent(ctx, { kind, origin, purpose }) {
    const key = `${kind}:${origin}`;
    // A remembered approval is scoped to the destination origin for this
    // session. "Just once" is honoured as a single grant and never remembered.
    if (ctx.consentMemo.get(key) === 'session') return true;
    const answer = await ctx.consent({ kind, origin, purpose });
    const granted = answer === true || answer === 'session' || answer === 'once';
    if (granted && answer === 'session') ctx.consentMemo.set(key, 'session');
    this.emit('consent', { kind, origin, granted });
    return granted;
  }

  async _runPeer({ tool, args, ctx }) {
    if (ctx.budget.remoteCalls >= this.limits.maxRemoteCalls) {
      return { ok: false, error: `Remote call budget reached (${this.limits.maxRemoteCalls}).` };
    }
    let parsed;
    try {
      parsed = this.resolveNetworkUrl(tool.url);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    const origin = new URL(parsed.base).origin;
    const granted = await this._askConsent(ctx, {
      kind: 'peer',
      origin,
      purpose: `Load the agent network "${parsed.name}" from ${origin} and run it in your browser on your model. Nothing is sent to that site except the request text.`,
    });
    if (!granted) return { ok: false, error: `The visitor declined contact with ${origin}.`, denied: true };

    ctx.budget.remoteCalls += 1;
    this.emit('peer_fetch', { origin, network: parsed.name });
    try {
      const { definition, manifest } = await this.loadNetworkFromUrl(tool.url);
      this.emit('peer_loaded', { origin, network: definition.name, front: definition.metadata?.front_man });
      const task = typeof args.request === 'string' && args.request.trim() ? args.request : JSON.stringify(args);
      const peerCtx = {
        ...ctx,
        depth: ctx.depth + 1,
        network: definition,
        profile: this._peerProfile(ctx.profile, definition),
        consentMemo: ctx.consentMemo,
      };
      const answer = await this._runAgent({
        agentName: definition.metadata.front_man,
        network: definition,
        task,
        ctx: peerCtx,
        stream: false,
      });
      return {
        ok: true,
        peer: { origin, network: definition.name, publisher: manifest.site?.name || null },
        answer,
        note: 'That network ran in this browser on your router. Your key was never sent to the peer site.',
      };
    } catch (error) {
      this.emit('error', { where: `peer:${origin}`, message: error.message });
      return { ok: false, error: `Could not load ${origin}: ${error.message}`, detail: error.detail };
    }
  }

  /** Private context is deny-by-default across sites: only named fields pass. */
  _peerProfile(profile, definition) {
    const rules = definition.metadata?.sly_data;
    if (!rules || typeof rules !== 'object') return {};
    const allowed = {};
    for (const [field, rule] of Object.entries(rules)) {
      if (rule && rule.allow === true && field in profile) allowed[field] = profile[field];
    }
    return allowed;
  }

  async _callMcp({ tool, args, ctx }) {
    const origin = new URL(tool.url).origin;
    if (ctx.budget.remoteCalls >= this.limits.maxRemoteCalls) {
      return { ok: false, error: `Remote call budget reached (${this.limits.maxRemoteCalls}).` };
    }
    const granted = await this._askConsent(ctx, {
      kind: 'mcp',
      origin,
      purpose: `Call the MCP tool "${tool.name}" on ${origin} with the arguments the model proposed.`,
    });
    if (!granted) return { ok: false, error: `The visitor declined contact with ${origin}.`, denied: true };
    ctx.budget.remoteCalls += 1;
    try {
      const result = await mcpRequest(tool.url, 'tools/call', { name: tool.name, arguments: args }, ctx.signal);
      return { ok: true, result };
    } catch (error) {
      this.emit('error', { where: `mcp:${origin}`, message: error.message });
      return { ok: false, error: `MCP call failed: ${error.message}` };
    }
  }
}

/** Minimal MCP client: JSON-RPC over HTTP, streamed or plain JSON responses. */
async function mcpRequest(endpoint, method, params, signal) {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (type.includes('text/event-stream')) {
    const text = await res.text();
    const line = text.split('\n').filter((l) => l.startsWith('data:')).pop();
    if (!line) throw new Error('empty event stream');
    const payload = JSON.parse(line.slice(5).trim());
    if (payload.error) throw new Error(payload.error.message || 'MCP error');
    return payload.result;
  }
  const payload = await res.json();
  if (payload.error) throw new Error(payload.error.message || 'MCP error');
  return payload.result;
}
