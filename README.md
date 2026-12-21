# Competition Scout

An open agentic website, built for the [Cognizant Open Agentic Web Challenge](https://cognizant-agenticweb.devpost.com/).

**Live:** https://krisnaaroraa-cpu.github.io/agentic-web-scout/

It does one job: find competitions that are actually open, check whether one is worth a week of your time, plan the deadline, and put it on your calendar. The agents run in your browser, on your model. The site never pays for inference and never sees your key.

## What is here

| File | What it is |
| --- | --- |
| `agent-manifest.json` | The site manifest: network name, front agent, definition path, default router, peer policy, and the catalog of site actions with their JSON Schemas. |
| `networks/competition_scout.network.json` | The resolved, data-only agent network in the Neuro SAN model: four agents, their instructions, invocation schemas and the capabilities each may call. |
| `links.json` | The publisher's peer-network link map. |
| `assets/runtime.js` | The browser runtime: fetch, validate, run the graph, dispatch actions, ask for consent, bound execution. |
| `assets/actions.js` | The site actions this website owns: search, read, score, plan, highlight, track, export. |
| `assets/planner.js` | The default router: a deterministic in-browser planner, so the network runs with no model and no key. |
| `assets/llm.js` | The OpenAI-compatible client used when a visitor selects a real model. |
| `assets/app.js`, `index.html`, `assets/styles.css` | The interface. |
| `peer/` | A second, independent agent site used to demonstrate loading a named network from another origin. |
| `data/competitions.json` | The published index: 53 open hackathons from Devpost, read 21 Dec 2026. |
| `test/run.mjs` | Runs the published network outside the browser, with the same runtime and the same actions. |

## Run it locally

```bash
python3 -m http.server 8080     # any static server; the files are static
npm test                        # runs the network end to end, no browser needed
```

## The network

`scout` is the front agent. It routes to:

- **finder** searches the index (`search_competitions`) and returns what fits, with the reason each one matched.
- **auditor** reads one competition (`get_competition`) and scores it against your hours and skills (`check_fit`), then says plainly what is *not* verified: eligibility, team size, submission rules, payout terms. It always hands you the rules URL.
- **planner** turns the time left into dated milestones (`plan_deadlines`), moves the matching cards on the page (`highlight_on_page`), and, only after you confirm, writes to your tracker (`track_competition`) or a calendar file (`export_calendar`).

## Models

- **Default: the demo planner.** No key, no network calls, instant. It routes through the same agents and calls the same actions; it just is not a language model.
- **Any OpenAI-compatible router.** Open *AI settings*, enter a base URL, a model and a key. The key stays in this browser's localStorage and is sent only to that router. A free public endpoint is prefillable, but it rate limits hard (about one reply per 45 seconds), so a real key or a local Ollama is a better demo.

## Privacy and safety choices

- The visitor's key never enters a URL, a prompt, a trace, an action argument or a request to another site.
- Private context is deny-by-default across sites. The peer network receives the request text and nothing else, because no field is allow-listed for it.
- Every write is confirmed in the interface first, and returns a receipt with a request id. A write that fails is reported as an unknown outcome, not as success, and is never retried automatically.
- Execution is bounded: 8 model turns per agent, 24 agent calls, 6 remote calls, depth 3, 150 seconds wall clock.
- The network definition is data. This runtime executes no publisher-supplied JavaScript.

## About the index

The competition data is a snapshot of Devpost's public open-hackathon index, read on 21 December 2026. Deadlines, prizes, currencies and registration counts are as Devpost published them. **Rules and eligibility are not parsed.** The agents are instructed never to invent them, and the auditor lists what is unverified on every answer. Always open the rules page before starting.

## Peer demo in one minute

1. Open **AI settings** and paste a peer network URL into the last field:
   `https://cdn.jsdelivr.net/gh/krisnaaroraa-cpu/agentic-web-scout@main/peer/deadline_keeper`
   (that is a CDN mirror of `peer/` in this repo, so it is a genuinely different origin from the site).
2. Save, then ask: *"Use the peer deadline keeper: checkpoints to 2027-01-11"*.
3. The site names the origin and asks for your consent. Allow it. The peer's manifest and network are fetched
   cross-origin, validated, and run in this tab on your router. Your key is never sent to that origin.

## Licence

MIT.
