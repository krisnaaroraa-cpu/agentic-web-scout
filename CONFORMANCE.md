# Conformance notes

Against the *Minimum Viable Specification for a Worldwide Agentic Web*, MVP Profile 0.3 (18 November 2026), from `github.com/cognizant-ai-labs/agentic-web`.

| Spec requirement | Where it lives | Note |
| --- | --- | --- |
| §2 Common multi-agent representation; JSON is a valid HOCON serialization | `networks/competition_scout.network.json` | Resolved data only: no includes, no environment substitution, no local paths. |
| §2.1 identity, front agent, per-agent description, instructions, invocation schemas | same | `metadata.front_man = "scout"`; every agent has `function.description` and `function.parameters`. |
| §2.1 private context rules | `metadata.sly_data` on the peer network; `_peerProfile()` in the runtime | Deny by default; only fields with `allow: true` cross a site boundary. |
| §2.2 portable data profile | the network file | Contains no code. The runtime executes no publisher-supplied JavaScript. |
| §3.1 parse and validate before any model call | `AgentRuntime.validateNetwork` | Rejects a missing name, duplicate agents, a front agent that is not in the network, dangling tool references, non-object schemas, and required fields with no property description. |
| §3.1 run the loop: streaming, tool calls, delegation, error propagation, bounded history | `AgentRuntime._runAgent` | Streaming tokens when a model streams; tool calls and delegation; tool errors are returned to the agent instead of thrown; last 10 visitor turns carried. |
| §3.1 local site actions with schema, effect, handler, confirmation | `assets/actions.js`, `_dispatch` | Arguments validated against the published schema; `write` effects need visitor confirmation and return a receipt. |
| §3.1 accurate outcomes | `_dispatch`, `export_calendar`, `track_competition` | A failed write is reported as `outcome: "unknown"` and is not retried by the runtime. |
| §3.1 bound execution | `DEFAULT_LIMITS` | 8 steps, 24 agent calls, 6 remote calls, depth 3, 150 s. |
| §3.2 peer protocol: URL ends in the network name, manifest from the site base, exact name match, fetch `hocon`, validate, run locally on the caller's router | `resolveNetworkUrl`, `loadNetworkFromUrl`, `_runPeer` | No fuzzy matching; a missing name fails with the published list. |
| §3.2 consent before third-party contact | `_askConsent` + the consent dialog | Names the origin and the purpose; remembered per origin for the session only; "just once" is honoured as one grant. |
| §3.2 router inheritance; peer never gets the key | `_runPeer` | The peer runs in the caller's runtime with the caller's router; the key is used only in the request to the router. |
| §3.3 minimum public files, CORS | `agent-manifest.json`, the network file, `links.json` | GitHub Pages serves all of them with `access-control-allow-origin: *` (checked live). |
| §4 pluggable inference, BYOK, credential handling, deletion | `assets/llm.js`, AI settings | Key in origin-scoped localStorage, sent only to the chosen router, with a "forget my key" control. |
| §4 default inference path | `assets/planner.js` | A browser-local planner runs the published network with no key. It is not a model and is labelled as such. |
| §5 untrusted peer instructions, fail closed | `_runPeer`, `validateNetwork` | A peer definition is validated before execution and treated as untrusted text; every failure is visible in the execution panel. |
| §5 observable execution | the Execution panel | Shows router, agent calls, tool calls with arguments, consent decisions, receipts and errors, without secrets. |
| §6 interoperability checks | the Conformance panel on the page | Ten checks run in the browser against the live files. |

## Not implemented, on purpose

- **Coded-tool bundles.** The optional mechanism for publisher-supplied JavaScript. This site needs none, and not shipping it removes the whole class of risk.
- **Cross-site action transport.** Out of the minimum profile; the site's actions stay on this origin.
- **A2A agent card and `.well-known/nsdeploy/` discovery.** Both are optional. The manifest is the index.
- **Publisher-funded inference.** The site has no server and no budget; it offers a browser-local planner and BYOK instead.

## Peer demo

`peer/` is a second agent site with one network (`deadline_keeper`) and no capabilities of its own. Paste its network URL into AI settings to see the consent prompt, the cross-origin manifest fetch and the peer running on your router. When it is served from the same origin as the main site, CORS is not exercised; serve it from another host (or a CDN mirror of this repo) to exercise that path too.

## Invariant: no number on this page comes from model prose

Every figure a visitor sees - fit score, verdict, days left, prize, registration count, plan milestones - is computed in an action handler from the published index fields (`data/competitions.json`) or from the visitor's own profile. A model sentence never becomes a number on a card.

Why it is written down: a rate-limited or truncated model reply is indistinguishable from a confident one, and a made-up score or deadline looks exactly like a real one on screen. If a change ever parses a figure out of model output, that change breaks this product whatever else it improves. When a tool call fails, the answer must say the assessment could not be made - never estimate it.
