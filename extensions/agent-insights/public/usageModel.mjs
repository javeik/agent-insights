export const ACCESS_CATEGORIES = [
	{ id: 'write', label: 'Writes files', defaultMode: 'change' },
	{ id: 'execute', label: 'Runs commands', defaultMode: 'change' },
	{ id: 'browser', label: 'Controls a browser', defaultMode: 'change' },
	{ id: 'mcp', label: 'External services (MCP)', defaultMode: 'change' },
	{ id: 'agents', label: 'Runs agents', defaultMode: 'change' },
	{ id: 'network', label: 'Web access', defaultMode: 'read' },
	{ id: 'read', label: 'Reads files', defaultMode: 'read' },
	{ id: 'interaction', label: 'Asks the user', defaultMode: 'read' },
	{ id: 'session', label: 'Session and memory', defaultMode: 'read' },
	{ id: 'other', label: 'Other tools', defaultMode: 'change' },
];

export const RESOURCE_KINDS = {
	'file-write': 'Files changed',
	'file-read': 'Files read',
	command: 'Commands',
	'path-scope': 'Paths commands could touch',
	url: 'URLs',
	'web-search': 'Web searches',
	search: 'Code searches',
	'mcp-server': 'MCP servers',
	agent: 'Agents started',
};

export const MODE_LABELS = { read: 'Read-only', change: 'Can change things' };

// GitHub bills AI credits in USD; the EUR figure is a list-price estimate, not the amount on an invoice.
export const PRICING = { usdPerAiCredit: 0.01, usdPerEur: 1.0704, rateSource: 'ECB reference rate, 16 Dec 2026' };

export function creditsToEur(credits) {
	return credits === undefined || credits === null ? undefined : (credits * PRICING.usdPerAiCredit) / PRICING.usdPerEur;
}

export function formatEur(eur, { approximate = false } = {}) {
	if (eur === undefined || eur === null || Number.isNaN(eur)) {
		return '–';
	}
	const prefix = approximate ? '≈ ' : '';
	if (eur > 0 && eur < 0.01) {
		return `${prefix}< €0.01`;
	}
	return `${prefix}€${eur.toFixed(eur >= 1000 ? 0 : 2)}`;
}

export const COST_BASIS = `$${PRICING.usdPerAiCredit} per GitHub AI credit, 1 € = ${PRICING.usdPerEur} $ (${PRICING.rateSource})`;

const CATEGORY_BY_ID = new Map(ACCESS_CATEGORIES.map((category) => [category.id, category]));

export function categoryLabel(categoryId) {
	return CATEGORY_BY_ID.get(categoryId)?.label ?? categoryId;
}
const TOOL_CATEGORIES = new Map(
	Object.entries({
		read: ['view', 'read', 'read_file', 'glob', 'grep', 'rg', 'lexical_code_search', 'semantic_search', 'list_dir', 'file_search'],
		write: ['edit', 'create', 'apply_patch', 'write', 'write_file', 'str_replace', 'insert', 'delete', 'delete_file'],
		execute: ['bash', 'read_bash', 'write_bash', 'stop_bash', 'list_bash', 'shell', 'powershell', 'read_powershell', 'write_powershell', 'stop_powershell'],
		network: ['web_fetch', 'web_search', 'fetch'],
		browser: ['openBrowserPage', 'navigatePage', 'clickElement', 'typeInPage', 'readPage', 'screenshotPage', 'runPlaywrightCode', 'hoverElement', 'dragElement', 'handleDialog'],
		agents: ['task', 'read_agent', 'write_agent', 'list_agents', 'execution_subagent'],
		interaction: ['ask_user'],
		session: [
			'sql',
			'store_memory',
			'vote_memory',
			'skill',
			'tool_search_tool',
			'report_intent',
			'session_store_sql',
			'add_artifact_or_reference',
			'remove_artifact_or_reference',
			'list_artifacts_and_references',
			'extensions_manage',
			'extensions_reload',
			'open_canvas',
			'invoke_canvas_action',
			'list_canvas_capabilities',
			'update_todo',
		],
	}).flatMap(([category, tools]) => tools.map((tool) => [tool, category])),
);
const READ_ONLY_TOOLS = new Set(['read_bash', 'list_bash', 'read_powershell', 'read_agent', 'list_agents', 'readPage', 'screenshotPage']);
const BROWSER_TOOL = /(^|-)browser_|^playwright/i;
const MAX_TEXT = 160;
const MAX_SCOPE_PATHS = 12;

export function describeToolStart(data) {
	const toolName = data.toolName ?? 'tool';
	const args = isObject(data.arguments) ? data.arguments : {};
	const resources = [];
	const add = (kind, value) => {
		if (typeof value === 'string' && value.trim()) {
			resources.push({ kind, value: clip(value.trim()) });
		}
	};
	const category = baseCategory(toolName, data.mcpServerName);
	const paths = [args.path, args.file, args.filePath, args.file_path, ...(Array.isArray(args.paths) ? args.paths : [args.paths])];
	if (category === 'read' || category === 'write') {
		for (const filePath of paths) {
			add(category === 'write' ? 'file-write' : 'file-read', filePath);
		}
	}
	if (category === 'read' && typeof args.pattern === 'string') {
		add('search', args.pattern);
	}
	if (category === 'execute') {
		add('command', data.shellToolInfo?.displayCommand ?? args.command ?? args.input);
		for (const scopePath of (data.shellToolInfo?.possiblePaths ?? []).slice(0, MAX_SCOPE_PATHS)) {
			add('path-scope', scopePath);
		}
	}
	add('url', args.url);
	if (toolName === 'web_search') {
		add('web-search', args.query);
	}
	if (category === 'agents' && toolName !== 'read_agent' && toolName !== 'list_agents') {
		add('agent', args.agent_type ?? args.name ?? args.description);
	}
	if (data.mcpServerName) {
		add('mcp-server', data.mcpServerName);
	}
	return {
		resources,
		shell: data.shellToolInfo
			? { writesFileByRedirection: data.shellToolInfo.hasWriteFileRedirection === true, possiblePathCount: data.shellToolInfo.possiblePaths?.length ?? 0 }
			: undefined,
	};
}

export function classifyCall(call) {
	const category = baseCategory(call.toolName, call.mcpServer);
	const meta = CATEGORY_BY_ID.get(category);
	if (call.fileEdits?.length || call.shell?.writesFileByRedirection) {
		return { category, mode: 'change', modeSource: 'observed' };
	}
	if (typeof call.readOnly === 'boolean') {
		return { category, mode: call.readOnly ? 'read' : 'change', modeSource: 'declared' };
	}
	if (READ_ONLY_TOOLS.has(call.toolName)) {
		return { category, mode: 'read', modeSource: 'inferred' };
	}
	return { category, mode: meta.defaultMode, modeSource: 'inferred' };
}

function baseCategory(toolName, mcpServer) {
	const known = TOOL_CATEGORIES.get(toolName);
	if (known) {
		return known;
	}
	if (BROWSER_TOOL.test(toolName)) {
		return 'browser';
	}
	return mcpServer ? 'mcp' : 'other';
}

export function callResources(call) {
	const resources = [...(call.resources ?? [])];
	for (const edit of call.fileEdits ?? []) {
		const value = clip(String(edit.path ?? ''));
		if (value && !resources.some((resource) => resource.kind === 'file-write' && resource.value === value)) {
			resources.push({ kind: 'file-write', value, editKind: edit.kind });
		}
	}
	return resources;
}

export function callOutcome(call, laneStatus) {
	if (call.end === undefined) {
		return laneStatus === 'running' ? 'running' : 'unfinished';
	}
	return call.success === false ? 'failed' : 'ok';
}

export function filterCalls(snapshot, { laneId, turn } = {}) {
	return snapshot.calls.filter((call) => (!laneId || call.laneId === laneId) && (turn === undefined || call.turn === turn));
}

export function groupByAccess(calls) {
	const groups = new Map();
	for (const call of calls) {
		const access = classifyCall(call);
		const group =
			groups.get(access.category) ??
			{ category: access.category, label: CATEGORY_BY_ID.get(access.category).label, calls: 0, changing: 0, failed: 0, tools: new Map(), resources: new Map() };
		group.calls += 1;
		group.changing += access.mode === 'change' ? 1 : 0;
		group.failed += call.success === false ? 1 : 0;
		const tool = group.tools.get(call.toolName) ?? { name: call.toolName, calls: 0, failed: 0, mode: access.mode, modeSource: access.modeSource };
		tool.calls += 1;
		tool.failed += call.success === false ? 1 : 0;
		group.tools.set(call.toolName, tool);
		for (const resource of callResources(call)) {
			const byValue = group.resources.get(resource.kind) ?? new Map();
			byValue.set(resource.value, (byValue.get(resource.value) ?? 0) + 1);
			group.resources.set(resource.kind, byValue);
		}
		groups.set(access.category, group);
	}
	const order = ACCESS_CATEGORIES.map((category) => category.id);
	return [...groups.values()]
		.sort((left, right) => order.indexOf(left.category) - order.indexOf(right.category))
		.map((group) => ({
			...group,
			tools: [...group.tools.values()].sort((left, right) => right.calls - left.calls),
			resources: [...group.resources.entries()].map(([kind, values]) => ({
				kind,
				label: RESOURCE_KINDS[kind] ?? kind,
				values: [...values.entries()].map(([value, count]) => ({ value, count })).sort((left, right) => right.count - left.count),
			})),
		}));
}

export function summarizeAgents(snapshot, calls) {
	const costs = laneCosts(snapshot);
	return snapshot.lanes
		.map((lane) => {
			const laneCalls = calls.filter((call) => call.laneId === lane.id);
			const models = new Set([lane.model, ...laneCalls.map((call) => call.model)].filter(Boolean));
			return {
				laneId: lane.id,
				name: lane.displayName,
				type: lane.type,
				status: lane.status,
				models: [...models],
				toolCalls: laneCalls.length,
				changingCalls: laneCalls.filter((call) => classifyCall(call).mode === 'change').length,
				failedCalls: laneCalls.filter((call) => call.success === false).length,
				tokens: lane.totalTokens ?? lane.usage?.totalTokens,
				tokensSource: laneTokenSource(lane),
				aiCredits: costs.get(lane.id)?.credits,
				costSource: costs.get(lane.id)?.source,
				costEur: creditsToEur(costs.get(lane.id)?.credits),
				usage: lane.usage,
			};
		});
}

export function isActiveAgent(agent) {
	return agent.toolCalls > 0 || Boolean(agent.tokens) || agent.laneId === 'main';
}

function laneTokenSource(lane) {
	if (lane.totalTokens !== undefined) {
		return 'reported';
	}
	return lane.usage?.totalTokens ? 'live' : undefined;
}

export function summarizeModels(snapshot, calls) {
	const callsByModel = new Map();
	for (const call of calls) {
		if (call.model) {
			const entry = callsByModel.get(call.model) ?? { calls: 0, agents: new Set() };
			entry.calls += 1;
			entry.agents.add(call.laneId);
			callsByModel.set(call.model, entry);
		}
	}
	const laneNames = new Map(snapshot.lanes.map((lane) => [lane.id, lane.displayName]));
	const modelIds = new Set([...snapshot.usage.models.map((model) => model.model), ...callsByModel.keys()]);
	for (const lane of snapshot.lanes) {
		if (lane.model) modelIds.add(lane.model);
	}
	return [...modelIds]
		.map((modelId) => {
			const usage = snapshot.usage.models.find((model) => model.model === modelId);
			const agents = new Set(callsByModel.get(modelId)?.agents ?? []);
			for (const lane of snapshot.lanes) {
				if (lane.model === modelId) agents.add(lane.id);
			}
			return {
				model: modelId,
				displayName: usage?.displayName ?? modelId,
				toolCalls: callsByModel.get(modelId)?.calls ?? 0,
				agents: [...agents].map((laneId) => laneNames.get(laneId) ?? laneId),
				...emptyUsage(),
				...usage,
				costEur: creditsToEur(usage?.aiCredits),
			};
		})
		.sort((left, right) => totalTokens(right) - totalTokens(left) || right.toolCalls - left.toolCalls);
}

// Prefers the runtime's per-agent accounting, then live call costs, then tokens × the model's observed credits per token.
export function laneCosts(snapshot) {
	const { agentCredits = {}, models = [], totals = {} } = snapshot.usage ?? {};
	const creditsPerToken = new Map(
		models.filter((model) => model.aiCredits && totalTokens(model)).map((model) => [model.model, model.aiCredits / totalTokens(model)]),
	);
	const costs = new Map();
	for (const lane of snapshot.lanes) {
		const reported = agentCredits[lane.id] ?? (lane.spawnCallId ? agentCredits[lane.spawnCallId] : undefined) ?? (lane.id === 'main' ? agentCredits.main : undefined);
		const live = lane.liveCredits ?? 0;
		if (reported !== undefined) {
			costs.set(lane.id, { credits: reported + live, source: 'reported' });
		} else if (live > 0 && lane.id !== 'main') {
			costs.set(lane.id, { credits: live, source: 'live' });
		} else if (lane.id !== 'main') {
			const tokens = lane.totalTokens ?? lane.usage?.totalTokens;
			const rate = creditsPerToken.get(lane.model);
			if (tokens && rate) {
				costs.set(lane.id, { credits: tokens * rate, source: 'estimated' });
			}
		}
	}
	if (!costs.has('main') && totals.aiCredits !== undefined) {
		const others = [...costs.values()].reduce((sum, cost) => sum + cost.credits, 0);
		costs.set('main', { credits: Math.max(0, totals.aiCredits - others), source: 'estimated' });
	}
	const mainLive = snapshot.lanes.find((lane) => lane.id === 'main')?.liveCredits ?? 0;
	if (!costs.has('main') && mainLive > 0) {
		costs.set('main', { credits: mainLive, source: 'live' });
	}
	return costs;
}

export function emptyUsage() {
	return { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
}

export function totalTokens(usage) {
	return (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
}

function clip(text) {
	const redacted = redactSecrets(text);
	return redacted.length > MAX_TEXT ? `${redacted.slice(0, MAX_TEXT)}…` : redacted;
}

const MASK = '•••';
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]*?(?:authorization|api[_-]?key|apikey|access[_-]?key|private[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|secret|password|passwd|passphrase|pwd|token|credentials?|signature)[A-Za-z0-9_]*`;
const SECRET_PATTERNS = [
	[/\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{30,})\b/g, MASK],
	[/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, MASK],
	[/\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g, MASK],
	[/(hooks\.slack\.com\/services\/)[A-Za-z0-9/]+/g, `$1${MASK}`],
	[/\b((?:my |the )?(?:password|passphrase|passcode|pin|token|secret|api key)\s+(?:is|was)\s+)["']?[^\s"',.;]+/gi, `$1${MASK}`],
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, MASK],
	// scheme://user:password@host and scheme://token@host
	[/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@"'\\]+@/gi, `$1${MASK}@`],
	[/\b((?:set-)?cookie\s*:\s*)[^\n\r"\\]+/gi, `$1${MASK}`],
	[new RegExp(String.raw`(?<![A-Za-z0-9])(${SECRET_NAME}\\?["']?\s*[:=]\s*\\?["']?)(?:(?:bearer|basic|token)\s+)?[^\s"'\\&,;}\]]+`, 'gi'), `$1${MASK}`],
	[new RegExp(String.raw`(?<![A-Za-z0-9-])(--?${SECRET_NAME}(?:\s+|=))(?!-)[^\s"'\\]+`, 'gi'), `$1${MASK}`],
	[/((?:^|\s)(?:-u|--user)\s+["']?[^\s:"']+:)[^\s"']+/g, `$1${MASK}`],
	[/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
];

// Values shown in the canvas come from tool arguments, which can carry credentials.
export function redactSecrets(text) {
	if (typeof text !== 'string') {
		return text;
	}
	return SECRET_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

export function redactValue(value) {
	if (typeof value === 'string') {
		return redactSecrets(value);
	}
	if (Array.isArray(value)) {
		return value.map(redactValue);
	}
	if (isObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, new RegExp(`^${SECRET_NAME}$`, 'i').test(key) ? MASK : redactValue(entry)]));
	}
	return value;
}

function isObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}
