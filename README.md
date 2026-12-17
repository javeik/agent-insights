# agent-insights

A Copilot plugin with three canvases for seeing how custom agents are wired, how they behave while running tasks, and what they touch.

| Canvas | Shows | Actions |
| --- | --- | --- |
| `agent-insights-map` (Agent Map) | **Map:** agents in `.github/agents/*.agent.md` and skills in `.github/skills/*/SKILL.md`, with links for `agents:` declarations, `handoffs:`, agent names mentioned in instructions, skill references and skill-to-skill links. Agents marked `MANDATORY` are highlighted. **Skill health:** which skills are used, which are out of date, and which skills might be missing, from the last 90 days of this repository's sessions (see below). | `refresh`, `select_node { name }`, `get_skill_health`, `refresh_skill_health`, `select_skill { name }`, `get_skill_candidate_evidence { id }` |
| `agent-insights-timeline` (Agent Timeline) | Opens as a **mind map**: a card per agent, linked from the agent that started it, showing status, type, model, start and end times, duration, calls, failures, tokens, skills and an activity strip. Click a card for full details, its tool calls and "Show in timeline". The **Timeline** view shows one swimlane per agent: tool calls (green ok, red failed, blue running, purple started a subagent), skills, user turns and spawn links. Loads the session history, then updates live. | `get_summary`, `select_agent { name }`, `refresh` |
| `agent-insights-usage` (Tools & Usage) | Tool calls grouped by access (writes files, runs commands, controls a browser, MCP, agents, web, reads files…) with read-only versus can-change counts and the files, commands, URLs and paths each group touched; token usage and requests per model; per-agent tokens; permission decisions; and a filterable access log. | `get_tool_access { agent? }`, `get_usage`, `select_agent { name }`, `refresh` |

All canvases work in any repository; the map defaults to the session's working directory (`{ "workspacePath": "/abs/path" }` overrides it). The timeline and usage views fit narrow split-screen panes: the mind map stacks into an indented tree, the timeline keeps agent names and the time axis pinned, and details open as a bottom sheet.

### Skill health

The Skill health tab reads the last 90 days of Copilot sessions on this machine whose working folder is inside the repository, and the repository's skills, agents, instructions and git history. It starts the first time you open the tab, takes a few seconds, and is cached in memory for 10 minutes (**Re-analyse** runs it again).

- **Hits:** sessions per skill, counting both invocations and `SKILL.md` reads (subagents usually read skills rather than invoke them), a weekly trend, main-agent versus subagent use, and skills that are usually loaded together.
- **Unused:** skills not used in the period, used in fewer than 3 sessions, only used by subagents, or not used since their last edit.
- **Out of date:** broken links, root-relative paths that no longer exist, references to removed skills or agents, `pnpm` scripts that no longer exist, hook names (`useX`) no longer in the code, and commits that changed referenced code after the skill was last edited. Usage signals appear here too: tool failures right after the skill loads, your next message reading like a correction (simple English keywords), re-reading it in the same task, and its commands running without it being loaded. Signals are hints, not verdicts.
- **Dead references:** skill names that past sessions used, or that files still mention, but that no longer exist.
- **Candidates:** recurring work no skill covers: repeated commands, commands run without the skill that explains them, commands that fail and are then fixed, folders edited with no skill loaded, instructions you repeat, questions the agent keeps asking, and repeated lookups. Commands already explained in `AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md` / `.github/instructions/` are left out.

Skill nodes on the map get a health colour once the analysis has run, and mind-map cards in the Agent Timeline show a warning when an agent used a flagged skill.

**Drafting a missing skill:** open a candidate, review its masked examples and choose **Share with agent**. Only then can the agent read them (`get_skill_candidate_evidence`); ask it to draft the skill and it creates an uncommitted `.github/skills/<name>/SKILL.md` for you to review. **Stop sharing** withdraws access again. Sharing lasts until the canvas closes.

### How access is decided

Each tool call gets a category from its tool name or MCP server, and a mode:

- **declared**: the tool reported itself as read-only or not;
- **observed**: the call edited files or wrote through shell redirection;
- **inferred**: the default for the tool's category (unknown tools count as able to change things).

Shell calls also list the paths the runtime reported they could touch.

### Estimated cost

Costs are shown in euros next to token figures on the mind-map cards, agent details, model cards, the agents table and the overview. They are list-price estimates: the session reports usage in GitHub AI credits (nano-AI units), converted at $0.01 per AI credit and 1 € = 1.0704 $ (ECB reference rate, 16 Dec 2026). Your actual bill depends on the credits included in your Copilot plan. Change `PRICING` in `public/usageModel.mjs` to update the rate.

Per-agent cost comes from the session's usage accounting when available, then from live model calls, and otherwise is estimated from the agent's tokens and the model's observed cost per token (shown with `≈`). The main agent's estimate is the session total minus its subagents.

### Where token figures come from

Per-model totals come from the session's usage checkpoints, plus live model calls since the last checkpoint. Subagent totals come from their completion events. Live per-model-call figures are not stored in session history, so a main-agent token figure appears only for activity seen while the canvas was open (marked `*`).

## Privacy

Nothing is persisted. Session data is held in memory by the extension process, sent only to the canvas page over `127.0.0.1` with `Cache-Control: no-store`, and dropped when the canvas closes. There is no export, no file writing and no browser storage. The plugin makes no network requests; Skill health runs read-only local `git` commands (`log`, `ls-files`, `rev-parse`) in the repository.

Skill health reads your past sessions for the same repository on this machine. Their details stay in the canvas unless you share a candidate with the agent. Sharing applies to one analysis: re-analysing gives candidates new ids and clears all sharing. The analysis itself is held in memory until the last canvas using it closes.

The share gate controls what the plugin hands to the agent. The canvas page's own data is protected only by its unguessable local URL, which the agent sees when it opens the canvas, so an agent with a shell could fetch it directly. That gives it no more than it could already read from the session files on disk.

Tokens, bearer headers, `password=`/`token=`-style values, URL credentials, private keys and common API-key formats are masked with `•••` before anything is kept or shown. Action results are saved in the chat history and sent to the model, so they contain only counts and names of tools, agents, skills and models, never commands, paths, URLs or message text. The one exception is `get_skill_candidate_evidence`, which returns a candidate's masked examples only after you choose **Share with agent** for it.

## Install

- **VS Code:** Agent Customizations → Plugins → install from a Git repository (`https://github.com/javeik/agent-insights`) or a local folder that contains `.plugin/plugin.json`.
- After updating, reinstall or update the plugin so the installed copy picks up the changes.

Then ask the agent to "open the agent map", "open the agent timeline" or "open tools and usage".

## Develop

```sh
cd extensions/agent-insights
node --test 'test/*.test.mjs'
```

The extension starts on first use (`extension.json`). Canvas pages are served from `127.0.0.1` on an ephemeral port behind an unguessable per-panel path and update over server-sent events.
