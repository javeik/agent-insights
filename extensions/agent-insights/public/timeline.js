import {
	bindRefresh,
	connect,
	createDetailsPanel,
	element,
	factList,
	formatClock,
	formatDuration,
	formatTokens,
	pluralize,
	groupBy,
	preserveFocus,
	setLive,
	svgElement,
	truncate,
	turnOptions,
} from './shared.js';
import { drawMindMapLinks, renderMindMap } from './mindMap.js';
import { buildTimeScale, packRows, tickStep } from './timeScale.js';
import { callOutcome, categoryLabel, classifyCall, COST_BASIS, creditsToEur, formatEur, laneCosts, MODE_LABELS } from './usageModel.mjs';

const AXIS_HEIGHT = 34;
const ROW_HEIGHT = 18;
const BAR_HEIGHT = 14;
const LANE_PADDING = 9;
const SKILL_STRIP = 14;
const MIN_LANE_HEIGHT = 48;
const MAX_ROWS = 6;
const MIN_BAR_WIDTH = 3;
const BAR_TEXT_MIN_WIDTH = 40;
const CHAR_WIDTH = 6;
const GAP_MS = 15_000;
const BREAK_PX = 18;
const PADDING = 14;
const MIN_TRACK_WIDTH = 240;
const CLOCK_LABEL_SPACING = 64;
const TURN_LABEL_SPACING = 30;
const ZOOM_LEVELS = [1, 2, 4, 8, 16, 32, 64];
const STATUS_INTERVAL_MS = 10_000;
const MAX_TABLE_ROWS = 300;

const state = { data: undefined, view: 'map', turn: 'all', turnByView: { map: 'all', timeline: 'latest' }, compress: true, zoomIndex: 0, selected: undefined, focusDetails: false, lastStatusAt: 0, zoomAnchor: undefined };
const ui = {
	viewMap: document.getElementById('view-map'),
	viewTimeline: document.getElementById('view-timeline'),
	mindmapPanel: document.getElementById('mindmap-panel'),
	timelinePanel: document.getElementById('timeline-panel'),
	mmScroller: document.getElementById('mm-scroller'),
	mmCanvas: document.getElementById('mm-canvas'),
	mmLinks: document.getElementById('mm-links'),
	mmTree: document.getElementById('mm-tree'),
	timelineOnly: [...document.querySelectorAll('.timeline-only')],
	turn: document.getElementById('turn'),
	compress: document.getElementById('compress'),
	zoomIn: document.getElementById('zoom-in'),
	zoomOut: document.getElementById('zoom-out'),
	zoomFit: document.getElementById('zoom-fit'),
	live: document.getElementById('live'),
	status: document.getElementById('status'),
	refresh: document.getElementById('refresh'),
	summary: document.getElementById('summary'),
	scroller: document.getElementById('scroller'),
	axis: document.getElementById('axis'),
	labels: document.getElementById('lane-labels'),
	tracks: document.getElementById('tracks'),
};
const details = createDetailsPanel({
	panel: document.getElementById('details-panel'),
	body: document.getElementById('details'),
	heading: document.getElementById('details-heading'),
	closeButton: document.getElementById('details-close'),
	emptyText: 'Select an agent or a tool call.',
	onClose: () => {
		state.selected = undefined;
		render();
	},
});

ui.viewMap.addEventListener('click', () => setView('map'));
ui.viewTimeline.addEventListener('click', () => setView('timeline'));
ui.turn.addEventListener('change', () => {
	state.turn = ui.turn.value;
	render();
});
ui.compress.addEventListener('change', () => {
	state.compress = ui.compress.checked;
	render();
});
ui.zoomIn.addEventListener('click', () => setZoom(state.zoomIndex + 1));
ui.zoomOut.addEventListener('click', () => setZoom(state.zoomIndex - 1));
ui.zoomFit.addEventListener('click', () => setZoom(0));
bindRefresh(ui.refresh, ui.status);
const resizeObserver = new ResizeObserver(() => state.data && render());
resizeObserver.observe(ui.scroller);
resizeObserver.observe(ui.mmScroller);
applyView();
setInterval(() => {
	if (state.data && isLive(state.data)) {
		render();
	}
}, 1000);

connect({
	onData(data) {
		state.data = data;
		renderTurnOptions();
		render();
		announce();
	},
	onSelect(message) {
		const lane = state.data?.lanes.find((candidate) => candidate.id === message.laneId);
		if (!lane) {
			return;
		}
		if (!visibleLanes(state.data, currentRange(state.data)).some((candidate) => candidate.id === lane.id)) {
			state.turn = 'all';
			ui.turn.value = 'all';
		}
		state.selected = { type: 'lane', id: lane.id };
		render();
		revealLane(lane.id);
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
	state.turnByView[state.view] = state.turn;
	state.view = view;
	state.turn = state.turnByView[view];
	applyView();
	if (state.data) {
		renderTurnOptions();
		render();
	}
}

function applyView() {
	const isMap = state.view === 'map';
	ui.viewMap.setAttribute('aria-pressed', String(isMap));
	ui.viewTimeline.setAttribute('aria-pressed', String(!isMap));
	ui.mindmapPanel.hidden = !isMap;
	ui.timelinePanel.hidden = isMap;
	for (const control of ui.timelineOnly) {
		control.hidden = isMap;
	}
}

function showInTimeline(laneId) {
	const lane = state.data.lanes.find((candidate) => candidate.id === laneId);
	const turn = lane?.start === undefined ? undefined : [...state.data.turns].reverse().find((candidate) => candidate.time <= lane.start);
	state.turnByView.timeline = turn ? String(turn.index) : 'all';
	state.selected = { type: 'lane', id: laneId };
	setView('timeline');
	revealLane(laneId);
	ui.labels.querySelector(`[data-key="${CSS.escape(`label:${laneId}`)}"]`)?.focus();
}

function revealLane(laneId) {
	const selector = state.view === 'map' ? `.mm-card[data-lane-id="${CSS.escape(laneId)}"]` : `[data-lane-id="${CSS.escape(laneId)}"]`;
	(state.view === 'map' ? ui.mmTree : ui.labels).querySelector(selector)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function select(selection) {
	state.selected = selection;
	state.focusDetails = true;
	state.returnKey = document.activeElement?.dataset?.key;
	render();
}

function setZoom(index) {
	const next = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, index));
	if (next === state.zoomIndex) {
		return;
	}
	const visible = ui.scroller.clientWidth - ui.labels.offsetWidth;
	const trackWidth = Number(ui.tracks.getAttribute('width')) || 1;
	state.zoomAnchor = (ui.scroller.scrollLeft + visible / 2) / trackWidth;
	state.zoomIndex = next;
	render();
}

function announce(force = false) {
	const now = Date.now();
	if (!force && now - state.lastStatusAt < STATUS_INTERVAL_MS) {
		return;
	}
	state.lastStatusAt = now;
	const { data } = state;
	if (data.error) {
		ui.status.textContent = data.error;
		return;
	}
	const running = data.calls.filter((call) => callStatus(call) === 'running').length;
	ui.status.textContent = `${pluralize(data.lanes.length, 'agent')}, ${pluralize(data.calls.length, 'tool call')}${running ? `, ${running} running` : ''}`;
}

function renderTurnOptions() {
	const { turns } = state.data;
	const options = [element('option', { value: 'latest', text: 'Latest turn' }), element('option', { value: 'all', text: 'All turns' }), ...turnOptions(turns)];
	const valid = state.turn === 'latest' || state.turn === 'all' || turns.some((turn) => String(turn.index) === state.turn);
	if (!valid) {
		state.turn = 'latest';
	}
	ui.turn.replaceChildren(...options);
	ui.turn.value = state.turn;
}

function isLive(data) {
	return data.lanes.some((lane) => lane.status === 'running');
}

function liveNow(data) {
	return isLive(data) ? Math.max(Date.now(), data.lastTime ?? 0) : (data.lastTime ?? Date.now());
}

function currentRange(data) {
	const { turns } = data;
	if (state.turn === 'all' || turns.length === 0) {
		return { start: -Infinity, end: Infinity };
	}
	const index = state.turn === 'latest' ? turns.length - 1 : Number(state.turn) - 1;
	return { start: turns[index]?.time ?? -Infinity, end: turns[index + 1]?.time ?? Infinity };
}

const inRange = (time, range) => time !== undefined && time >= range.start && time < range.end;

function visibleLanes(data, range) {
	const laneIds = new Set(['main']);
	for (const call of data.calls) {
		if (inRange(call.start, range)) laneIds.add(call.laneId);
	}
	for (const skill of data.skills) {
		if (inRange(skill.time, range)) laneIds.add(skill.laneId);
	}
	for (const lane of data.lanes) {
		if (inRange(lane.start, range)) laneIds.add(lane.id);
	}
	return data.lanes.filter((lane) => laneIds.has(lane.id));
}

function render() {
	if (state.data) {
		preserveFocus(renderView);
	}
}

function renderView() {
	const { data } = state;
	const range = currentRange(data);
	const now = liveNow(data);
	const lanes = visibleLanes(data, range);
	const calls = data.calls.filter((call) => inRange(call.start, range));
	const skills = data.skills.filter((skill) => inRange(skill.time, range));
	const turns = data.turns.filter((turn) => inRange(turn.time, range));
	const callEnd = (call) => call.end ?? laneEnd(data, call.laneId) ?? now;

	setLive(ui.live, isLive(data));
	renderSummary(lanes, calls, skills);
	if (state.view === 'map') {
		renderMindMap({
			tree: ui.mmTree,
			lanes,
			allLanes: data.lanes,
			calls,
			skills,
			turns,
			now,
			costs: laneCosts(data),
			flaggedSkills: data.skillHealth,
			selectedId: state.selected?.type === 'lane' ? state.selected.id : undefined,
			callStatus,
			onSelect: (laneId) => select({ type: 'lane', id: laneId }),
		});
		drawMindMapLinks(ui.mmCanvas, ui.mmLinks);
	} else {
		renderTimeline({ data, lanes, calls, skills, turns, now, callEnd });
	}
	renderDetails(range, now);
}

function renderTimeline({ data, lanes, calls, skills, turns, now, callEnd }) {
	ui.zoomOut.disabled = state.zoomIndex === 0;
	ui.zoomFit.disabled = state.zoomIndex === 0;
	ui.zoomIn.disabled = state.zoomIndex === ZOOM_LEVELS.length - 1;

	const intervals = [
		...calls.map((call) => [call.start, callEnd(call)]),
		...lanes.filter((lane) => lane.id !== 'main' && lane.start !== undefined).map((lane) => [lane.start, lane.end ?? now]),
		...skills.map((skill) => [skill.time, skill.time]),
		...turns.map((turn) => [turn.time, turn.time]),
	];
	const visibleWidth = Math.max(MIN_TRACK_WIDTH, ui.scroller.clientWidth - ui.labels.offsetWidth);
	const scale = buildTimeScale(intervals, {
		width: visibleWidth,
		compress: state.compress,
		gapMs: GAP_MS,
		breakPx: BREAK_PX,
		zoom: ZOOM_LEVELS[state.zoomIndex],
		padding: PADDING,
	});
	const width = Math.max(scale.width, visibleWidth);

	const callsByLane = groupBy(calls, (call) => call.laneId);
	const skillsByLane = groupBy(skills, (skill) => skill.laneId);
	let y = 0;
	const laneLayouts = lanes.map((lane, index) => {
		const laneCalls = callsByLane.get(lane.id) ?? [];
		const spans = laneCalls.map((call) => {
			const x0 = scale.toX(call.start);
			return { call, x0, x1: Math.max(x0 + MIN_BAR_WIDTH, scale.toX(callEnd(call))) };
		});
		// Rows reflect real concurrency, so sequential calls stay on one row even when their minimum-width bars touch.
		const rows = packRows(
			laneCalls.map((call) => ({ x0: call.start, x1: callEnd(call) })),
			MAX_ROWS,
		);
		const rowCount = Math.max(1, ...rows.map((row) => row + 1));
		const laneSkills = skillsByLane.get(lane.id) ?? [];
		const skillOffset = laneSkills.length ? SKILL_STRIP : 0;
		const height = Math.max(MIN_LANE_HEIGHT, LANE_PADDING * 2 + skillOffset + rowCount * ROW_HEIGHT - (ROW_HEIGHT - BAR_HEIGHT));
		const layout = { lane, index, top: y, height, spans, rows, skills: laneSkills, skillOffset };
		y += height;
		return layout;
	});
	const totalHeight = Math.max(y, MIN_LANE_HEIGHT);
	const ticks = computeTicks(scale);

	const followEnd = ui.scroller.scrollLeft + ui.scroller.clientWidth >= ui.scroller.scrollWidth - 4;
	renderLabels(laneLayouts);
	renderAxis({ scale, ticks, turns, width });
	renderTracks({ scale, ticks, laneLayouts, turns, totalHeight, width, now, calls, data });
	if (state.zoomAnchor !== undefined) {
		ui.scroller.scrollLeft = state.zoomAnchor * width - visibleWidth / 2;
		state.zoomAnchor = undefined;
	} else if (followEnd && isLive(data)) {
		ui.scroller.scrollLeft = ui.scroller.scrollWidth;
	}
}

function laneEnd(data, laneId) {
	const lane = data.lanes.find((candidate) => candidate.id === laneId);
	return lane && lane.status !== 'running' && lane.id !== 'main' ? lane.end : undefined;
}

function renderSummary(lanes, calls, skills) {
	const failed = calls.filter((call) => call.success === false).length;
	const running = calls.filter((call) => callStatus(call) === 'running').length;
	const subagents = lanes.filter((lane) => lane.id !== 'main').length;
	const stat = (value, label, variant) => element('li', { class: variant }, [element('strong', { text: value }), label]);
	const stats = [
		stat(calls.length, calls.length === 1 ? 'tool call' : 'tool calls'),
		stat(subagents, subagents === 1 ? 'subagent' : 'subagents'),
		stat(skills.length, skills.length === 1 ? 'skill' : 'skills'),
		stat(failed, 'failed', failed ? 'alert' : undefined),
		running ? stat(running, 'running', 'active') : undefined,
	];
	ui.summary.replaceChildren(...stats.filter(Boolean));
}

function renderLabels(laneLayouts) {
	const labels = laneLayouts.map(({ lane, spans, height, index }) => {
		const meta = [
			lane.id === 'main' ? undefined : lane.type,
			lane.model,
			spans.length ? pluralize(spans.length, 'call') : undefined,
			lane.id === 'main' ? undefined : formatDuration(lane.durationMs ?? spanOf(lane)),
		]
			.filter(Boolean)
			.join(' · ');
		const label = element(
			'button',
			{
				type: 'button',
				class: `lane-label${index % 2 ? ' alt' : ''}`,
				'aria-pressed': String(state.selected?.type === 'lane' && state.selected.id === lane.id),
				dataset: { laneId: lane.id, key: `label:${lane.id}` },
				title: `${lane.displayName} (${lane.status})`,
				onclick: () => select({ type: 'lane', id: lane.id }),
			},
			[
				element('span', { class: 'lane-title' }, [
					element('span', { class: `status-dot ${lane.status}`, 'aria-hidden': 'true' }),
					lane.depth ? element('span', { class: 'depth', 'aria-hidden': 'true', text: '↳'.repeat(Math.min(lane.depth, 3)) }) : undefined,
					element('span', { class: 'name', text: lane.displayName }),
					element('span', { class: 'visually-hidden', text: `, ${lane.status}` }),
				]),
				meta ? element('span', { class: 'lane-meta', text: meta }) : undefined,
			],
		);
		label.style.height = `${height}px`;
		return label;
	});
	ui.labels.replaceChildren(...labels);
}

function computeTicks(scale) {
	const ticks = [];
	if (scale.pxPerMs <= 0) {
		return ticks;
	}
	const step = tickStep(scale.pxPerMs, CLOCK_LABEL_SPACING + 10);
	let lastX = -Infinity;
	const add = (x, time) => {
		if (x - lastX >= CLOCK_LABEL_SPACING) {
			lastX = x;
			ticks.push({ x, time });
		}
	};
	for (const segment of scale.segments) {
		add(segment.x0, segment.start);
		for (let time = Math.ceil(segment.start / step) * step; time <= segment.end; time += step) {
			add(scale.toX(time), time);
		}
	}
	return ticks;
}

function renderAxis({ scale, ticks, turns, width }) {
	const children = [];
	for (const tick of ticks) {
		children.push(
			svgElement('line', { class: 'axis-tick', x1: tick.x, x2: tick.x, y1: AXIS_HEIGHT - 6, y2: AXIS_HEIGHT }),
			svgElement('text', { class: 'axis-text', x: tick.x + 3, y: AXIS_HEIGHT - 8, text: formatClock(tick.time) }),
		);
	}
	let lastTurnX = -Infinity;
	for (const turn of turns) {
		const x = scale.toX(turn.time);
		if (x - lastTurnX < TURN_LABEL_SPACING) {
			continue;
		}
		lastTurnX = x;
		const text = `T${turn.index}`;
		const pillWidth = 8 + text.length * 6;
		children.push(
			svgElement('g', { class: 'turn-pill', transform: `translate(${x},4)` }, [
				svgElement('rect', { x: 0, y: 0, width: pillWidth, height: 13, rx: 6.5 }),
				svgElement('text', { x: 4, y: 9.5, text }),
				svgElement('title', { text: `Turn ${turn.index}: ${turn.text}` }),
			]),
		);
	}
	ui.axis.setAttribute('width', width);
	ui.axis.setAttribute('height', AXIS_HEIGHT);
	ui.axis.replaceChildren(...children);
}

function renderTracks({ scale, ticks, laneLayouts, turns, totalHeight, width, now, calls, data }) {
	const title = ui.tracks.querySelector('title');
	title.textContent = `Timeline of ${pluralize(laneLayouts.length, 'agent')} and ${pluralize(calls.length, 'tool call')}. Use the agent buttons and the details panel for a text view.`;
	const children = [
		title,
		svgElement('defs', {}, [
			svgElement('pattern', { id: 'gap-pattern', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, [
				svgElement('line', { class: 'gap-pattern-line', x1: 0, y1: 0, x2: 0, y2: 6 }),
			]),
		]),
	];

	for (const layout of laneLayouts) {
		const selected = state.selected?.type === 'lane' && state.selected.id === layout.lane.id;
		const classes = ['lane-row', layout.index % 2 ? 'alt' : '', selected ? 'selected' : ''];
		children.push(
			svgElement('rect', { class: classes.join(' '), x: 0, y: layout.top, width, height: layout.height }),
			svgElement('line', { class: 'lane-divider', x1: 0, x2: width, y1: layout.top + layout.height - 0.5, y2: layout.top + layout.height - 0.5 }),
		);
	}
	for (const tick of ticks) {
		children.push(svgElement('line', { class: 'grid-line', x1: tick.x, x2: tick.x, y1: 0, y2: totalHeight }));
	}
	for (const gap of scale.gaps) {
		children.push(
			svgElement('rect', { class: 'gap-marker', x: gap.x0 + 3, y: 0, width: Math.max(2, gap.x1 - gap.x0 - 6), height: totalHeight }, [
				svgElement('title', { text: `${formatDuration(gap.durationMs)} idle (compressed)` }),
			]),
		);
	}
	for (const layout of laneLayouts) {
		if (layout.lane.id !== 'main' && layout.lane.start !== undefined) {
			const x0 = scale.toX(layout.lane.start);
			const x1 = scale.toX(layout.lane.end ?? now);
			children.push(
				svgElement('rect', { class: `lane-span status-${layout.lane.status}`, x: x0, y: layout.top + 3, width: Math.max(2, x1 - x0), height: layout.height - 6, rx: 4 }, [
					svgElement('title', { text: `${layout.lane.displayName}: ${layout.lane.status}, ${formatDuration((layout.lane.end ?? now) - layout.lane.start)}` }),
				]),
			);
		}
	}
	for (const turn of turns) {
		const x = scale.toX(turn.time);
		children.push(svgElement('line', { class: 'turn-line', x1: x, x2: x, y1: 0, y2: totalHeight }));
	}

	const layoutByLane = new Map(laneLayouts.map((layout) => [layout.lane.id, layout]));
	const callById = new Map(data.calls.map((call) => [call.id, call]));
	for (const layout of laneLayouts) {
		const spawnCall = layout.lane.spawnCallId && callById.get(layout.lane.spawnCallId);
		const parentLayout = spawnCall && layoutByLane.get(spawnCall.laneId);
		if (parentLayout && layout.lane.start !== undefined) {
			const x = scale.toX(layout.lane.start);
			children.push(svgElement('line', { class: 'spawn-link', x1: x, x2: x, y1: parentLayout.top + parentLayout.height / 2, y2: layout.top + 4 }));
		}
	}

	for (const layout of laneLayouts) {
		for (const skill of layout.skills) {
			const x = scale.toX(skill.time);
			const cy = layout.top + LANE_PADDING + 4;
			children.push(
				svgElement('path', { class: 'skill-marker', d: `M${x},${cy - 6} L${x + 6},${cy} L${x},${cy + 6} L${x - 6},${cy} Z` }, [
					svgElement('title', { text: `Skill: ${skill.name}${skill.trigger ? ` (${skill.trigger})` : ''} at ${formatClock(skill.time)}` }),
				]),
			);
		}
		layout.spans.forEach(({ call, x0, x1 }, index) => {
			const y = layout.top + LANE_PADDING + layout.skillOffset + layout.rows[index] * ROW_HEIGHT;
			const status = callStatus(call);
			const barWidth = x1 - x0;
			const classes = ['call', `status-${status}`, call.spawnsLaneId ? 'spawn' : '', state.selected?.type === 'call' && state.selected.id === call.id ? 'selected' : ''];
			children.push(
				svgElement(
					'rect',
					{
						class: classes.join(' '),
						x: x0,
						y,
						width: barWidth,
						height: BAR_HEIGHT,
						rx: Math.min(3, barWidth / 2),
						onclick: () => select({ type: 'call', id: call.id }),
					},
					[svgElement('title', { text: `${callLabel(call)} · ${formatDuration((call.end ?? now) - call.start)} · ${status}` })],
				),
			);
			if (barWidth >= BAR_TEXT_MIN_WIDTH) {
				children.push(svgElement('text', { class: 'call-label', x: x0 + 4, y: y + BAR_HEIGHT - 4, text: truncate(call.toolName, Math.floor((barWidth - 8) / CHAR_WIDTH)) }));
			}
		});
	}

	if (laneLayouts.length === 1 && calls.length === 0) {
		children.push(svgElement('text', { class: 'empty-text', x: PADDING, y: 30, text: 'No agent activity in this turn yet.' }));
	}

	ui.tracks.setAttribute('width', width);
	ui.tracks.setAttribute('height', totalHeight);
	ui.tracks.replaceChildren(...children);
}

function renderDetails(range, now) {
	const { data } = state;
	const focus = state.focusDetails;
	const returnKey = state.returnKey;
	state.focusDetails = false;
	if (state.selected?.type === 'call') {
		const call = data.calls.find((candidate) => candidate.id === state.selected.id);
		if (call) {
			details.show(callDetails(call, now), { focus, returnKey });
			return;
		}
	}
	if (state.selected?.type === 'lane') {
		const lane = data.lanes.find((candidate) => candidate.id === state.selected.id);
		if (lane) {
			details.show(laneDetails(lane, range, now), { focus, returnKey });
			return;
		}
	}
	state.selected = undefined;
	details.clear();
}

function laneDetails(lane, range, now) {
	const { data } = state;
	const stats = laneStats(data, lane);
	const calls = data.calls.filter((call) => call.laneId === lane.id && inRange(call.start, range));
	const skills = data.skills.filter((skill) => skill.laneId === lane.id && inRange(skill.time, range));
	const parent = data.lanes.find((candidate) => candidate.id === lane.parentId);
	const children = data.lanes.filter((candidate) => candidate.parentId === lane.id && candidate.id !== lane.id && inRange(candidate.start, range));
	const laneButton = (target) =>
		element('button', {
			type: 'button',
			class: 'link-button',
			dataset: { key: `lane-link:${target.id}` },
			text: target.displayName,
			onclick: () => select({ type: 'lane', id: target.id }),
		});
	const facts = [
		['Agent', lane.id === 'main' ? 'main' : lane.type],
		['Status', lane.status],
		['Started', formatClock(lane.start)],
		['Ended', lane.status === 'running' ? 'still running' : formatClock(lane.end)],
		['Model', lane.model ?? '–'],
		['Mode', lane.executionMode ?? '–'],
		['Started by', parent ? laneButton(parent) : '–'],
		['Duration', formatDuration(lane.durationMs ?? ((lane.end ?? now) - (lane.start ?? now)))],
		['Tokens', laneTokensText(lane)],
		['Est. cost', laneCostText(lane)],
		['Tool calls', `${stats.toolCalls} (${stats.failed} failed)`],
	];
	return [
		element('h3', { text: lane.displayName }),
		lane.description ? element('p', { text: lane.description }) : undefined,
		lane.error ? element('p', { class: 'warnings', text: lane.error }) : undefined,
		factList(facts),
		state.view === 'map'
			? element('button', { type: 'button', class: 'details-action', dataset: { key: `show-in-timeline:${lane.id}` }, text: 'Show in timeline', onclick: () => showInTimeline(lane.id) })
			: undefined,
		children.length ? element('h3', { text: `Subagents (${children.length})` }) : undefined,
		children.length ? element('ul', { class: 'plain-list' }, children.map((child) => element('li', {}, [laneButton(child), element('span', { class: 'muted', text: ` · ${child.status}` })]))) : undefined,
		element('h3', { text: `Skills (${skills.length})` }),
		skills.length
			? element(
					'ul',
					{ class: 'chips' },
					skills.map((skill) => {
						const flagged = data.skillHealth?.[skill.folder ?? skill.name];
						return element('li', { class: flagged ? 'badge warn' : 'badge', title: flagged ? 'Flagged in the Agent Map Skill health tab' : undefined, text: flagged ? `⚠ ${skill.name}` : skill.name });
					}),
				)
			: element('p', { class: 'muted', text: 'None in this range' }),
		element('h3', { text: `Tool calls in range (${calls.length})` }),
		calls.length ? callTable(calls, now) : element('p', { class: 'muted', text: 'None in this range' }),
	];
}

function callTable(calls, now) {
	const rows = calls.slice(-MAX_TABLE_ROWS).map((call) =>
		element('tr', {}, [
			element('td', { text: formatClock(call.start) }),
			element('td', {}, [
				element('button', {
					type: 'button',
					class: 'link-button',
					dataset: { key: `call:${call.id}` },
					text: callLabel(call),
					onclick: () => select({ type: 'call', id: call.id }),
				}),
			]),
			element('td', { text: formatDuration((call.end ?? now) - call.start) }),
			element('td', { text: callStatus(call) }),
		]),
	);
	return element('div', { class: 'table-scroll' }, [
		calls.length > MAX_TABLE_ROWS ? element('p', { class: 'muted', text: `Showing the latest ${MAX_TABLE_ROWS}.` }) : undefined,
		element('table', {}, [
			element('caption', { class: 'visually-hidden', text: 'Tool calls' }),
			element('thead', {}, [element('tr', {}, ['Started', 'Tool', 'Duration', 'Status'].map((heading) => element('th', { scope: 'col', text: heading })))]),
			element('tbody', {}, rows),
		]),
	]);
}

function callDetails(call, now) {
	const { data } = state;
	const lane = data.lanes.find((candidate) => candidate.id === call.laneId);
	const spawned = call.spawnsLaneId && data.lanes.find((candidate) => candidate.id === call.spawnsLaneId);
	const access = classifyCall(call);
	const laneButton = (target) =>
		element('button', {
			type: 'button',
			class: 'link-button',
			dataset: { key: `lane-link:${target.id}` },
			text: target.displayName,
			onclick: () => select({ type: 'lane', id: target.id }),
		});
	const facts = [
		['Agent', lane ? laneButton(lane) : call.laneId],
		['Model', call.model || '–'],
		['Started', formatClock(call.start)],
		['Duration', formatDuration((call.end ?? now) - call.start)],
		['Status', callStatus(call)],
		['Access', `${categoryLabel(access.category)} · ${MODE_LABELS[access.mode]} (${access.modeSource})`],
		call.mcpServer ? ['MCP server', call.mcpServer] : undefined,
		call.exitCode !== undefined ? ['Exit code', String(call.exitCode)] : undefined,
		spawned ? ['Spawned', laneButton(spawned)] : undefined,
	].filter(Boolean);
	return [
		element('h3', { text: call.toolName }),
		call.title ? element('p', { text: call.title }) : undefined,
		factList(facts),
		call.error ? element('p', { class: 'warnings', text: call.error }) : undefined,
		call.argumentsPreview ? element('h3', { text: 'Arguments' }) : undefined,
		call.argumentsPreview ? element('pre', { text: call.argumentsPreview }) : undefined,
	];
}

function laneStats(data, lane) {
	let toolCalls = 0;
	let failed = 0;
	for (const call of data.calls) {
		if (call.laneId === lane.id) {
			toolCalls += 1;
			if (call.success === false) failed += 1;
		}
	}
	return { toolCalls, failed };
}

function callStatus(call) {
	return callOutcome(call, state.data.lanes.find((candidate) => candidate.id === call.laneId)?.status);
}

function callLabel(call) {
	return call.title ? `${call.toolName}: ${call.title}` : call.toolName;
}

function laneCostText(lane) {
	const cost = laneCosts(state.data).get(lane.id);
	if (!cost) {
		return '–';
	}
	const note = { reported: 'from session accounting', live: 'live since this view opened', estimated: 'estimated from tokens' }[cost.source];
	return element('span', { title: COST_BASIS }, [`${formatEur(creditsToEur(cost.credits), { approximate: cost.source !== 'reported' })} `, element('span', { class: 'muted', text: `(${note})` })]);
}

function laneTokensText(lane) {
	if (lane.totalTokens !== undefined) {
		return formatTokens(lane.totalTokens);
	}
	return lane.usage?.totalTokens ? `${formatTokens(lane.usage.totalTokens)} (live)` : '–';
}

function spanOf(lane) {
	return lane.start !== undefined && lane.end !== undefined ? lane.end - lane.start : undefined;
}
