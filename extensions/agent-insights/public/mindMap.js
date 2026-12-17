import { element, formatClock, formatDuration, formatNumber, groupBy, pluralize, svgElement } from './shared.js';
import { creditsToEur, formatEur } from './usageModel.mjs';

const SPARK_WIDTH = 200;
const SPARK_HEIGHT = 8;
const MIN_TICK_WIDTH = 1.5;
const STACK_TURN_RADIUS = 10;
const TRUNK_OFFSET = 28;

export function renderMindMap({ tree, lanes, allLanes, calls, skills, turns, now, costs, flaggedSkills = {}, selectedId, callStatus, onSelect }) {
	const callsByLane = groupBy(calls, (call) => call.laneId);
	const skillsByLane = groupBy(skills, (skill) => skill.laneId);
	const children = agentChildren(lanes, allLanes);

	const buildNode = (lane, parentId) => {
		const kids = children.get(lane.id) ?? [];
		const card = agentCard({
			lane,
			parentId,
			calls: callsByLane.get(lane.id) ?? [],
			skills: skillsByLane.get(lane.id) ?? [],
			subagents: kids.length,
			cost: costs?.get(lane.id),
			flaggedSkills,
			turns,
			now,
			selected: lane.id === selectedId,
			callStatus,
			onSelect,
		});
		return element('li', { class: 'mm-node' }, [
			card,
			kids.length ? element('ul', { class: 'mm-children', 'aria-label': `Started by ${lane.displayName}` }, kids.map((kid) => buildNode(kid, lane.id))) : undefined,
		]);
	};
	const root = lanes.find((lane) => lane.id === 'main');
	tree.replaceChildren(buildNode(root, undefined));
}

// Lanes whose parent is filtered out (another turn) hang off their nearest visible ancestor, or the main agent.
export function agentChildren(lanes, allLanes = lanes) {
	const visible = new Set(lanes.map((lane) => lane.id));
	const parentOf = new Map(allLanes.map((lane) => [lane.id, lane.parentId]));
	const nearestVisibleAncestor = (lane) => {
		const seen = new Set();
		let parentId = lane.parentId;
		while (parentId && !visible.has(parentId) && !seen.has(parentId)) {
			seen.add(parentId);
			parentId = parentOf.get(parentId);
		}
		return parentId && visible.has(parentId) ? parentId : 'main';
	};
	return groupBy(
		lanes.filter((lane) => lane.id !== 'main'),
		nearestVisibleAncestor,
	);
}

function agentCard({ lane, parentId, calls, skills, subagents, cost, flaggedSkills, turns, now, selected, callStatus, onSelect }) {
	const isRoot = lane.id === 'main';
	const { start, end } = cardSpan(lane, calls, turns, now);
	const failed = calls.filter((call) => call.success === false).length;
	const tokens = lane.totalTokens ?? lane.usage?.totalTokens;
	const running = lane.status === 'running';
	const subtitle = isRoot ? [lane.model, pluralize(turns.length, 'turn')] : [lane.type, lane.model];
	const stats = [
		pluralize(calls.length, 'call'),
		failed ? [pluralize(failed, 'failure'), 'alert'] : undefined,
		tokens ? `${formatNumber(tokens)} tokens` : undefined,
		cost ? [formatEur(creditsToEur(cost.credits), { approximate: cost.source !== 'reported' }), 'cost'] : undefined,
		skills.length ? pluralize(skills.length, 'skill') : undefined,
		flaggedSkillStat(skills, flaggedSkills),
		subagents ? pluralize(subagents, 'subagent') : undefined,
	].filter(Boolean);

	return element(
		'button',
		{
			type: 'button',
			class: `mm-card status-${lane.status}${isRoot ? ' root' : ''}`,
			'aria-pressed': String(selected),
			dataset: { key: `card:${lane.id}`, laneId: lane.id, parentId: parentId ?? '' },
			onclick: () => onSelect(lane.id),
		},
		[
			element('span', { class: 'mm-head' }, [
				element('span', { class: `status-dot ${lane.status}`, 'aria-hidden': 'true' }),
				element('span', { class: 'mm-name', text: lane.displayName }),
				element('span', { class: `badge ${lane.status}`, text: lane.status }),
			]),
			element('span', { class: 'mm-sub', text: subtitle.filter(Boolean).join(' · ') || '–' }),
			element('span', { class: 'mm-time' }, [
				element('time', { datetime: isoTime(start), text: formatClock(start) }),
				running ? ' → now' : [' → ', element('time', { datetime: isoTime(end), text: formatClock(end) })],
				element('span', { class: 'mm-duration', text: ` · ${formatDuration(start === undefined || end === undefined ? undefined : end - start)}` }),
			].flat()),
			element(
				'span',
				{ class: 'mm-stats' },
				stats.map((stat) => (Array.isArray(stat) ? element('span', { class: `mm-stat ${stat[1]}`, title: stat[2], text: stat[0] }) : element('span', { class: 'mm-stat', text: stat }))),
			),
			sparkline(calls, start, end, callStatus),
		],
	);
}

function flaggedSkillStat(skills, flaggedSkills) {
	const names = [...new Set(skills.map((skill) => skill.folder ?? skill.name))].filter((name) => flaggedSkills[name]);
	if (names.length === 0) {
		return undefined;
	}
	return [`⚠ ${pluralize(names.length, 'flagged skill')}`, 'warn', `Flagged in Skill health: ${names.join(', ')}`];
}

function cardSpan(lane, calls, turns, now) {
	if (lane.id !== 'main') {
		return { start: lane.start, end: lane.status === 'running' ? now : (lane.end ?? now) };
	}
	const times = [...calls.flatMap((call) => [call.start, call.end ?? now]), ...turns.map((turn) => turn.time)].filter((time) => time !== undefined);
	if (times.length === 0) {
		return { start: lane.start, end: lane.end };
	}
	return { start: Math.min(...times), end: lane.status === 'running' ? now : Math.max(...times) };
}

function sparkline(calls, start, end, callStatus) {
	const span = Math.max(1, (end ?? start ?? 0) - (start ?? 0));
	const ticks = calls
		.filter((call) => call.start !== undefined && start !== undefined)
		.map((call) => {
			const x = ((call.start - start) / span) * SPARK_WIDTH;
			const width = Math.max(MIN_TICK_WIDTH, (((call.end ?? end) - call.start) / span) * SPARK_WIDTH);
			return svgElement('rect', { class: `spark-tick status-${callStatus(call)}`, x: Math.max(0, Math.min(SPARK_WIDTH - MIN_TICK_WIDTH, x)), y: 0, width: Math.min(width, SPARK_WIDTH), height: SPARK_HEIGHT, rx: 1 });
		});
	return svgElement('svg', { class: 'mm-spark', viewBox: `0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' }, [
		svgElement('rect', { class: 'spark-track', x: 0, y: 0, width: SPARK_WIDTH, height: SPARK_HEIGHT, rx: 2 }),
		...ticks,
	]);
}

export function drawMindMapLinks(canvas, svg) {
	// The overlay is inside the canvas, so collapse it first or the canvas keeps its previous size.
	svg.setAttribute('width', 0);
	svg.setAttribute('height', 0);
	const origin = canvas.getBoundingClientRect();
	const cards = new Map([...canvas.querySelectorAll('.mm-card')].map((card) => [card.dataset.laneId, card]));
	const box = (card) => {
		const rect = card.getBoundingClientRect();
		return { left: rect.left - origin.left, right: rect.right - origin.left, top: rect.top - origin.top, bottom: rect.bottom - origin.top, cy: rect.top - origin.top + rect.height / 2 };
	};
	const shared = [];
	const branches = [];
	for (const card of cards.values()) {
		const parent = cards.get(card.dataset.parentId);
		if (!parent) {
			continue;
		}
		const link = linkPath(box(parent), box(card));
		// Siblings overlap on the trunk, so it stays neutral and only each child's own branch shows its status.
		shared.push(svgElement('path', { class: 'mm-link', d: link.full }));
		branches.push(svgElement('path', { class: `mm-link mm-branch status-${statusOf(card)}`, d: link.branch }));
	}
	svg.setAttribute('width', canvas.scrollWidth);
	svg.setAttribute('height', canvas.scrollHeight);
	svg.replaceChildren(...shared, ...branches);
}

function linkPath(from, to) {
	if (to.left >= from.right - 2) {
		if (Math.abs(to.cy - from.cy) < 1) {
			const straight = `M${from.right},${from.cy} H${to.left}`;
			return { full: straight, branch: straight };
		}
		// Siblings share one trunk so a wide fan reads as a single branch instead of a bundle of curves.
		const trunkX = from.right + Math.min(TRUNK_OFFSET, (to.left - from.right) / 2);
		const radius = Math.min(STACK_TURN_RADIUS, Math.abs(to.cy - from.cy) / 2);
		const direction = to.cy > from.cy ? 1 : -1;
		const branch = `M${trunkX},${to.cy - direction * radius} Q${trunkX},${to.cy} ${trunkX + radius},${to.cy} H${to.left}`;
		return {
			full: [`M${from.right},${from.cy}`, `H${trunkX - radius}`, `Q${trunkX},${from.cy} ${trunkX},${from.cy + direction * radius}`, `V${to.cy - direction * radius}`].join(' '),
			branch,
		};
	}
	// Stacked (narrow) layout: drop down from the parent, then curve into the child's left edge.
	const x = from.left + 14;
	const turnY = Math.max(from.bottom, to.cy - STACK_TURN_RADIUS);
	return {
		full: `M${x},${from.bottom} V${turnY}`,
		branch: `M${x},${turnY} Q${x},${to.cy} ${x + STACK_TURN_RADIUS},${to.cy} H${to.left}`,
	};
}

function statusOf(card) {
	return [...card.classList].find((name) => name.startsWith('status-'))?.slice('status-'.length) ?? 'idle';
}


function isoTime(time) {
	return time === undefined ? undefined : new Date(time).toISOString();
}
