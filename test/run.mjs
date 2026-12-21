// End-to-end test of the published network outside the browser: same runtime,
// same actions, same network file the site serves. Run with `npm test`.
import { readFileSync } from 'node:fs';
import { AgentRuntime } from '../assets/runtime.js';
import { DEFAULT_ROUTER } from '../assets/llm.js';
import { LocalPlanner } from '../assets/planner.js';
import { createActions } from '../assets/actions.js';

const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));
const index = read('data/competitions.json');
const network = read('networks/competition_scout.network.json');
const manifest = read('agent-manifest.json');

const calls = [];
const ui = { showResults: () => {}, focus: () => {}, highlight: () => {}, renderTracker: () => {} };
const tracker = [];
const store = {
  add: (e) => { tracker.push(e); return e; },
  remove: (id) => { const i = tracker.findIndex((t) => t.id === id); if (i >= 0) tracker.splice(i, 1); return i >= 0; },
};

const runtime = new AgentRuntime({
  actions: createActions({ index, ui, store }),
  onEvent: (event) => calls.push(event),
});

const { errors, warnings } = runtime.validateNetwork(network);
console.log('manifest networks:', manifest.networks.map((n) => `${n.name} (front: ${n.front_man})`).join(', '));
console.log('validation:', errors.length === 0 ? `pass (${warnings.length} warnings)` : `FAIL ${errors.join('; ')}`);
if (errors.length) process.exit(1);

const prompt = process.argv[2] || 'I edit video and do 3D, and I have about 12 hours a week. What is open right now that I could finish in two weeks?';
console.log('\nprompt:', prompt, '\n');
const result = await runtime.run({
  network,
  message: prompt,
  history: [],
  router: process.env.USE_MODEL ? { ...DEFAULT_ROUTER } : new LocalPlanner(),
  consent: async ({ origin }) => { console.log('consent asked for', origin); return 'session'; },
  confirm: async ({ action }) => { console.log('confirm asked for', action); return true; },
  profile: { hours_per_week: 12, skills: ['video', '3d'] },
  stream: false,
});

console.log('\n--- answer ---\n' + result.text);
console.log('\n--- trace ---');
for (const e of calls) {
  if (['llm_call', 'tool_call', 'tool_result', 'agent_start', 'error', 'receipt'].includes(e.type)) {
    console.log(e.type, e.agent || e.tool || e.where || '', e.ok === false ? 'FAILED' : '');
  }
}
const toolsUsed = [...new Set(calls.filter((e) => e.type === 'tool_call').map((e) => e.tool))];
console.log('\ntools used:', toolsUsed.join(', ') || 'none');
console.log('ms:', result.ms);
if (!result.text || result.text.length < 40) { console.error('EMPTY ANSWER'); process.exit(2); }
if (!toolsUsed.length) { console.error('NO TOOLS USED'); process.exit(3); }
console.log('\nPASS');
