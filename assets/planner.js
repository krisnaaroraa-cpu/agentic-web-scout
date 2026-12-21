// The default "router": a deterministic planner that runs in this browser.
//
// It exists so the published network runs for a visitor who has no model key
// and does not want to create one. It is not a language model and does not
// pretend to be: it routes the visitor's request to the right agent, calls the
// same site actions a model would call, and writes the answer from the tool
// results. Switch to a model in AI settings and the runtime uses the same
// network, the same actions and the same consent path with real inference.

const THEMES = [
  ['video', ['video', 'editing', 'film', 'reel', 'youtube', 'clip']],
  ['3D', ['3d', 'blender', 'render', 'game', 'unity', 'unreal']],
  ['AI', ['ai', 'agent', 'llm', 'machine learning', 'ml', 'model']],
  ['Design', ['design', 'ui', 'ux', 'brand', 'graphic']],
  ['Web', ['web', 'website', 'frontend', 'html', 'javascript']],
  ['Mobile', ['mobile', 'android', 'ios', 'app']],
  ['Data', ['data', 'analytics', 'sql', 'dashboard']],
  ['Fintech', ['fintech', 'payment', 'bank', 'finance']],
  ['Health', ['health', 'medical', 'care', 'clinic']],
  ['Climate', ['climate', 'sustainab', 'green', 'carbon']],
  ['Education', ['education', 'student', 'learning', 'teach']],
  ['Productivity', ['productivity', 'workflow', 'automation', 'tool']],
];

const DAY_WORDS = [
  [3, ['three days', '3 days', 'this weekend', 'couple of days']],
  [7, ['a week', 'one week', '7 days', 'seven days', 'this week']],
  [14, ['two weeks', '2 weeks', 'fortnight', '14 days']],
  [30, ['a month', 'one month', '30 days', 'month']],
  [90, ['three months', '3 months', '90 days']],
];

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'is', 'it', 'i', 'me', 'my', 'we', 'you',
  'what', 'which', 'should', 'can', 'could', 'would', 'about', 'with', 'that', 'this', 'have', 'has', 'do', 'does', 'any',
  'open', 'right', 'now', 'worth', 'entering', 'enter', 'plan', 'track', 'deadline', 'please', 'give', 'find', 'some', 'good',
  'week', 'weeks', 'day', 'days', 'month', 'months', 'hour', 'hours', 'time', 'two', 'three', 'four', 'one', 'couple',
  'build', 'make', 'work', 'thing', 'things', 'like', 'want', 'need', 'best', 'most', 'more', 'out', 'get']);

const lastUser = (messages) => [...messages].reverse().find((m) => m.role === 'user');
const toolResults = (messages) => messages.filter((m) => m.role === 'tool')
  .map((m) => { try { return JSON.parse(m.content); } catch { return null; } })
  .filter(Boolean);

function themesIn(text) {
  const lower = text.toLowerCase();
  return THEMES.filter(([, words]) => words.some((w) => lower.includes(w))).map(([name]) => name);
}

function daysIn(text) {
  const lower = text.toLowerCase();
  for (const [days, words] of DAY_WORDS) if (words.some((w) => lower.includes(w))) return days;
  return null;
}

function keywords(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w) && !/^\d+$/.test(w)).slice(0, 8);
}

const money = (c) => c.prize || 'prize not stated';
const days = (c) => {
  if (c.days_left == null) return 'no deadline';
  if (c.days_left < 0) return 'closed';
  return `${c.days_left} day${c.days_left === 1 ? '' : 's'} left`;
};

export class LocalPlanner {
  constructor() {
    this.kind = 'local';
    this.id = 'local-planner';
    this.label = 'In-browser demo planner (no key)';
    this.model = 'local-policy-1';
    this.baseUrl = '';
    this.apiKey = '';
    this.requiresKey = false;
  }

  /** Same shape as the model client: returns {role, content, tool_calls}. */
  async chat({ agentName, agent, network, messages, tools }) {
    const toolNames = new Set((tools || []).map((t) => t.function.name));
    const task = lastUser(messages)?.content || '';
    const results = toolResults(messages);
    const front = network.metadata?.front_man;
    const call = (name, args) => ({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `local_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    });
    const say = (content) => ({ role: 'assistant', content, tool_calls: [] });

    // Front agent: pick the specialist once, then pass its answer through.
    // A network whose front agent has no specialists (a peer, for example) is
    // answered directly by the generic branch at the bottom.
    const hasSpecialists = ['finder', 'auditor', 'planner'].some((n) => toolNames.has(n));
    if (agentName === front && hasSpecialists) {
      if (results.length) {
        const answer = results.map((r) => r.answer).filter(Boolean).join('\n\n');
        return say(answer || 'I could not get an answer from the specialist agents.');
      }
      const lower = task.toLowerCase();
      const peer = [...toolNames].find((n) => n !== 'finder' && n !== 'auditor' && n !== 'planner');
      if (peer && /(peer|another site|second site|keeper|other site|connect)/.test(lower)) {
        return call(peer, { request: task });
      }
      const wantsPlan = /(plan|track|calendar|remind|deadline|schedule)/.test(lower);
      const wantsCheck = /(worth|should i|check|review|evaluate|is .* good|odds|chances)/.test(lower);
      const target = wantsPlan ? 'planner' : wantsCheck ? 'auditor' : 'finder';
      if (toolNames.has(target)) return call(target, { request: task });
      return say('I could not find an agent for that request.');
    }

    // finder: search the index and write the list.
    if (agentName === 'finder') {
      if (!results.length && toolNames.has('search_competitions')) {
        const args = { limit: 6 };
        const themes = themesIn(task);
        if (themes.length) args.themes = themes;
        const within = daysIn(task);
        if (within) args.within_days = within;
        if (/online|remote|from home/.test(task.toLowerCase())) args.online_only = true;
        const words = keywords(task);
        if (words.length) args.query = words.join(' ');
        return call('search_competitions', args);
      }
      const found = results.find((r) => Array.isArray(r.results));
      if (!found) return say('I did not get a usable result from the index.');
      if (!found.results.length) return say('Nothing in the index matches that. Try a broader theme, or a longer time window.');
      const lines = found.results.map((c, i) => {
        const why = c.why && c.why.length ? ` [${c.why.slice(0, 2).join(', ')}]` : '';
        return `${i + 1}. ${c.name} (${(c.host || 'host unknown').trim()}) - ${days(c)}, ${money(c)}${why}. ${c.url}`;
      });
      return say(`Here is what fits, out of ${found.index_size} competitions in the index:\n\n${lines.join('\n')}\n\nTell me one and I will check whether it is worth your time, or say "plan it" and I will build the deadline plan.`);
    }

    // auditor: find the competition, then score it.
    if (agentName === 'auditor') {
      const scored = results.find((r) => typeof r.score === 'number');
      if (scored) {
        const reasons = scored.reasons.map((r) => `- ${r.label}: ${r.detail}`).join('\n');
        return say(`**${scored.name}** scores ${scored.score}/100: ${scored.verdict}.\n\n${reasons}\n\nWhat is not verified: ${scored.not_verified.join('; ')}. Read the rules first: ${scored.rules_url}\n\nWant me to plan the deadline or track it?`);
      }
      const search = results.find((r) => Array.isArray(r.results));
      if (search && toolNames.has('check_fit')) {
        if (!search.results.length) return say('I could not find that competition in the index, so I cannot check it.');
        return call('check_fit', { id: search.results[0].id });
      }
      if (toolNames.has('search_competitions')) {
        const words = keywords(task);
        return call('search_competitions', { query: words.join(' '), limit: 3 });
      }
      return say('I could not look that up.');
    }

    // planner: search, plan, then track or export if asked.
    if (agentName === 'planner') {
      const planned = results.find((r) => Array.isArray(r.plans));
      const usable = planned ? planned.plans.filter((p) => !p.error) : [];
      const tracked = results.find((r) => r.tracked);
      const exported = results.find((r) => r.file);
      const exportFailed = results.some((r) => r.ok === false && r.receipt && r.receipt.action === 'export_calendar');
      const lower = task.toLowerCase();

      if (usable.length && !tracked && /(track|save|add it|remind)/.test(lower) && toolNames.has('track_competition')) {
        return call('track_competition', { id: usable[0].id });
      }
      if (usable.length && !exported && !exportFailed && /(calendar|ics|export)/.test(lower) && toolNames.has('export_calendar')) {
        return call('export_calendar', { ids: usable.map((p) => p.id) });
      }
      if (planned) {
        const blocks = planned.plans.map((p) => {
          if (p.error) return `${p.name || p.id}: ${p.error}`;
          const steps = p.milestones.map((m) => `- ${m.on}: ${m.what}`).join('\n');
          return `**${p.name}** - closes ${p.deadline} (${p.days_left} days left)\n${steps}`;
        });
        const tail = [
          tracked ? `\nAdded **${tracked.tracked.name}** to your tracker.` : '',
          exported ? `\nWrote **${exported.file}** with ${exported.events} deadline${exported.events === 1 ? '' : 's'}.` : '',
          exportFailed ? '\nThe calendar export failed on this device, so nothing was written.' : '',
          !tracked && !exported ? '\nSay "track it" to add it to your tracker, or "calendar" to export the deadlines.' : '',
        ].join('');
        return say(`${blocks.join('\n\n')}${tail}`);
      }
      const search = results.find((r) => Array.isArray(r.results));
      if (search && toolNames.has('plan_deadlines')) {
        if (!search.results.length) return say('Nothing in the index matches that, so there is no deadline to plan. Which competition do you mean?');
        // A named competition gets its own plan; a theme gets the top few.
        const named = (search.results[0].why || []).some((w) => w.includes('in the name'));
        const ids = (named ? search.results.slice(0, 1) : search.results.slice(0, 3)).map((c) => c.id);
        return call('plan_deadlines', { ids });
      }
      if (toolNames.has('search_competitions')) {
        const words = keywords(task);
        if (!words.length) return say('Which competition? Give me a name and I will plan it, or ask me what is open first.');
        return call('search_competitions', { query: words.join(' '), limit: 3 });
      }
      return say('I could not build a plan from that.');
    }

    // Any other agent, including one loaded from a peer site: give a dated
    // checklist if the request carries a date, and say so plainly if it does not.
    const iso = task.match(/(\d{4}-\d{2}-\d{2})/);
    if (!iso) return say(`${agentName} needs a deadline with a date (for example 2027-01-11) before it can lay out checkpoints.`);
    const end = new Date(`${iso[1]}T12:00:00Z`);
    const today = new Date();
    const span = Math.max(0, end.getTime() - today.getTime());
    const steps = ['Read the rules and confirm you are eligible', 'Scope the smallest thing that could win',
      'Build the core end to end', 'Polish it and record the demo', 'Submit early, then keep improving'];
    const lines = steps.map((what, i) => {
      const at = new Date(today.getTime() + (span * (i + 1)) / (steps.length + 1));
      return `- ${at.toISOString().slice(0, 10)}: ${what}`;
    });
    return say(`Checkpoints to ${iso[1]}:\n${lines.join('\n')}`);
  }
}
