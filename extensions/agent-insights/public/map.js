import { bindRefresh, connect, createDetailsPanel, element, pluralize, preserveFocus, svgElement, truncate } from './shared.js';
import { createSkillHealthView, HEALTH_LABELS, healthBadge } from './skillHealth.js';

const EDGE_KINDS = {
	declares: 'Declared subagent (agents:)',
	handoff: 'Handoff',
	mentions: 'Mentioned in instructions',
	'uses-skill': 'Uses skill',
	'references-skill': 'Skill links to skill',
};
const ROW = 38;
const NODE_WIDTH = 210;
const NODE_HEIGHT = 26;
const ARC_SPACE = 170;
const COLUMN_GAP = 260;
const TOP = 16;
const MAX_LABEL = 27;

const HEALTH_DOT_RADIUS = 4;

const state = { data: undefined, selectedId: undefined, filter: '', view: 'map' };
const ui = {
	main: document.getElementById('map-main'),
	viewMap: document.getElementById('view-map'),
	viewHealth: document.getElementById('view-health'),
	sidebar: document.querySelector('.sidebar'),
	graphPanel: document.querySelector('.graph-panel'),
	healthPanel: document.getElementById('health-panel'),
	source: document.getElementById('source'),
	status: document.getElementById('status'),
	rescan: document.getElementById('rescan'),
	filter: document.getElementById('filter'),
	agentList: document.getElementById('agent-list'),
	skillList: document.getElementById('skill-list'),
	legend: document.getElementById('legend'),
	graph: document.getElementById('graph'),
	warnings: document.getElementById('warnings'),
};
const details = createDetailsPanel({
	panel: document.getElementById('details-panel'),
	body: document.getElementById('details'),
	heading: document.getElementById('details-heading'),
	closeButton: document.getElementById('details-close'),
	emptyText: 'Select an agent or skill.',
	onClose: () => {
		if (state.view === 'health') {
			healthView.clearSelection();
			return;
		}
		state.selectedId = undefined;
		preserveFocus(() => {
			renderLists();
			renderGraph();
		});
	},
});
const healthView = createSkillHealthView({
	details,
	elements: {
		summary: document.getElementById('health-summary'),
		analyse: document.getElementById('health-analyse'),
		progress: document.getElementById('health-progress'),
		progressBar: document.getElementById('health-progress-bar'),
		progressText: document.getElementById('health-progress-text'),
		tabs: document.getElementById('health-tabs'),
		panel: document.getElementById('health-tabpanel'),
	},
	onShowOnMap: (name) => {
		setView('map');
		select(`skill:${name}`, { reveal: true });
	},
});

ui.viewMap.addEventListener('click', () => setView('map'));
ui.viewHealth.addEventListener('click', () => setView('health'));

renderLegend();
ui.filter.addEventListener('input', () => {
	state.filter = ui.filter.value.trim().toLowerCase();
	renderLists();
});
bindRefresh(ui.rescan, ui.status);

connect({
	onData(data) {
		if (!data) {
			ui.status.textContent = 'No scan result yet.';
			return;
		}
		state.data = data;
		if (state.selectedId && !findNode(state.selectedId)) {
			state.selectedId = undefined;
		}
		ui.status.textContent = `${pluralize(data.agents.length, 'agent')}, ${pluralize(data.skills.length, 'skill')}, ${pluralize(data.edges.length, 'link')}`;
		render();
	},
	onSelect(message) {
		setView('map');
		select(message.nodeId, { reveal: true, focus: false });
	},
	onMessage(message) {
		if (message.type === 'skills-progress') {
			healthView.setProgress(message);
		} else if (message.type === 'skills') {
			healthView.setPayload(message.data);
			if (state.data && state.view === 'map') {
				preserveFocus(() => {
					renderLists();
					renderGraph();
					renderDetails();
				});
			}
		} else if (message.type === 'select-skill') {
			setView('health');
			healthView.selectSkill(message.name);
		}
	},
	onConnectionChange(connected, reason) {
		if (!connected && reason) {
			ui.status.textContent = reason;
		}
	},
});

function setView(view) {
	if (view === state.view) {
		return;
	}
	state.view = view;
	const isHealth = view === 'health';
	ui.viewMap.setAttribute('aria-pressed', String(!isHealth));
	ui.viewHealth.setAttribute('aria-pressed', String(isHealth));
	ui.main.classList.toggle('health-mode', isHealth);
	ui.sidebar.hidden = isHealth;
	ui.graphPanel.hidden = isHealth;
	ui.healthPanel.hidden = !isHealth;
	if (isHealth) {
		healthView.activate();
		healthView.renderDetails();
	} else if (state.data) {
		preserveFocus(() => {
			renderLists();
			renderGraph();
			renderDetails();
		});
	}
}

function skillHealth(node) {
	return node.kind === 'skill' ? healthView.healthOf(node.slug) : undefined;
}

function render() {
	const { data } = state;
	const folder = data.root.split(/[\\/]/).filter(Boolean).pop() ?? data.root;
	ui.source.textContent = `${folder} · scanned ${new Date(data.scannedAt).toLocaleTimeString()}`;
	ui.source.title = data.root;
	preserveFocus(() => {
		renderLists();
		renderGraph();
		if (state.view === 'map') {
			renderDetails();
		}
	});
	ui.warnings.replaceChildren(...data.warnings.map((warning) => element('li', { text: warning })));
}

function select(nodeId, { reveal = false, focus = true } = {}) {
	if (!findNode(nodeId)) {
		return;
	}
	state.selectedId = nodeId;
	const returnKey = document.activeElement?.dataset?.key;
	preserveFocus(() => {
		renderLists();
		renderGraph();
		renderDetails({ focus, returnKey });
	});
	if (reveal) {
		ui.graph.querySelector(`[data-id="${CSS.escape(nodeId)}"]`)?.scrollIntoView({ block: 'center', inline: 'center' });
	}
}

function findNode(nodeId) {
	return state.data && [...state.data.agents, ...state.data.skills].find((node) => node.id === nodeId);
}

function renderLegend() {
	ui.legend.replaceChildren(
		...Object.entries(EDGE_KINDS).map(([kind, label]) =>
			element('li', {}, [
				svgElement('svg', { width: 28, height: 8, 'aria-hidden': 'true' }, [
					svgElement('line', { x1: 0, y1: 4, x2: 28, y2: 4, class: `edge legend-${kind}` }),
				]),
				label,
			]),
		),
		element('li', {}, [element('span', { class: 'badge mandatory', text: 'mandatory' }), 'Marked MANDATORY in its description']),
		...Object.entries(HEALTH_LABELS).map(([health, label]) =>
			element('li', { class: 'health-legend', title: 'Shown after the Skill health tab has run' }, [element('span', { class: `legend-dot health-${health}`, 'aria-hidden': 'true' }), `Skill: ${label.toLowerCase()}`]),
		),
	);
}

function renderLists() {
	if (!state.data) {
		return;
	}
	const matches = (node) =>
		!state.filter || node.name.toLowerCase().includes(state.filter) || node.description.toLowerCase().includes(state.filter);
	ui.agentList.replaceChildren(...state.data.agents.filter(matches).map((agent) => listItem(agent, agentBadges(agent))));
	ui.skillList.replaceChildren(...state.data.skills.filter(matches).map((skill) => listItem(skill, skillBadges(skill))));
	document.getElementById('agents-heading').textContent = `Agents (${state.data.agents.length})`;
	document.getElementById('skills-heading').textContent = `Skills (${state.data.skills.length})`;
}

function listItem(node, badges) {
	return element('li', {}, [
		element(
			'button',
			{ type: 'button', 'aria-pressed': String(node.id === state.selectedId), dataset: { key: `list:${node.id}` }, onclick: () => select(node.id, { reveal: true }) },
			[element('span', { text: node.name }), badges.length ? element('span', {}, badges) : undefined],
		),
	]);
}

function skillBadges(skill) {
	const health = skillHealth(skill);
	return health && health.health !== 'hit' ? [healthBadge(health.health)] : [];
}

function agentBadges(agent) {
	const badges = [];
	if (agent.mandatory) {
		badges.push(element('span', { class: 'badge mandatory', text: 'mandatory' }));
	}
	if (!agent.userInvocable) {
		badges.push(element('span', { class: 'badge', text: 'internal' }));
	}
	return badges;
}

function layout(data) {
	const agentIndex = new Map(data.agents.map((agent, index) => [agent.id, index]));
	const barycenter = new Map();
	for (const skill of data.skills) {
		const positions = data.edges
			.filter((edge) => edge.to === skill.id && agentIndex.has(edge.from))
			.map((edge) => agentIndex.get(edge.from));
		barycenter.set(skill.id, positions.length ? positions.reduce((sum, value) => sum + value, 0) / positions.length : Infinity);
	}
	const skills = [...data.skills].sort(
		(left, right) => barycenter.get(left.id) - barycenter.get(right.id) || left.name.localeCompare(right.name),
	);
	const rows = Math.max(data.agents.length, skills.length, 1);
	const agentX = ARC_SPACE;
	const skillX = agentX + NODE_WIDTH + COLUMN_GAP;
	const positions = new Map();
	const place = (nodes, x) => {
		const offset = ((rows - nodes.length) * ROW) / 2;
		nodes.forEach((node, index) => positions.set(node.id, { x, y: TOP + offset + index * ROW, index }));
	};
	place(data.agents, agentX);
	place(skills, skillX);
	return { positions, agentX, skillX, width: skillX + NODE_WIDTH + ARC_SPACE, height: TOP * 2 + rows * ROW };
}

function renderGraph() {
	const { data } = state;
	const { positions, agentX, skillX, width, height } = layout(data);
	const connected = new Set();
	if (state.selectedId) {
		connected.add(state.selectedId);
		for (const edge of data.edges) {
			if (edge.from === state.selectedId) connected.add(edge.to);
			if (edge.to === state.selectedId) connected.add(edge.from);
		}
	}
	const markers = svgElement(
		'defs',
		{},
		Object.keys(EDGE_KINDS).map((kind) =>
			svgElement('marker', { id: `arrow-${kind}`, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse' }, [
				svgElement('path', { d: 'M0,0 L10,5 L0,10 z', class: `arrow-${kind}` }),
			]),
		),
	);
	const edges = data.edges.map((edge) => {
		const from = positions.get(edge.from);
		const to = positions.get(edge.to);
		if (!from || !to) {
			return undefined;
		}
		const isActive = state.selectedId && (edge.from === state.selectedId || edge.to === state.selectedId);
		const classes = ['edge', `edge-${edge.kind}`, isActive ? 'active' : '', state.selectedId && !isActive ? 'dim' : ''];
		return svgElement('path', { d: edgePath(from, to, agentX, skillX), class: classes.join(' '), 'marker-end': `url(#arrow-${edge.kind})` }, [
			svgElement('title', { text: `${findNode(edge.from)?.name} → ${findNode(edge.to)?.name}: ${EDGE_KINDS[edge.kind]}` }),
		]);
	});
	const nodes = [...data.agents, ...data.skills].map((node) => {
		const position = positions.get(node.id);
		const health = skillHealth(node);
		const classes = [
			'node',
			`node-${node.kind}`,
			health ? `health-${health.health}` : '',
			node.mandatory ? 'mandatory' : '',
			node.id === state.selectedId ? 'selected' : '',
			state.selectedId && !connected.has(node.id) ? 'dim' : '',
		];
		return svgElement(
			'g',
			{ class: classes.join(' '), transform: `translate(${position.x},${position.y})`, dataset: { id: node.id }, onclick: () => select(node.id) },
			[
				svgElement('rect', { width: NODE_WIDTH, height: NODE_HEIGHT, rx: 6 }),
				svgElement('text', { x: 10, y: 17, text: truncate(node.name, MAX_LABEL) }),
				health ? svgElement('circle', { class: 'health-dot', cx: NODE_WIDTH - 12, cy: NODE_HEIGHT / 2, r: HEALTH_DOT_RADIUS }) : undefined,
				svgElement('title', { text: [node.description ? `${node.name}: ${node.description}` : node.name, health ? `Health: ${HEALTH_LABELS[health.health]}, ${pluralize(health.uses.sessions, 'session')}` : ''].filter(Boolean).join('\n') }),
			],
		);
	});
	const headings = [
		svgElement('text', { x: agentX, y: 11, class: 'muted', fill: 'currentColor', 'font-size': 11, text: 'AGENTS' }),
		svgElement('text', { x: skillX, y: 11, class: 'muted', fill: 'currentColor', 'font-size': 11, text: 'SKILLS' }),
	];
	ui.graph.setAttribute('width', width);
	ui.graph.setAttribute('height', height);
	ui.graph.setAttribute('viewBox', `0 0 ${width} ${height}`);
	const title = ui.graph.querySelector('title');
	title.textContent = `Relationship graph of ${pluralize(data.agents.length, 'agent')} and ${pluralize(data.skills.length, 'skill')}. Use the lists to select a node.`;
	ui.graph.replaceChildren(title, markers, ...headings, ...edges.filter(Boolean), ...nodes);
}

function edgePath(from, to, agentX, skillX) {
	const fromY = from.y + NODE_HEIGHT / 2;
	const toY = to.y + NODE_HEIGHT / 2;
	const bulge = Math.min(ARC_SPACE - 12, 24 + Math.abs(from.index - to.index) * ROW * 0.35);
	if (from.x === agentX && to.x === agentX) {
		return `M${agentX},${fromY} C${agentX - bulge},${fromY} ${agentX - bulge},${toY} ${agentX},${toY}`;
	}
	if (from.x === skillX && to.x === skillX) {
		const right = skillX + NODE_WIDTH;
		return `M${right},${fromY} C${right + bulge},${fromY} ${right + bulge},${toY} ${right},${toY}`;
	}
	const startX = from.x + NODE_WIDTH;
	const middle = (startX + to.x) / 2;
	return `M${startX},${fromY} C${middle},${fromY} ${middle},${toY} ${to.x},${toY}`;
}

function renderDetails({ focus = false, returnKey } = {}) {
	const node = state.selectedId && findNode(state.selectedId);
	if (!node) {
		details.clear();
		return;
	}
	const outgoing = state.data.edges.filter((edge) => edge.from === node.id);
	const incoming = state.data.edges.filter((edge) => edge.to === node.id);
	const facts = [['File', node.file]];
	if (node.kind === 'agent') {
		facts.push(
			['Model', node.model.length ? node.model.join(', ') : 'default'],
			['Target', node.target || 'any'],
			['User can pick it', node.userInvocable ? 'yes' : 'no'],
			['Auto-delegation', node.modelInvocable ? 'allowed' : 'disabled'],
		);
	}
	const sections = [
		element('h3', { text: node.name }),
		element('p', {}, [
			element('span', { class: 'badge', text: node.kind }),
			' ',
			node.mandatory ? element('span', { class: 'badge mandatory', text: 'mandatory' }) : undefined,
		]),
		node.description ? element('p', { text: node.description }) : undefined,
		element(
			'dl',
			{ class: 'facts' },
			facts.flatMap(([term, value]) => [element('dt', { text: term }), element('dd', { text: value })]),
		),
		node.kind === 'agent' ? toolChips(node.tools) : undefined,
		skillHealthSection(node),
		linkSection('Links to', outgoing, 'to'),
		linkSection('Linked from', incoming, 'from'),
	];
	details.show(sections, { focus, returnKey });
}

function skillHealthSection(node) {
	const health = skillHealth(node);
	if (!health) {
		return undefined;
	}
	return element('section', {}, [
		element('h3', { text: 'Skill health' }),
		element('p', {}, [healthBadge(health.health), ` ${pluralize(health.uses.sessions, 'session')} in the analysed period`]),
		element('button', {
			type: 'button',
			class: 'details-action',
			dataset: { key: `open-health:${node.slug}` },
			text: 'Open in Skill health',
			onclick: () => {
				setView('health');
				healthView.selectSkill(node.slug);
			},
		}),
	]);
}

function toolChips(tools) {
	return element('section', {}, [
		element('h3', { text: 'Tools' }),
		tools.length
			? element('ul', { class: 'chips' }, tools.map((tool) => element('li', { class: 'badge', text: tool })))
			: element('p', { class: 'muted', text: 'All tools (no tools: list).' }),
	]);
}

function linkSection(heading, edges, endpoint) {
	return element('section', {}, [
		element('h3', { text: `${heading} (${edges.length})` }),
		edges.length
			? element(
					'ul',
					{ class: 'plain-list' },
					edges.map((edge) => {
						const other = findNode(edge[endpoint]);
						return element('li', {}, [
							element('button', { type: 'button', class: 'link-button', dataset: { key: `link:${edge.kind}:${edge[endpoint]}` }, text: other?.name ?? edge[endpoint], onclick: () => select(edge[endpoint], { reveal: true }) }),
							element('span', { class: 'muted', text: ` · ${EDGE_KINDS[edge.kind]}` }),
						]);
					}),
				)
			: element('p', { class: 'muted', text: 'None' }),
	]);
}
