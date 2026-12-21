// Site actions: the capabilities this website owns and registers with the
// runtime. Each one declares a name, purpose, effect and JSON Schema, so the
// runtime can validate the model's arguments before anything runs and can ask
// the visitor before a write.
//
// Everything here works from the published index. Nothing is inferred about a
// competition that the index does not record, and the two write actions touch
// only this browser (localStorage and a downloaded file).

const DAY = 86400000;

// A competition index tags things its own way. These are the synonyms the search
// uses so a request for "video work" is not answered with an empty list. They
// widen matching only; they never add a fact to a record.
const THEME_SYNONYMS = {
  video: ['video', 'music/art', 'design', 'open ended', 'low/no code'],
  film: ['video', 'music/art', 'open ended'],
  editing: ['video', 'design', 'open ended'],
  '3d': ['ar/vr', 'gaming', 'design', 'open ended'],
  blender: ['ar/vr', 'gaming', 'design'],
  game: ['gaming', 'ar/vr', 'open ended'],
  ai: ['machine learning/ai'],
  agent: ['machine learning/ai'],
  ml: ['machine learning/ai'],
  design: ['design', 'music/art'],
  web: ['web', 'productivity'],
  mobile: ['mobile'],
  data: ['databases', 'machine learning/ai'],
  fintech: ['fintech'],
  health: ['health', 'social good'],
  education: ['education'],
  productivity: ['productivity'],
  climate: ['social good', 'open ended'],
  social: ['social good'],
  beginner: ['beginner friendly', 'low/no code'],
};

const daysLeft = (deadline) => {
  if (!deadline) return null;
  const end = new Date(`${deadline}T23:59:59`);
  if (Number.isNaN(end.getTime())) return null;
  return Math.ceil((end.getTime() - Date.now()) / DAY);
};

const money = (c) => {
  if (c.prize_amount == null) return c.prize_text || 'not stated';
  const symbol = { USD: '$', INR: '₹', CAD: 'C$', EUR: '€', GBP: '£' }[c.prize_currency] || '';
  return `${symbol}${c.prize_amount.toLocaleString('en-US')}${symbol ? '' : ' ' + (c.prize_currency || '')}`;
};

const compact = (c) => ({
  id: c.id,
  name: c.name,
  host: c.host,
  deadline: c.deadline,
  days_left: daysLeft(c.deadline),
  prize: money(c),
  mode: c.mode,
  themes: c.themes,
  registrations: c.registrations,
  url: c.url,
  rules_url: c.rules_url,
});

const full = (c) => ({
  ...compact(c),
  source: c.source,
  starts: c.starts,
  dates_text: c.dates_text,
  prize_text: c.prize_text,
  invite_only: c.invite_only,
  rules_parsed: false,
  not_verified: [
    'eligibility (age, country, student or professional status)',
    'team size and whether solo entries are allowed',
    'submission requirements and judging criteria',
    'payout terms and taxes',
  ],
});

export function createActions({ index, ui, store }) {
  const byId = new Map(index.competitions.map((c) => [c.id, c]));
  const get = (id) => byId.get(id) || null;

  return [
    {
      name: 'search_competitions',
      purpose: 'Search the published competition index by keyword, theme, mode, prize and deadline window.',
      effect: 'read',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          themes: { type: 'array', items: { type: 'string' } },
          online_only: { type: 'boolean' },
          min_prize: { type: 'number' },
          within_days: { type: 'integer', minimum: 0, maximum: 900 },
          limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
      },
      async handler(args) {
        const limit = args.limit || 8;
        const qWords = (args.query || '').toLowerCase().split(/\s+/).filter((w) => w.length > 2);
        const wanted = (args.themes || []).map((t) => String(t).toLowerCase().trim()).filter(Boolean);
        // Exact tags weigh more than a synonym, so "video" does not rank a
        // drawing challenge above a video one.
        const weights = new Map();
        const bump = (tag, weight) => weights.set(tag, Math.max(weights.get(tag) || 0, weight));
        for (const theme of wanted) {
          if (THEME_SYNONYMS[theme]) {
            for (const tag of THEME_SYNONYMS[theme]) bump(tag, tag === theme ? 3 : 1);
            continue;
          }
          // "video editing", "3D animation", "machine learning": map the words
          // we know and keep the raw phrase as a weak term.
          bump(theme, 2);
          for (const word of theme.split(/\s+/)) {
            for (const tag of THEME_SYNONYMS[word] || []) bump(tag, tag === word ? 3 : 1);
          }
        }

        const hardFiltered = index.competitions.filter((c) => {
          if (args.online_only && c.mode !== 'online') return false;
          if (typeof args.min_prize === 'number' && (c.prize_amount || 0) < args.min_prize) return false;
          if (typeof args.within_days === 'number') {
            const d = daysLeft(c.deadline);
            if (d == null || d < 0 || d > args.within_days) return false;
          }
          return true;
        });

        const widened = new Set();
        // A theme the index has no tag for is a widening even when we match it
        // through the synonym map, and the page has to say so.
        const knownTags = new Set(index.competitions.flatMap((c) => (c.themes || []).map((t) => t.toLowerCase())));
        for (const theme of wanted) {
          if (knownTags.has(theme)) continue;
          const syn = (THEME_SYNONYMS[theme] || []).filter((t) => knownTags.has(t));
          if (syn.length) widened.add(`${theme} -> ${syn.join(' / ')}`);
        }
        for (const word of qWords) {
          if (knownTags.has(word)) continue;
          const syn = (THEME_SYNONYMS[word] || []).filter((t) => knownTags.has(t));
          if (syn.length) widened.add(`${word} -> ${syn.join(' / ')}`);
        }
        const scored = hardFiltered.map((c) => {
          let score = 0;
          const why = [];
          const tags = (c.themes || []).map((t) => t.toLowerCase());
          const name = `${c.name} ${c.host}`.toLowerCase();
          for (const tag of tags) {
            if (weights.has(tag)) { score += weights.get(tag); why.push(tag); }
          }
          for (const word of qWords) {
            if (name.includes(word)) { score += 2; why.push(`"${word}" in the name`); }
            else if (tags.some((t) => t.includes(word))) { score += 1; why.push(`"${word}" in the tags`); }
            else {
              // The index has no tag for this word. Widen to the tags that mean
              // it, weakly, and record the widening so the answer can say so.
              for (const tag of THEME_SYNONYMS[word] || []) {
                if (tags.includes(tag)) {
                  score += 1;
                  why.push(`${tag} (widened from "${word}")`);
                  widened.add(`${word} -> ${tag}`);
                  break;
                }
              }
            }
          }
          if (!wanted.length && !qWords.length) score = 1;
          return { c, score, why: [...new Set(why)] };
        }).filter((row) => row.score > 0);

        scored.sort((a, b) =>
          (b.score - a.score)
          || ((b.c.prize_amount || 0) > 0) - ((a.c.prize_amount || 0) > 0)
          || (a.c.deadline || '9999').localeCompare(b.c.deadline || '9999'));
        const picked = scored.slice(0, limit).map((row) => ({ ...compact(row.c), why: row.why }));
        let widenNote = '';
        if (widened.size) {
          const LABEL = { 'ar/vr': 'AR/VR', 'music/art': 'Music/Art', 'low/no code': 'Low/No Code', 'open ended': 'Open Ended', design: 'Design', gaming: 'Gaming', video: 'video', '3d': '3D', film: 'film', blender: 'Blender' };
          const label = (t) => LABEL[t] || t;
          const pairs = [...widened].map((p) => p.split(' -> '));
          const terms = [...new Set(pairs.map((p) => label(p[0])))];
          const tags = [...new Set(pairs.flatMap((p) => p[1].split(' / ').map(label)))];
          widenNote = `The index has no ${terms.join(' or ')} tag, so this search widened to ${tags.join(', ')}. The results below carry those tags rather than an exact match.`;
        }
        ui.showResults(picked.map((r) => r.id), widenNote);

        const out = { ok: true, count: picked.length, index_size: index.competitions.length, results: picked };
        if (widenNote) out.note = `${widenNote} Say it in one sentence before the results.`;
        if (!picked.length) {
          // Never answer a search with an empty list when open deadlines exist.
          // The fallback is labelled, so the agent can say what it did.
          const nearest = [...hardFiltered]
            .filter((c) => (daysLeft(c.deadline) ?? -1) >= 0)
            .sort((a, b) => (a.deadline || '').localeCompare(b.deadline || ''))
            .slice(0, 5)
            .map((c) => ({ ...compact(c), why: ['nearest open deadline'] }));
          if (nearest.length) {
            out.results = nearest;
            out.count = nearest.length;
            out.note = 'Nothing matched that theme or wording exactly. These are the nearest open deadlines instead; say plainly that they are a fallback, not a match.';
            ui.showResults(nearest.map((r) => r.id));
          }
        }
        return out;
      },
    },
    {
      name: 'get_competition',
      purpose: 'Read every recorded fact about one competition, including its rules URL and what has not been verified.',
      effect: 'read',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      async handler({ id }) {
        const c = get(id);
        if (!c) return { ok: false, error: `No competition with id "${id}" in this index.` };
        ui.focus(id);
        return { ok: true, competition: full(c) };
      },
    },
    {
      name: 'check_fit',
      purpose: 'Score one competition against the visitor\'s stated hours, skills and the time left, with the reasons.',
      effect: 'read',
      input_schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          hours_per_week: { type: 'integer', minimum: 1, maximum: 80 },
          skills: { type: 'array', items: { type: 'string' } },
        },
        required: ['id'],
      },
      async handler(args, ctx) {
        const c = get(args.id);
        if (!c) return { ok: false, error: `No competition with id "${args.id}" in this index.` };
        const hours = args.hours_per_week || ctx.profile?.hours_per_week || null;
        const skills = (args.skills || ctx.profile?.skills || []).map((s) => String(s).toLowerCase());
        const d = daysLeft(c.deadline);
        const reasons = [];
        let score = 50;

        if (d == null) {
          reasons.push({ label: 'Deadline unknown', delta: 0, detail: 'The index has no closing date for this one, so the runway cannot be judged.' });
        } else if (d < 0) {
          score -= 45;
          reasons.push({ label: 'Closed', delta: -45, detail: `It closed ${Math.abs(d)} day${Math.abs(d) === 1 ? '' : 's'} ago.` });
        } else if (d <= 3) {
          score -= 20;
          reasons.push({ label: 'Very little runway', delta: -20, detail: `${d} day${d === 1 ? '' : 's'} left. Only worth it with something nearly finished.` });
        } else if (d <= 10) {
          score -= 5;
          reasons.push({ label: 'Short runway', delta: -5, detail: `${d} day${d === 1 ? '' : 's'} left.` });
        } else if (d >= 30) {
          score += 10;
          reasons.push({ label: 'Long runway', delta: 10, detail: `${d} days left, enough for a real build.` });
        } else {
          reasons.push({ label: 'Workable runway', delta: 0, detail: `${d} day${d === 1 ? '' : 's'} left.` });
        }

        if (hours && d != null && d > 0) {
          const available = Math.round((d / 7) * hours);
          if (available < 8) {
            score -= 15;
            reasons.push({ label: 'Hours do not fit', delta: -15, detail: `About ${available} hours available before the deadline at ${hours} h/week.` });
          } else if (available > 60) {
            score += 5;
            reasons.push({ label: 'Enough hours', delta: 5, detail: `About ${available} hours available before the deadline at ${hours} h/week.` });
          } else {
            reasons.push({ label: 'Hours roughly fit', delta: 0, detail: `About ${available} hours available at ${hours} h/week.` });
          }
        }

        if (skills.length) {
          const hay = (c.themes || []).join(' ').toLowerCase() + ' ' + c.name.toLowerCase();
          const hit = skills.filter((s) => hay.includes(s));
          if (hit.length) {
            score += Math.min(15, hit.length * 8);
            reasons.push({ label: 'Skills match', delta: Math.min(15, hit.length * 8), detail: `Matches your ${hit.join(', ')}.` });
          } else {
            score -= 5;
            reasons.push({ label: 'No skill match in the tags', delta: -5, detail: `The index tags this ${(c.themes || []).join(', ') || 'none'}, and its tag list has no ${skills.join(' or ')} terms. That is a gap in the tags, not a judgement about the work.` });
          }
        }

        if (c.registrations != null) {
          if (c.registrations > 5000) {
            score -= 10;
            reasons.push({ label: 'Crowded', delta: -10, detail: `${c.registrations.toLocaleString('en-US')} registered.` });
          } else if (c.registrations < 300) {
            score += 8;
            reasons.push({ label: 'Thin field', delta: 8, detail: `Only ${c.registrations.toLocaleString('en-US')} registered.` });
          }
        }
        if (c.invite_only) {
          score -= 25;
          reasons.push({ label: 'Invite only', delta: -25, detail: 'The listing marks this as invite only.' });
        }
        if (c.prize_amount && c.prize_currency === 'USD' && c.prize_amount >= 5000) {
          score += 8;
          reasons.push({ label: 'Real money', delta: 8, detail: `Prize pool ${money(c)}.` });
        }

        score = Math.max(0, Math.min(100, Math.round(score)));
        ui.focus(c.id);
        return {
          ok: true,
          id: c.id,
          name: c.name,
          score,
          verdict: score >= 70 ? 'strong fit' : score >= 50 ? 'worth a look' : 'probably not worth it',
          reasons,
          facts_used: { deadline: c.deadline, prize: money(c), registrations: c.registrations, themes: c.themes, hours_per_week: hours, skills },
          not_verified: full(c).not_verified,
          rules_url: c.rules_url,
          note: 'This score is a rule over the facts in the index. It is not a prediction of winning and it does not replace the rules page.',
        };
      },
    },
    {
      name: 'plan_deadlines',
      purpose: 'Turn the time left before a deadline into dated milestones.',
      effect: 'read',
      input_schema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
          hours_per_week: { type: 'integer', minimum: 1, maximum: 80 },
        },
        required: ['ids'],
      },
      async handler(args, ctx) {
        const hours = args.hours_per_week || ctx.profile?.hours_per_week || 10;
        const plans = [];
        for (const id of args.ids) {
          const c = get(id);
          if (!c) { plans.push({ id, error: 'not in this index' }); continue; }
          const d = daysLeft(c.deadline);
          if (d == null) { plans.push({ id, name: c.name, error: 'no deadline recorded' }); continue; }
          if (d < 0) { plans.push({ id, name: c.name, error: 'already closed' }); continue; }
          const end = new Date(`${c.deadline}T23:59:59`);
          const at = (fraction) => new Date(end.getTime() - d * DAY * (1 - fraction)).toISOString().slice(0, 10);
          const milestones = [
            { on: new Date().toISOString().slice(0, 10), what: 'Read the rules and confirm you are eligible', hours: 1 },
            { on: at(0.2), what: 'Decide the smallest thing that could win, and scope it', hours: 2 },
            { on: at(0.5), what: 'Working core built end to end', hours: Math.round(hours * 0.4) },
            { on: at(0.75), what: 'Polish, screenshots and the demo recording', hours: Math.round(hours * 0.3) },
            { on: at(0.92), what: 'Submit early, then keep improving until the deadline', hours: 2 },
          ];
          plans.push({ id, name: c.name, deadline: c.deadline, days_left: d, hours_per_week: hours, milestones, rules_url: c.rules_url });
        }
        return { ok: true, plans };
      },
    },
    {
      name: 'highlight_on_page',
      purpose: 'Bring the competition cards for these ids to the front of the page.',
      effect: 'read',
      input_schema: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 } },
        required: ['ids'],
      },
      async handler({ ids }) {
        const shown = ids.filter((id) => get(id));
        ui.highlight(shown);
        return { ok: true, highlighted: shown.length, ids: shown };
      },
    },
    {
      name: 'track_competition',
      purpose: 'Add a competition to the visitor\'s tracker, stored in this browser.',
      effect: 'write',
      input_schema: {
        type: 'object',
        properties: { id: { type: 'string' }, note: { type: 'string', maxLength: 240 } },
        required: ['id'],
      },
      async handler({ id, note }) {
        const c = get(id);
        if (!c) return { ok: false, error: `No competition with id "${id}".` };
        const entry = store.add({ id, name: c.name, deadline: c.deadline, url: c.url, note: note || '' });
        ui.renderTracker();
        return { ok: true, tracked: compact(c), receipt: { status: 'stored', where: 'this browser', id: entry.id } };
      },
    },
    {
      name: 'untrack_competition',
      purpose: 'Remove a competition from the visitor\'s tracker.',
      effect: 'write',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      async handler({ id }) {
        const removed = store.remove(id);
        ui.renderTracker();
        return removed
          ? { ok: true, receipt: { status: 'removed', where: 'this browser', id } }
          : { ok: false, error: 'That competition is not in the tracker.' };
      },
    },
    {
      name: 'export_calendar',
      purpose: 'Write an .ics calendar file with the deadlines of the chosen competitions.',
      effect: 'write',
      input_schema: {
        type: 'object',
        properties: { ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 } },
        required: ['ids'],
      },
      async handler({ ids }) {
        const rows = ids.map(get).filter(Boolean);
        if (!rows.length) return { ok: false, error: 'None of those ids are in the index.' };
        const stamp = new Date().toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
        const events = rows.map((c) => {
          const day = (c.deadline || '').replace(/-/g, '');
          const next = new Date(new Date(`${c.deadline}T00:00:00Z`).getTime() + DAY).toISOString().slice(0, 10).replace(/-/g, '');
          return [
            'BEGIN:VEVENT',
            `UID:${c.id}@competition-scout`,
            `DTSTAMP:${stamp}`,
            `DTSTART;VALUE=DATE:${day}`,
            `DTEND;VALUE=DATE:${next}`,
            `SUMMARY:Deadline - ${c.name.replace(/[,;]/g, ' ')}`,
            `DESCRIPTION:${(c.host + ' - ' + money(c) + ' - ' + c.url).replace(/[,;]/g, ' ')}`,
            `URL:${c.url}`,
            'END:VEVENT',
          ].join('\r\n');
        });
        const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Competition Scout//EN', 'CALSCALE:GREGORIAN', ...events, 'END:VCALENDAR'].join('\r\n');
        if (typeof document === 'undefined') {
          // Outside a browser (the test harness) return the file instead of downloading it.
          return { ok: true, file: 'competition-deadlines.ics', events: rows.length, ics, receipt: { status: 'built', where: 'returned to the caller', file: 'competition-deadlines.ics' } };
        }
        const blob = new Blob([ics], { type: 'text/calendar' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'competition-deadlines.ics';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        return { ok: true, file: 'competition-deadlines.ics', events: rows.length, receipt: { status: 'written', where: 'downloaded to your device', file: 'competition-deadlines.ics' } };
      },
    },
  ];
}
