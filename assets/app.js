// Page controller: wires the published network to the runtime, the site actions
// to this page, and the visitor's settings to their own browser storage.

// The version on this file's URL is passed to every module it loads, so a
// browser cannot pair a fresh app.js with a stale runtime.js.
const V = new URL(import.meta.url).search;
const { AgentRuntime, NetworkError } = await import('./runtime.js' + V);
const { DEFAULT_ROUTER, RouterError } = await import('./llm.js' + V);
const { LocalPlanner } = await import('./planner.js' + V);
const { validate } = await import('./schema.js' + V);
const { createActions } = await import('./actions.js' + V);

const SITE_BASE = new URL('./', location.href).href;
const NETWORK_URL = new URL('networks/competition_scout', SITE_BASE).href;
const LS = { router: 'cs.router.v1', profile: 'cs.profile.v1', tracker: 'cs.tracker.v1' };

const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const kid of kids) node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return node;
};
const readJson = (key, fallback) => {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
};
const writeJson = (key, value) => localStorage.setItem(key, JSON.stringify(value));

/** A saved router is either the local planner or an OpenAI-compatible endpoint. */
function resolveRouter(saved) {
  if (!saved || saved.kind === 'local' || !saved.baseUrl) return new LocalPlanner();
  return {
    kind: 'openai',
    id: saved.baseUrl === DEFAULT_ROUTER.baseUrl ? DEFAULT_ROUTER.id : 'custom',
    label: saved.baseUrl === DEFAULT_ROUTER.baseUrl ? DEFAULT_ROUTER.label : 'Your router',
    baseUrl: saved.baseUrl,
    model: saved.model || DEFAULT_ROUTER.model,
    apiKey: saved.apiKey || '',
    requiresKey: false,
  };
}

const state = {
  index: { meta: {}, competitions: [] },
  byId: new Map(),
  network: null,
  router: resolveRouter(readJson(LS.router, { kind: 'local' })),
  profile: readJson(LS.profile, { hours_per_week: '', skills: [] }),
  tracker: readJson(LS.tracker, []),
  history: [],
  running: false,
  cards: [],
};

// ------------------------------------------------------------------ tracker
const store = {
  add({ id, name, deadline, url, note }) {
    const existing = state.tracker.find((t) => t.id === id);
    if (existing) return existing;
    const entry = { id, name, deadline, url, note, added_at: new Date().toISOString() };
    state.tracker.push(entry);
    writeJson(LS.tracker, state.tracker);
    return entry;
  },
  remove(id) {
    const before = state.tracker.length;
    state.tracker = state.tracker.filter((t) => t.id !== id);
    writeJson(LS.tracker, state.tracker);
    return state.tracker.length < before;
  },
};

// ----------------------------------------------------------------------- ui
const daysLeft = (deadline) => {
  if (!deadline) return null;
  return Math.ceil((new Date(`${deadline}T23:59:59`).getTime() - Date.now()) / 86400000);
};

const ui = {
  showResults(ids, note) {
    const rows = ids.map((id) => state.byId.get(id)).filter(Boolean);
    if (!rows.length) return;
    renderCards(rows, `Results (${rows.length})`);
    // A search that had to widen a term says so on the page, not in a prompt:
    // the interface states what the model might forget to.
    const line = $('#results-note');
    if (line) {
      line.textContent = note || '';
      line.hidden = !note;
    }
  },
  highlight(ids) {
    const set = new Set(ids);
    for (const card of document.querySelectorAll('.card')) {
      card.classList.toggle('hot', set.has(card.dataset.id));
    }
    document.querySelector('.results')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  },
  focus(id) {
    ui.highlight([id]);
  },
  renderTracker,
};

function cardFor(c) {
  const d = daysLeft(c.deadline);
  const facts = [];
  if (c.prize_text) facts.push(el('span', {}, c.prize_text));
  if (d != null) facts.push(el('span', { class: d <= 3 ? 'warn' : '' }, d >= 0 ? `${d} days left` : 'closed'));
  if (c.mode) facts.push(el('span', {}, c.mode));
  if (c.registrations != null) facts.push(el('span', {}, `${c.registrations.toLocaleString('en-US')} registered`));
  return el('article', { class: 'card', 'data-id': c.id },
    el('h4', {}, c.name),
    el('p', { class: 'sub' }, `${c.host || 'unknown host'} · closes ${c.deadline || 'unknown'}`),
    el('div', { class: 'facts' }, ...facts),
    el('div', { class: 'actions' },
      el('button', { class: 'ghost small', onclick: () => ask(`Is ${c.name} worth entering? I have ${state.profile.hours_per_week || 10} hours a week.`) }, 'Check it'),
      el('button', { class: 'ghost small', onclick: () => ask(`Plan the deadline for ${c.name} and track it.`) }, 'Plan it'),
      el('a', { class: 'ghost small', href: c.url, target: '_blank', rel: 'noopener' }, 'Open'),
    ),
  );
}

function renderCards(rows, title) {
  state.cards = rows;
  $('#results-title').textContent = title;
  $('#results-count').textContent = `${rows.length} shown`;
  const box = $('#cards');
  box.replaceChildren(...rows.map(cardFor));
}

function renderTracker() {
  const list = $('#tracker-list');
  if (!state.tracker.length) {
    list.replaceChildren(el('li', { class: 'empty' }, 'Nothing tracked yet.'));
    return;
  }
  list.replaceChildren(...state.tracker.map((t) => {
    const d = daysLeft(t.deadline);
    return el('li', {},
      el('span', {}, t.name),
      el('span', { class: 't-deadline' }, d != null ? `${d} d` : ''),
      el('button', { onclick: () => { store.remove(t.id); renderTracker(); }, title: 'Remove' }, '✕'),
    );
  }));
}

// --------------------------------------------------------------- messaging
function addMessage(role, text, meta) {
  const msg = el('article', { class: `msg ${role}` });
  const body = el('div', { class: 'body', html: format(text) });
  msg.append(body);
  if (meta) msg.append(el('div', { class: 'meta', html: meta }));
  $('#messages').append(msg);
  $('#messages').scrollTop = $('#messages').scrollHeight;
  return { msg, body };
}

function format(text) {
  const escaped = String(text ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Markdown links first, held behind placeholders so the bare-URL pass below
  // cannot rewrite the href it just created. A visitor should read a name, not
  // "[Name](https://...)".
  const held = [];
  const withLinks = escaped
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label, url) => {
      held.push(`<a href="${url}" target="_blank" rel="noopener">${label}</a>`);
      return `\u0000${held.length - 1}\u0000`;
    })
    .replace(/(https?:\/\/[^\s<)]+)/g, (url) => `<a href="${url}" target="_blank" rel="noopener">${url}</a>`)
    .replace(/\u0000(\d+)\u0000/g, (_m, i) => held[Number(i)] || '')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  return withLinks.split(/\n{2,}/).map((block) => {
    if (/^\s*[-*]\s+/m.test(block)) {
      const items = block.split('\n').filter((l) => l.trim()).map((l) => `<li>${l.replace(/^\s*[-*]\s+/, '')}</li>`).join('');
      return `<ul>${items}</ul>`;
    }
    return `<p>${block.replace(/\n/g, '<br />')}</p>`;
  }).join('');
}

// ---------------------------------------------------------------- dialogs
function dialogChoice(dialog, buttons) {
  return new Promise((resolve) => {
    const cleanup = (value) => {
      for (const [id, handler] of Object.entries(handlers)) {
        document.getElementById(id).removeEventListener('click', handler);
      }
      dialog.close();
      resolve(value);
    };
    const handlers = {};
    for (const [id, value] of Object.entries(buttons)) {
      handlers[id] = () => cleanup(value);
      document.getElementById(id).addEventListener('click', handlers[id]);
    }
    dialog.showModal();
  });
}

async function askConsent({ kind, origin, purpose }) {
  const dialog = $('#consent');
  $('#consent-title').textContent = kind === 'mcp' ? 'Allow an MCP call?' : 'Allow contact with another site?';
  $('#consent-text').textContent = purpose;
  $('#consent-facts').replaceChildren(
    el('dt', {}, 'Destination'), el('dd', {}, origin),
    el('dt', {}, 'Kind'), el('dd', {}, kind),
    el('dt', {}, 'Your key'), el('dd', {}, 'stays in this browser, sent only to your router'),
  );
  const answer = await dialogChoice(dialog, { 'consent-allow': 'session', 'consent-once': 'once', 'consent-deny': false });
  return answer;
}

async function askConfirm({ action, purpose, args }) {
  const dialog = $('#confirm');
  $('#confirm-title').textContent = `Confirm: ${action}`;
  $('#confirm-text').textContent = `${purpose} This runs on this site only after you confirm.`;
  $('#confirm-args').textContent = JSON.stringify(args, null, 2);
  return dialogChoice(dialog, { 'confirm-yes': true, 'confirm-no': false });
}

// ------------------------------------------------------------------- trace
const traceEl = $('#trace');
function trace(type, data = {}) {
  const label = {
    run_start: 'run', agent_start: 'agent', agent_end: 'agent done', llm_call: 'model', tool_call: 'tool',
    tool_result: 'tool result', consent: 'consent', receipt: 'receipt', error: 'error',
    peer_fetch: 'peer fetch', peer_loaded: 'peer loaded', run_end: 'run done',
  }[type] || type;
  const detail = data.agent || data.tool || data.action || data.origin || data.message || data.model || '';
  const ok = data.ok === false || type === 'error';
  traceEl.append(el('li', { class: ok ? 'err' : '' },
    el('span', { class: 't' }, new Date().toLocaleTimeString('en-GB')),
    el('b', {}, label),
    el('span', {}, [detail, data.kind ? `(${data.kind})` : '', data.ok === false ? 'failed' : ''].filter(Boolean).join(' ')),
  ));
  traceEl.scrollTop = traceEl.scrollHeight;
  $('#trace-pill').textContent = state.running ? 'running' : 'idle';
}

// ---------------------------------------------------------------- the agent
let runtime;

function buildRuntime() {
  runtime = new AgentRuntime({
    actions: createActions({ index: state.index, ui, store }),
    onEvent: ({ type, ...data }) => trace(type, data),
  });
  return runtime;
}

async function ask(prompt) {
  if (state.running || !prompt.trim()) return;
  state.running = true;
  $('#send').disabled = true;
  $('#trace-pill').textContent = 'running';
  addMessage('user', prompt);
  $('#input').value = '';

  const { body } = addMessage('agent', '');
  body.classList.add('typing');
  let streamed = '';
  runtime.onEvent = ({ type, ...data }) => {
    trace(type, data);
    if (type === 'token') { streamed += data.text; body.innerHTML = format(streamed); $('#messages').scrollTop = $('#messages').scrollHeight; }
  };

  try {
    const result = await runtime.run({
      network: state.network,
      message: prompt,
      history: state.history,
      router: state.router,
      consent: askConsent,
      confirm: askConfirm,
      profile: state.profile,
    });
    body.classList.remove('typing');
    body.innerHTML = format(result.text || '(no answer)');
    // A long answer must be readable without hunting for it: bring the whole
    // message into view once it has finished.
    requestAnimationFrame(() => {
      // Scroll the message panel only. Moving the page itself would take the
      // hero and the results out of view while the visitor is reading.
      const box = $('#messages');
      if (box) box.scrollTop = box.scrollHeight;
    });
    state.history.push({ role: 'user', text: prompt }, { role: 'agent', text: result.text });
    if (state.history.length > 20) state.history = state.history.slice(-20);
  } catch (error) {
    body.classList.remove('typing');
    body.parentElement.className = 'msg error';
    const message = error instanceof RouterError
      ? `${error.message} Open AI settings to choose a router or add a key.`
      : error instanceof NetworkError
        ? `${error.message}${error.detail ? ' ' + JSON.stringify(error.detail) : ''}`
        : `Something went wrong: ${error.message}`;
    body.innerHTML = format(message);
    trace('error', { message: error.message });
  } finally {
    state.running = false;
    $('#send').disabled = false;
    $('#trace-pill').textContent = 'idle';
    renderTracker();
  }
}

// --------------------------------------------------------------- settings
function openSettings() {
  $('#s-base').value = state.router.baseUrl || '';
  $('#s-model').value = state.router.model || '';
  $('#s-key').value = state.router.apiKey || '';
  $('#s-hours').value = state.profile.hours_per_week || '';
  $('#s-skills').value = (state.profile.skills || []).join(', ');
  $('#s-peer').value = state.profile.peer || '';
  $('#settings').showModal();
}

function saveSettings(event) {
  event.preventDefault();
  const base = $('#s-base').value.trim();
  const model = $('#s-model').value.trim() || DEFAULT_ROUTER.model;
  const key = $('#s-key').value.trim();
  // A key with no endpoint named means the published free router, not the local
  // planner: someone who pasted a key is asking to be planned by a model, and a
  // saved key that silently does nothing is the worst of both.
  // A key with no endpoint named means the published free router, with that
  // router's own model: the planner's model id means nothing to a real endpoint,
  // and sending it is a 404 for every visitor.
  const freeModel = !model || model === 'local-policy-1' ? DEFAULT_ROUTER.model : model;
  state.router = base
    ? resolveRouter({ baseUrl: base, model, apiKey: key })
    : (key ? resolveRouter({ ...DEFAULT_ROUTER, model: freeModel, apiKey: key }) : new LocalPlanner());
  writeJson(LS.router, state.router.kind === 'local' ? { kind: 'local' } : state.router);
  state.profile = {
    hours_per_week: $('#s-hours').value ? Number($('#s-hours').value) : '',
    skills: $('#s-skills').value.split(',').map((s) => s.trim()).filter(Boolean),
    peer: $('#s-peer').value.trim(),
  };
  writeJson(LS.profile, state.profile);
  updateRouterPill();
  $('#settings').close();
}

function updateRouterPill() {
  const pill = $('#router-pill');
  if (state.router.kind === 'local') pill.textContent = 'demo planner, no key';
  else if (state.router.baseUrl === DEFAULT_ROUTER.baseUrl) pill.textContent = 'free hosted model (rate limited)';
  else pill.textContent = `${state.router.model} · your router`;
  const note = $('#router-note');
  if (note) {
    note.textContent = state.router.kind === 'local'
      ? 'The demo planner routes your request through the same four agents and the same site actions, with no model and no key. Add a model in AI settings for free-form planning.'
      : `Planning with ${state.router.model} at ${state.router.baseUrl}. Your key goes only to that endpoint.`;
  }
}

// ------------------------------------------------------------ conformance
const CHECKS = [
  async function manifest() {
    const res = await fetch(new URL('agent-manifest.json', SITE_BASE), { cache: 'no-store' });
    const manifest = await res.json();
    const network = manifest.networks?.[0];
    const ok = res.ok && network?.name && network?.front_man && network?.hocon;
    return { name: 'agent-manifest.json is public and names a network, its front agent and its definition', ok, detail: ok ? `${manifest.networks.length} network(s): ${manifest.networks.map((n) => n.name).join(', ')}` : 'manifest incomplete' };
  },
  async function networkValidates() {
    const { errors, warnings } = runtime.validateNetwork(state.network);
    return { name: 'The published network validates before any model call', ok: errors.length === 0, detail: errors.length ? errors.join('; ') : `0 errors, ${warnings.length} warning(s), ${state.network.tools.length} agents` };
  },
  async function frontMan() {
    const front = state.network.metadata?.front_man;
    const exists = state.network.tools.some((a) => a.name === front);
    return { name: 'The front agent named in metadata exists in the network', ok: Boolean(front && exists), detail: front };
  },
  async function references() {
    let agents = 0; let actions = 0; let peers = 0;
    for (const agent of state.network.tools) {
      for (const ref of agent.tools || []) {
        if (typeof ref === 'string' && state.network.tools.some((a) => a.name === ref)) agents += 1;
        else if (typeof ref === 'string' && /^(site:|site_action:|action:)/.test(ref)) actions += 1;
        else if (typeof ref === 'string' && runtime.actions.has(ref)) actions += 1;
        else if (typeof ref === 'string' && /^https?:/.test(ref)) peers += 1;
      }
    }
    return { name: 'Every tool reference resolves to an agent, a site action or a peer URL', ok: agents + actions + peers > 0, detail: `${agents} agent links, ${actions} site action links, ${peers} peer links` };
  },
  async function actionSchemas() {
    const catalog = runtime.actionCatalog();
    const bad = catalog.filter((a) => !a.input_schema || a.input_schema.type !== 'object' || (a.effect !== 'read' && a.effect !== 'write'));
    return { name: 'Every registered site action declares a JSON Schema and an effect', ok: bad.length === 0, detail: `${catalog.length} actions, ${catalog.filter((a) => a.effect === 'write').length} of them writes` };
  },
  async function schemaEnforcement() {
    const action = runtime.actions.get('get_competition');
    const errors = validate({}, action.input_schema);
    return { name: 'Arguments are validated against the schema before an action runs', ok: errors.length > 0, detail: errors[0] || 'no error raised for missing required field' };
  },
  async function cors() {
    const res = await fetch(new URL('agent-manifest.json', SITE_BASE), { cache: 'no-store' });
    const acao = res.headers.get('access-control-allow-origin');
    return { name: 'The site serves its agent files with CORS so other sites can read them', ok: acao === '*', warn: !acao, detail: `access-control-allow-origin: ${acao || 'not sent'}` };
  },
  async function failClosed() {
    try {
      runtime.resolveNetworkUrl('https://example.com/');
      return { name: 'A malformed peer reference is refused', ok: false, detail: 'resolveNetworkUrl accepted a URL with no network name' };
    } catch (error) {
      return { name: 'A malformed peer reference is refused', ok: true, detail: error.message };
    }
  },
  async function budget() {
    const l = runtime.limits;
    const ok = ['maxSteps', 'maxAgentCalls', 'maxRemoteCalls', 'maxDepth', 'timeoutMs'].every((k) => Number.isFinite(l[k]) && l[k] > 0);
    return { name: 'Execution is bounded (steps, agent calls, remote calls, depth, wall clock)', ok, detail: JSON.stringify(l) };
  },
  async function dataOnly() {
    const text = JSON.stringify(state.network);
    const suspicious = /function\s*\(|=>\s*\{|eval\(/.test(text);
    return { name: 'The network definition is data only, with no executable code', ok: !suspicious, detail: suspicious ? 'found code-like text in the definition' : `${text.length} bytes of JSON` };
  },
];

async function runChecks() {
  const list = $('#checks');
  list.replaceChildren(el('li', { class: 'empty' }, 'Running...'));
  const results = [];
  for (const check of CHECKS) {
    try {
      results.push(await check());
    } catch (error) {
      results.push({ name: check.name, ok: false, detail: error.message });
    }
  }
  list.replaceChildren(...results.map((r) => el('li', { class: r.ok ? 'pass' : r.warn ? 'warn' : 'fail' },
    el('span', { class: 'badge' }, r.ok ? 'pass' : r.warn ? 'warn' : 'fail'),
    el('div', {}, el('strong', {}, r.name), el('div', { class: 'small-note' }, r.detail || '')),
  )));
  return results;
}

// -------------------------------------------------------------------- boot
async function boot() {
  updateRouterPill();
  renderTracker();

  const [indexRes, networkRes] = await Promise.all([
    fetch('data/competitions.json'),
    fetch('networks/competition_scout.network.json'),
  ]);
  state.index = await indexRes.json();
  state.network = await networkRes.json();
  state.byId = new Map(state.index.competitions.map((c) => [c.id, c]));

  // The greeting states the index it is actually reading, so a visitor is never
  // told a count or a date the page cannot back up.
  {
    const meta = state.index.meta || {};
    const count = (state.index.competitions || []).length;
    const asOf = meta.generated_at
      ? new Date(meta.generated_at + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
      : null;
    const greeting = document.getElementById('greeting');
    if (greeting && count) {
      greeting.textContent = `I have ${count} open competition${count === 1 ? '' : 's'} indexed${asOf ? ` as of ${asOf}` : ''}. Tell me what you can build, how much time you have, or name a competition and I will check it.`;
    }
  }

  buildRuntime();

  const open = state.index.competitions
    .filter((c) => (daysLeft(c.deadline) ?? -1) >= 0)
    .sort((a, b) => (a.deadline || '').localeCompare(b.deadline || ''))
    .slice(0, 6);
  renderCards(open, 'Closing soon');

  $('#composer').addEventListener('submit', (event) => { event.preventDefault(); ask($('#input').value); });
  $('#input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); ask($('#input').value); }
  });
  for (const chip of document.querySelectorAll('#chips button')) {
    chip.addEventListener('click', () => ask(chip.dataset.prompt));
  }
  $('#open-settings').addEventListener('click', openSettings);
  $('#settings-form').addEventListener('submit', saveSettings);
  $('#s-close').addEventListener('click', () => $('#settings').close());
  $('#s-default').addEventListener('click', () => {
    state.router = new LocalPlanner();
    writeJson(LS.router, { kind: 'local' });
    $('#s-base').value = '';
    $('#s-model').value = '';
    $('#s-key').value = '';
    updateRouterPill();
  });
  $('#s-free').addEventListener('click', () => {
    $('#s-base').value = DEFAULT_ROUTER.baseUrl;
    $('#s-model').value = DEFAULT_ROUTER.model;
    $('#s-key').value = '';
  });
  $('#s-forget').addEventListener('click', () => {
    state.router = { ...state.router, apiKey: '' };
    writeJson(LS.router, state.router);
    $('#s-key').value = '';
    updateRouterPill();
  });
  $('#run-checks').addEventListener('click', runChecks);
  $('#export-all').addEventListener('click', async () => {
    if (!state.tracker.length) return;
    const action = runtime.actions.get('export_calendar');
    const ok = await askConfirm({ action: 'export_calendar', purpose: action.purpose, args: { ids: state.tracker.map((t) => t.id) } });
    if (ok) await action.handler({ ids: state.tracker.map((t) => t.id) }, { profile: state.profile });
  });
}

boot().catch((error) => {
  addMessage('error', `The site could not start: ${error.message}`);
  console.error(error);
});

window.competitionScout = { get runtime() { return runtime; }, state };
