import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentChildren } from '../public/mindMap.js';
import { buildTimeScale, packRows } from '../public/timeScale.js';
import { applyEvent, createTimeline, findLanes, snapshotTimeline, summarizeLanes } from '../lib/timeline.mjs';

const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds)).toISOString();
let nextId = 0;
const event = (type, seconds, data, agentId) => ({ id: `event-${(nextId += 1)}`, type, timestamp: at(seconds), data, agentId });

function sampleTimeline() {
	const timeline = createTimeline();
	const events = [
		event('user.message', 0, { content: 'Fix the failing test' }),
		event('tool.execution_start', 1, { toolCallId: 'task-1', toolName: 'task', toolTitle: 'Explore', arguments: { prompt: 'x' } }),
		event('subagent.started', 2, { toolCallId: 'task-1', agentName: 'explore', agentDisplayName: 'Finder', agentType: 'explore', model: 'm1' }, 'sub-1'),
		event('user.message', 2, { content: 'Subagent prompt' }, 'sub-1'),
		event('tool.execution_start', 3, { toolCallId: 'grep-1', toolName: 'grep' }, 'sub-1'),
		event('tool.execution_complete', 4, { toolCallId: 'grep-1', success: false, error: { message: 'boom' } }, 'sub-1'),
		event('skill.invoked', 5, { name: 'debugging' }, 'sub-1'),
		event('subagent.completed', 6, { toolCallId: 'task-1', agentName: 'explore', agentDisplayName: 'Finder', totalTokens: 1200, durationMs: 4000 }, 'sub-1'),
		event('tool.execution_complete', 7, { toolCallId: 'task-1', success: true }),
		event('session.idle', 8, {}),
	];
	for (const item of events) {
		applyEvent(timeline, item);
	}
	return { timeline, events };
}

describe('timeline reducer', () => {
	it('attributes tool calls and skills to the subagent lane spawned by the task call', () => {
		const { timeline } = sampleTimeline();
		const snapshot = snapshotTimeline(timeline);

		assert.deepEqual(
			snapshot.lanes.map((lane) => [lane.id, lane.depth, lane.parentId, lane.status]),
			[
				['main', 0, undefined, 'idle'],
				['sub-1', 1, 'main', 'completed'],
			],
		);
		const grep = snapshot.calls.find((call) => call.id === 'grep-1');
		assert.equal(grep.laneId, 'sub-1');
		assert.equal(grep.success, false);
		assert.equal(grep.error, 'boom');
		assert.equal(snapshot.calls.find((call) => call.id === 'task-1').spawnsLaneId, 'sub-1');
		assert.deepEqual(snapshot.skills.map((skill) => [skill.laneId, skill.name]), [['sub-1', 'debugging']]);
		assert.deepEqual(snapshot.turns.map((turn) => turn.text), ['Fix the failing test']);
	});

	it('ignores replayed events and summarizes lanes', () => {
		const { timeline, events } = sampleTimeline();
		assert.equal(applyEvent(timeline, events[4]), false);

		const finder = summarizeLanes(timeline).find((lane) => lane.laneId === 'sub-1');
		assert.equal(finder.toolCalls, 1);
		assert.equal(finder.failedToolCalls, 1);
		assert.equal(finder.totalTokens, 1200);
		assert.equal(finder.parent, 'Main agent');
		assert.deepEqual(finder.skills, ['debugging']);
		assert.deepEqual(findLanes(timeline, 'finder').map((lane) => lane.id), ['sub-1']);
	});

	it('marks lanes that never finished as unfinished when the session shuts down', () => {
		const timeline = createTimeline();
		applyEvent(timeline, event('subagent.started', 1, { toolCallId: 't', agentName: 'explore' }, 'sub-x'));
		applyEvent(timeline, event('session.shutdown', 2, {}));
		assert.equal(snapshotTimeline(timeline).lanes.find((lane) => lane.id === 'sub-x').status, 'unfinished');
	});

	it('keeps a completion that arrives before its start', () => {
		const timeline = createTimeline();
		applyEvent(timeline, event('tool.execution_complete', 2, { toolCallId: 'late', success: true }));
		applyEvent(timeline, event('tool.execution_start', 1, { toolCallId: 'late', toolName: 'view' }));
		const call = snapshotTimeline(timeline).calls[0];
		assert.deepEqual([call.toolName, call.success, call.end - call.start], ['view', true, 1000]);
	});
});

describe('buildTimeScale', () => {
	it('compresses idle gaps longer than the threshold into fixed-width breaks', () => {
		const scale = buildTimeScale(
			[
				[0, 10_000],
				[100_000, 110_000],
			],
			{ width: 220, compress: true, gapMs: 15_000, breakPx: 20, padding: 0 },
		);
		assert.equal(scale.segments.length, 2);
		assert.equal(scale.toX(10_000), 100);
		assert.equal(scale.toX(100_000), 120);
		assert.equal(scale.toX(110_000), 220);
		assert.equal(scale.gaps[0].durationMs, 90_000);
	});

	it('keeps time linear when compression is off', () => {
		const scale = buildTimeScale(
			[
				[0, 10_000],
				[100_000, 110_000],
			],
			{ width: 220, compress: false, gapMs: 15_000, breakPx: 20, padding: 0 },
		);
		assert.equal(scale.segments.length, 1);
		assert.equal(scale.toX(55_000), 110);
	});
});

describe('packRows', () => {
	it('stacks overlapping spans and reuses free rows, capped at the maximum', () => {
		const rows = packRows(
			[
				{ x0: 0, x1: 10 },
				{ x0: 5, x1: 15 },
				{ x0: 6, x1: 20 },
				{ x0: 12, x1: 14 },
				{ x0: 21, x1: 22 },
			],
			2,
		);
		assert.deepEqual(rows, [0, 1, 0, 1, 0]);
	});
});

describe('agentChildren', () => {
	it('nests subagents under their nearest visible ancestor, falling back to the main agent', () => {
		const allLanes = [
			{ id: 'main' },
			{ id: 'a', parentId: 'main' },
			{ id: 'hidden', parentId: 'a' },
			{ id: 'b', parentId: 'hidden' },
			{ id: 'c', parentId: 'unknown' },
		];
		const visibleLanes = allLanes.filter((lane) => lane.id !== 'hidden');
		const children = agentChildren(visibleLanes, allLanes);
		assert.deepEqual(
			[...children.entries()].map(([parentId, kids]) => [parentId, kids.map((kid) => kid.id)]),
			[
				['main', ['a', 'c']],
				['a', ['b']],
			],
		);
	});
});
