import {
	bindRefresh,
	connect,
	createDetailsPanel,
	element,
	factList,
	formatClock,
	formatDuration,
	formatNumber,
	pluralize,
	preserveFocus,
	setLive,
	turnOptions,
} from './shared.js';
import {
	ACCESS_CATEGORIES,
	callOutcome,
	callResources,
	categoryLabel,
	classifyCall,
	COST_BASIS,
	creditsToEur,
	filterCalls,
	formatEur,
	groupByAccess,
	isActiveAgent,
	MODE_LABELS,
	RESOURCE_KINDS,
	summarizeAgents,
	summarizeModels,
} from './usageModel.mjs';

const LOG_PAGE_SIZE = 200;
const CARD_TARGETS = 3;
const STATUS_INTERVAL_MS = 5_000;
const DECIDED_BY = {
	assisted_approval: 'Auto-approval',
	human_response: 'You',
	host_policy: 'Policy',
	unattended_fallback: 'Unattended fallback',
	authorization_carry_forward: 'Earlier approval',
};

const state = { data: undefined, agent: '', turn: 'all', logLimit: LOG_PAGE_SIZE, logCategory: '', logMode: '', logSearch: '', selected: undefined, focusDetails: false, statusAt: 0, forceStatus: true };
const ui = {
	live: document.getElementById('live'),
	status: document.getElementById('status'),
	refresh: document.getElementById('refresh'),
	agent: document.getElementById('agent'),
	turn: document.getElementById('turn'),
	totals: document.getElementById('totals'),
	accessBar: document.getElementById('access-bar'),
	accessGroups: document.getElementById('access-groups'),
	modelCards: document.getElementById('model-cards'),
	agentTable: document.getElementById('agent-table'),
	permissionList: document.getElementById('permission-list'),
	logCategory: document.getElementById('log-category'),
	logMode: document.getElementById('log-mode'),
	logSearch: document.getElementById('log-search'),
	logTable: document.getElementById('log-table'),
	logMore: document.getElementById('log-more'),
};
const details = createDetailsPanel({
	panel: document.getElementById('details-panel'),
	body: document.getElementById('details'),
	heading: document.getElementById('details-heading'),
	closeButton: document.getElementById('details-close'),
	emptyText: 'Select an access group, model or log entry.',
	onClose: () => {
		state.selected = undefined;
		render();
	},
});

document.getElementById('cost-basis').textContent = COST_BASIS;
ui.logCategory.replaceChildren(
	element('option', { value: '', text: 'Any' }),
	...ACCESS_CATEGORIES.map((category) => element('option', { value: category.id, text: category.label })),
);
ui.agent.addEventListener('change', () => setAgent(ui.agent.value));
ui.turn.addEventListener('change', () => {
	state.turn = ui.turn.value;
	state.logLimit = LOG_PAGE_SIZE;
	state.forceStatus = true;
	render();
});
ui.logCategory.addEventListener('change', () => {
	state.logCategory = ui.logCategory.value;
	render();
});
ui.logMode.addEventListener('change', () => {
	state.logMode = ui.logMode.value;
	render();
});
ui.logSearch.addEventListener('input', () => {
	state.logSearch = ui.logSearch.value.trim().toLowerCase();
	render();
});
ui.logMore.addEventListener('click', () => {
	state.logLimit += LOG_PAGE_SIZE;
	render();
});
bindRefresh(ui.refresh, ui.status);

connect({
	onData(data) {
		state.data = data;
		render();
	},
	onSelect(message) {
		if (state.data?.lanes.some((lane) => lane.id === message.laneId)) {
			setAgent(message.laneId);
		}
	},
	onConnectionChange(connected, reason) {
		if (!connected && reason) {
			ui.status.textContent = reason;
		}
	},
});

function setAgent(laneId) {
	state.agent = laneId;
	state.logLimit = LOG_PAGE_SIZE;
	state.forceStatus = true;
	render();
}

function render() {
	if (state.data) {
		preserveFocus(renderView);
	}
}

function renderView() {
	const { data } = state;
	renderFilters(data);
	const turn = selectedTurn(data);
	const calls = filterCalls(data, { laneId: state.agent || undefined, turn });
	const turnCalls = filterCalls(data, { turn });

	setLive(ui.live, data.lanes.some((lane) => lane.status === 'running'));
	announce(data.error ?? `${pluralize(calls.length, 'tool call')}${state.agent ? ` by ${laneName(state.agent)}` : ''}`);
	renderTotals(data, calls);
	renderAccess(calls);
	renderModels(data, calls);
	renderAgents(data, turnCalls);
	renderPermissions(data);
	renderLog(data, calls);
	renderDetails(data, calls);
}

// The status line is a live region, so streaming updates are throttled to avoid constant announcements.
function announce(text) {
	const now = Date.now();
	if (text === ui.status.textContent || (!state.forceStatus && now - state.statusAt < STATUS_INTERVAL_MS)) {
		return;
	}
	state.forceStatus = false;
	state.statusAt = now;
	ui.status.textContent = text;
}

function renderFilters(data) {
	ui.agent.replaceChildren(
		element('option', { value: '', text: 'All agents' }),
		...data.lanes.map((lane) => element('option', { value: lane.id, text: `${'  '.repeat(Math.min(lane.depth, 3))}${lane.displayName}` })),
	);
	if (state.agent && !data.lanes.some((lane) => lane.id === state.agent)) {
		state.agent = '';
	}
	ui.agent.value = state.agent;
	ui.turn.replaceChildren(
		element('option', { value: 'all', text: 'All turns' }),
		element('option', { value: 'latest', text: 'Latest turn' }),
		...turnOptions(data.turns),
	);
	if (!['all', 'latest'].includes(state.turn) && !data.turns.some((turn) => String(turn.index) === state.turn)) {
		state.turn = 'all';
	}
	ui.turn.value = state.turn;
}

function selectedTurn(data) {
	if (state.turn === 'all') {
		return undefined;
	}
	return state.turn === 'latest' ? data.turns.length || undefined : Number(state.turn);
}

function renderTotals(data, calls) {
	const { totals } = data.usage;
	const models = summarizeModels(data, calls);
	const sum = (key) => models.reduce((total, model) => total + (model[key] ?? 0), 0);
	const changing = calls.filter((call) => classifyCall(call).mode === 'change').length;
	const failed = calls.filter((call) => call.success === false).length;
	const premium = totals.premiumRequests ?? (models.some((model) => model.premiumCost) ? sum('premiumCost') : undefined);
	const metric = (value, label, variant) => element('li', { class: `metric${variant ? ` ${variant}` : ''}` }, [element('span', { class: 'value', text: value }), element('span', { class: 'label', text: label })]);
	const metrics = [
		metric(formatNumber(calls.length), 'tool calls'),
		metric(formatNumber(changing), 'could change things', changing ? 'warn' : undefined),
		metric(formatNumber(failed), 'failed', failed ? 'alert' : undefined),
		metric(formatNumber(models.length), models.length === 1 ? 'model' : 'models'),
		metric(formatNumber(sum('inputTokens')), 'input tokens (session)'),
		metric(formatNumber(sum('outputTokens')), 'output tokens (session)'),
		metric(formatNumber(sum('cacheReadTokens')), 'cached input (session)'),
		premium !== undefined ? metric(formatNumber(premium), 'premium requests (session)') : undefined,
		totals.aiCredits !== undefined ? metric(formatEur(creditsToEur(totals.aiCredits), { approximate: true }), `est. cost (session) · ${formatNumber(Math.round(totals.aiCredits))} AI credits`) : undefined,
		totals.linesAdded !== undefined ? metric(`+${formatNumber(totals.linesAdded)} / −${formatNumber(totals.linesRemoved ?? 0)}`, 'lines changed (session)') : undefined,
		totals.apiDurationMs !== undefined ? metric(formatDuration(totals.apiDurationMs), 'model time (session)') : undefined,
	];
	ui.totals.replaceChildren(...metrics.filter(Boolean));
}

function renderAccess(calls) {
	const groups = groupByAccess(calls);
	const total = calls.length || 1;
	ui.accessBar.setAttribute('aria-label', groups.map((group) => `${group.label}: ${group.calls}`).join(', ') || 'No tool calls');
	ui.accessBar.replaceChildren(
		...groups.map((group) => {
			const segment = element('span', { class: `cat-${group.category}`, title: `${group.label}: ${group.calls}` });
			segment.style.width = `${(group.calls / total) * 100}%`;
			return segment;
		}),
	);
	if (groups.length === 0) {
		ui.accessGroups.replaceChildren(element('p', { class: 'muted', text: 'No tool calls for this selection.' }));
		return;
	}
	ui.accessGroups.replaceChildren(...groups.map(accessCard));
}

function accessCard(group) {
	const readCalls = group.calls - group.changing;
	const modeBar = element('div', { class: 'mode-bar', 'aria-hidden': 'true' }, [element('span', { class: 'change' }), element('span', { class: 'read' })]);
	modeBar.children[0].style.width = `${(group.changing / group.calls) * 100}%`;
	modeBar.children[1].style.width = `${(readCalls / group.calls) * 100}%`;
	const targets = group.resources.filter((resource) => resource.kind !== 'path-scope');
	const scope = group.resources.find((resource) => resource.kind === 'path-scope');
	return element('article', { class: `card cat-${group.category}` }, [
		element('div', { class: 'card-head' }, [element('h3', { text: group.label }), element('span', { class: 'count', text: formatNumber(group.calls) })]),
		element('p', {
			class: 'card-sub',
			text: [`${group.changing} could change things`, `${readCalls} read-only`, group.failed ? `${group.failed} failed` : undefined].filter(Boolean).join(' · '),
		}),
		modeBar,
		element(
			'ul',
			{ class: 'tool-chips', 'aria-label': 'Tools' },
			group.tools.slice(0, 8).map((tool) =>
				element('li', { class: `tool-chip ${tool.mode}`, title: `${tool.name}: ${MODE_LABELS[tool.mode]} (${tool.modeSource})` }, [tool.name, element('span', { class: 'times', text: ` ×${tool.calls}` })]),
			),
		),
		targets.length || scope
			? element(
					'dl',
					{ class: 'targets' },
					[
						...targets.flatMap((resource) => [
							element('dt', { text: `${resource.label} (${resource.values.length})` }),
							...resource.values.slice(0, CARD_TARGETS).map((entry) => element('dd', { title: entry.value, text: shorten(entry.value) })),
						]),
						scope ? element('dt', { text: `Commands could touch ${pluralize(scope.values.length, 'path')}` }) : undefined,
					],
				)
			: undefined,
		element('div', { class: 'card-actions' }, [
			element('button', {
				type: 'button',
				class: 'link-button',
				dataset: { key: `category:${group.category}` },
				text: 'All tools and targets',
				onclick: () => select({ type: 'category', id: group.category }),
			}),
		]),
	]);
}

function renderModels(data, calls) {
	const models = summarizeModels(data, calls);
	if (models.length === 0) {
		ui.modelCards.replaceChildren(element('p', { class: 'muted', text: 'No model activity yet.' }));
		return;
	}
	ui.modelCards.replaceChildren(...models.map(modelCard));
}

function modelCard(model) {
	const cached = model.cacheReadTokens ?? 0;
	const freshInput = Math.max(0, (model.inputTokens ?? 0) - cached);
	const output = model.outputTokens ?? 0;
	const total = cached + freshInput + output;
	const bar = element('div', { class: 'token-bar', role: 'img', 'aria-label': `${formatNumber(cached)} cached input, ${formatNumber(freshInput)} new input, ${formatNumber(output)} output tokens` }, [
		element('span', { class: 'cached' }),
		element('span', { class: 'input' }),
		element('span', { class: 'output' }),
	]);
	[cached, freshInput, output].forEach((value, index) => {
		bar.children[index].style.width = `${total ? (value / total) * 100 : 0}%`;
	});
	const facts = [
		model.requests ? pluralize(model.requests, 'request') : undefined,
		pluralize(model.toolCalls, 'tool call'),
		model.premiumCost ? `${formatNumber(model.premiumCost)} premium` : undefined,
		model.aiCredits !== undefined ? `${formatNumber(Math.round(model.aiCredits))} AI credits` : undefined,
		model.reasoningTokens ? `${formatNumber(model.reasoningTokens)} reasoning tokens` : undefined,
	].filter(Boolean);
	return element('article', { class: 'card' }, [
		element('div', { class: 'card-head' }, [
			element('h3', { title: model.model, text: model.displayName }),
			element('span', { class: 'count' }, [
				element('span', { title: 'Input + output tokens', text: total ? `${formatNumber((model.inputTokens ?? 0) + output)} tokens` : '–' }),
				model.costEur !== undefined ? element('span', { class: 'cost', title: `Estimated: ${COST_BASIS}`, text: formatEur(model.costEur, { approximate: true }) }) : undefined,
			]),
		]),
		element('p', { class: 'card-sub', text: facts.join(' · ') }),
		total
			? bar
			: element('p', { class: 'card-sub', text: 'No token figures yet: they arrive with usage checkpoints or live model calls.' }),
		total
			? element('ul', { class: 'token-legend' }, [
					element('li', {}, [element('i', { class: 'cached' }), `cached ${formatNumber(cached)}`]),
					element('li', {}, [element('i', { class: 'input' }), `input ${formatNumber(freshInput)}`]),
					element('li', {}, [element('i', { class: 'output' }), `output ${formatNumber(output)}`]),
				])
			: undefined,
		model.agents.length
			? element('ul', { class: 'tool-chips', 'aria-label': 'Agents' }, countNames(model.agents).map(([name, count]) => element('li', { class: 'tool-chip' }, [name, count > 1 ? element('span', { class: 'times', text: ` ×${count}` }) : undefined])))
			: undefined,
	]);
}

function countNames(names) {
	const counts = new Map();
	for (const name of names) {
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return [...counts.entries()];
}

function renderAgents(data, calls) {
	const agents = summarizeAgents(data, calls).filter(isActiveAgent);
	ui.agentTable.replaceChildren(
		element('caption', { class: 'visually-hidden', text: 'Agents' }),
		element('thead', {}, [
			element('tr', {}, [
				element('th', { scope: 'col', text: 'Agent' }),
				element('th', { scope: 'col', class: 'col-optional', text: 'Models' }),
				element('th', { scope: 'col', class: 'num', text: 'Calls' }),
				element('th', { scope: 'col', class: 'num', text: 'Changing' }),
				element('th', { scope: 'col', class: 'num', text: 'Failed' }),
				element('th', { scope: 'col', class: 'num', text: 'Tokens' }),
				element('th', { scope: 'col', class: 'num', title: COST_BASIS, text: 'Est. cost' }),
			]),
		]),
		element(
			'tbody',
			{},
			agents.map((agent) =>
				element('tr', {}, [
					element('td', {}, [
						element('span', { class: `status-dot ${agent.status}`, 'aria-hidden': 'true' }),
						' ',
						element('button', {
							type: 'button',
							class: 'link-button',
							dataset: { key: `agent:${agent.laneId}` },
							'aria-pressed': String(agent.laneId === state.agent),
							title: agent.laneId === state.agent ? 'Show all agents' : `Show only ${agent.name}`,
							text: agent.name,
							onclick: () => setAgent(agent.laneId === state.agent ? '' : agent.laneId),
						}),
					]),
					element('td', { class: 'col-optional', text: agent.models.join(', ') || '–' }),
					element('td', { class: 'num', text: formatNumber(agent.toolCalls) }),
					element('td', { class: 'num', text: formatNumber(agent.changingCalls) }),
					element('td', { class: 'num', text: formatNumber(agent.failedCalls) }),
					element('td', { class: 'num', title: agent.tokensSource === 'live' ? 'Counted live since this view opened' : undefined, text: agentTokensText(agent) }),
					element('td', { class: 'num', title: costTitle(agent.costSource), text: formatEur(agent.costEur, { approximate: agent.costSource !== 'reported' }) }),
				]),
			),
		),
	);
}

function renderPermissions(data) {
	const permissions = data.usage.permissions.filter((permission) => !state.agent || permission.laneId === state.agent);
	if (permissions.length === 0) {
		ui.permissionList.replaceChildren(
			element('p', { class: 'muted', text: 'No permission prompts recorded. Tools ran under existing approvals, or the session did not ask.' }),
		);
		return;
	}
	ui.permissionList.replaceChildren(
		element('div', { class: 'table-scroll' }, [
			element('table', {}, [
				element('caption', { class: 'visually-hidden', text: 'Permission decisions' }),
				element('thead', {}, [
					element('tr', {}, ['Time', 'Agent', 'Kind', 'Target', 'Result', 'Decided by'].map((heading, index) => element('th', { scope: 'col', class: index === 1 || index === 5 ? 'col-optional' : undefined, text: heading }))),
				]),
				element(
					'tbody',
					{},
					permissions.map((permission) =>
						element('tr', {}, [
							element('td', { text: formatClock(permission.time) }),
							element('td', { class: 'col-optional', text: laneName(permission.laneId) }),
							element('td', { text: permission.kind }),
							element('td', { class: 'target', title: permission.target, text: shorten(permission.target) }),
							element('td', { text: permission.result ?? 'pending' }),
							element('td', { class: 'col-optional', text: DECIDED_BY[permission.decisionSource] ?? permission.decisionSource ?? '–' }),
						]),
					),
				),
			]),
		]),
	);
}

function renderLog(data, calls) {
	const lanes = new Map(data.lanes.map((lane) => [lane.id, lane]));
	const rows = calls
		.map((call) => ({ call, access: classifyCall(call), targets: callResources(call).filter((resource) => resource.kind !== 'path-scope') }))
		.filter(({ access }) => !state.logCategory || access.category === state.logCategory)
		.filter(({ access }) => !state.logMode || access.mode === state.logMode)
		.filter(({ call, targets }) => {
			if (!state.logSearch) return true;
			const haystack = [call.toolName, call.title, lanes.get(call.laneId)?.displayName, call.mcpServer, ...targets.map((target) => target.value)].join(' ').toLowerCase();
			return haystack.includes(state.logSearch);
		})
		.reverse();
	const visible = rows.slice(0, state.logLimit);
	ui.logMore.hidden = rows.length <= visible.length;
	ui.logMore.textContent = `Show more (${rows.length - visible.length} older)`;
	ui.logTable.replaceChildren(
		element('caption', { class: 'visually-hidden', text: `Access log, ${pluralize(rows.length, 'entry', 'entries')}, newest first` }),
		element('thead', {}, [
			element('tr', {}, [
				element('th', { scope: 'col', text: 'Time' }),
				element('th', { scope: 'col', class: 'col-optional', text: 'Agent' }),
				element('th', { scope: 'col', text: 'Tool' }),
				element('th', { scope: 'col', text: 'Access' }),
				element('th', { scope: 'col', text: 'Target' }),
				element('th', { scope: 'col', class: 'col-optional', text: 'Result' }),
			]),
		]),
		element(
			'tbody',
			{},
			visible.map(({ call, access, targets }) => {
				const outcome = callOutcome(call, lanes.get(call.laneId)?.status);
				const target = targets[0]?.value ?? '';
				return element('tr', { class: outcome === 'failed' ? 'failed' : undefined }, [
					element('td', {}, [formatClock(call.start), outcome === 'failed' ? element('span', { class: 'failed-mark', text: ' ✕', title: 'Failed' }) : undefined]),
					element('td', { class: 'col-optional', text: lanes.get(call.laneId)?.displayName ?? call.laneId }),
					element('td', {}, [
						element('button', { type: 'button', class: 'link-button', dataset: { key: `call:${call.id}` }, text: call.toolName, onclick: () => select({ type: 'call', id: call.id }) }),
					]),
					element('td', {}, [
						element('span', { class: `cat-dot cat-${access.category}`, 'aria-hidden': 'true', title: categoryLabel(access.category) }),
						element('span', { class: 'visually-hidden', text: `${categoryLabel(access.category)}, ` }),
						element('span', { class: `mode-badge ${access.mode}`, title: `${MODE_LABELS[access.mode]} (${access.modeSource})`, text: access.mode === 'change' ? 'change' : 'read' }),
					]),
					element('td', { class: 'target', title: target, text: shorten(target) + (targets.length > 1 ? ` +${targets.length - 1}` : '') }),
					element('td', { class: 'col-optional', text: call.exitCode !== undefined && call.exitCode !== 0 ? `${outcome} (exit ${call.exitCode})` : outcome }),
				]);
			}),
		),
	);
}

function renderDetails(data, calls) {
	const focus = state.focusDetails;
	const returnKey = state.returnKey;
	state.focusDetails = false;
	if (state.selected?.type === 'category') {
		const group = groupByAccess(calls).find((candidate) => candidate.category === state.selected.id);
		if (group) {
			details.show(categoryDetails(group), { focus, returnKey });
			return;
		}
	}
	if (state.selected?.type === 'call') {
		const call = data.calls.find((candidate) => candidate.id === state.selected.id);
		if (call) {
			details.show(callDetails(data, call), { focus, returnKey });
			return;
		}
	}
	state.selected = undefined;
	details.clear();
}

function categoryDetails(group) {
	return [
		element('h3', {}, [element('span', { class: `cat-dot cat-${group.category}`, 'aria-hidden': 'true' }), group.label]),
		element('p', { class: 'muted', text: `${pluralize(group.calls, 'call')} · ${group.changing} could change things · ${group.failed} failed` }),
		element('div', { class: 'table-scroll' }, [
			element('table', {}, [
				element('caption', { class: 'visually-hidden', text: 'Tools' }),
				element('thead', {}, [element('tr', {}, ['Tool', 'Calls', 'Failed', 'Access'].map((heading) => element('th', { scope: 'col', text: heading })))]),
				element(
					'tbody',
					{},
					group.tools.map((tool) =>
						element('tr', {}, [
							element('td', { text: tool.name }),
							element('td', { class: 'num', text: tool.calls }),
							element('td', { class: 'num', text: tool.failed }),
							element('td', { text: `${MODE_LABELS[tool.mode]} (${tool.modeSource})` }),
						]),
					),
				),
			]),
		]),
		...group.resources.flatMap((resource) => [
			element('h3', { text: `${resource.label} (${resource.values.length})` }),
			element(
				'ul',
				{ class: 'resource-list' },
				resource.values.map((entry) => element('li', {}, [shorten(entry.value), entry.count > 1 ? element('span', { class: 'times', text: ` ×${entry.count}` }) : undefined])),
			),
		]),
	];
}

function callDetails(data, call) {
	const lane = data.lanes.find((candidate) => candidate.id === call.laneId);
	const access = classifyCall(call);
	const resources = callResources(call);
	const byKind = new Map();
	for (const resource of resources) {
		byKind.set(resource.kind, [...(byKind.get(resource.kind) ?? []), resource]);
	}
	const facts = [
		['Agent', lane?.displayName ?? call.laneId],
		['Model', call.model || '–'],
		['Started', formatClock(call.start)],
		['Duration', call.end !== undefined ? formatDuration(call.end - call.start) : '–'],
		['Result', callOutcome(call, lane?.status)],
		['Access', categoryLabel(access.category)],
		['Mode', `${MODE_LABELS[access.mode]} (${access.modeSource})`],
		call.mcpServer ? ['MCP server', call.mcpTool ? `${call.mcpServer} / ${call.mcpTool}` : call.mcpServer] : undefined,
		call.exitCode !== undefined ? ['Exit code', String(call.exitCode)] : undefined,
		call.shell?.writesFileByRedirection ? ['Redirection', 'Writes a file through shell redirection'] : undefined,
	].filter(Boolean);
	return [
		element('h3', { text: call.toolName }),
		call.title ? element('p', { text: call.title }) : undefined,
		factList(facts),
		call.error ? element('p', { class: 'warnings', text: call.error }) : undefined,
		...[...byKind.entries()].flatMap(([kind, entries]) => [
			element('h3', { text: RESOURCE_KINDS[kind] ?? kind }),
			element('ul', { class: 'resource-list' }, entries.map((entry) => element('li', { text: `${entry.editKind ? `${entry.editKind}: ` : ''}${shorten(entry.value)}` }))),
		]),
		call.argumentsPreview ? element('h3', { text: 'Arguments' }) : undefined,
		call.argumentsPreview ? element('pre', { text: shorten(call.argumentsPreview) }) : undefined,
	];
}

function select(selection) {
	state.selected = selection;
	state.focusDetails = true;
	state.returnKey = document.activeElement?.dataset?.key;
	render();
}

function costTitle(source) {
	const how = {
		reported: 'From the session usage accounting',
		live: 'From model calls seen since this view opened',
		estimated: "Estimated from tokens and the model's observed cost per token",
	}[source];
	return how ? `${how}. ${COST_BASIS}` : undefined;
}

function agentTokensText(agent) {
	if (!agent.tokens) {
		return '–';
	}
	return agent.tokensSource === 'live' ? `${formatNumber(agent.tokens)}*` : formatNumber(agent.tokens);
}

function laneName(laneId) {
	return state.data.lanes.find((lane) => lane.id === laneId)?.displayName ?? laneId;
}

function shorten(text) {
	const root = state.data?.root;
	if (!text || !root) {
		return text ?? '';
	}
	return text.split(`${root}/`).join('').split(root).join('.');
}
