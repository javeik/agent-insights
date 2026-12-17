import { describeToolStart, emptyUsage, redactSecrets, redactValue, totalTokens } from '../public/usageModel.mjs';

export const MAIN_LANE_ID = 'main';
const ARGUMENT_PREVIEW_LENGTH = 400;
const TURN_TEXT_LENGTH = 90;
const SHORT_TEXT_LENGTH = 200;
const NANO_AIU_PER_CREDIT = 1e9;

export function createTimeline() {
	const timeline = {
		lanes: new Map(),
		calls: new Map(),
		skills: [],
		turns: [],
		permissions: new Map(),
		checkpointModels: new Map(),
		liveModels: new Map(),
		agentCredits: new Map(),
		liveTotalCredits: 0,
		totals: { premiumRequests: undefined, aiCredits: undefined, apiDurationMs: undefined, linesAdded: undefined, linesRemoved: undefined, filesModified: undefined },
		seenEventIds: new Set(),
		firstTime: undefined,
		lastTime: undefined,
	};
	timeline.lanes.set(MAIN_LANE_ID, {
		...newLane(MAIN_LANE_ID, undefined),
		parentId: undefined,
		name: 'main',
		displayName: 'Main agent',
		type: 'main',
		status: 'idle',
	});
	return timeline;
}

export function applyEvent(timeline, event) {
	if (!event || typeof event.type !== 'string') {
		return false;
	}
	if (event.id) {
		if (timeline.seenEventIds.has(event.id)) {
			return false;
		}
		timeline.seenEventIds.add(event.id);
	}
	const time = eventTime(event);
	if (time !== undefined) {
		timeline.firstTime = timeline.firstTime === undefined ? time : Math.min(timeline.firstTime, time);
		timeline.lastTime = timeline.lastTime === undefined ? time : Math.max(timeline.lastTime, time);
		const main = timeline.lanes.get(MAIN_LANE_ID);
		main.start = timeline.firstTime;
		main.end = timeline.lastTime;
	}
	const data = event.data ?? {};
	const laneId = event.agentId ?? MAIN_LANE_ID;

	switch (event.type) {
		case 'user.message':
			if (laneId !== MAIN_LANE_ID) {
				return false;
			}
			timeline.turns.push({ index: timeline.turns.length + 1, time, text: preview(data.content, TURN_TEXT_LENGTH) });
			setMainBusy(timeline, true);
			return true;
		case 'assistant.turn_start':
		case 'assistant.turn_end':
			if (laneId !== MAIN_LANE_ID) {
				return false;
			}
			setMainBusy(timeline, event.type === 'assistant.turn_start');
			return true;
		// session.idle is ephemeral and never appears in replayed history.
		case 'session.idle':
			setMainBusy(timeline, false);
			return true;
		case 'session.shutdown':
			setMainBusy(timeline, false);
			for (const lane of timeline.lanes.values()) {
				if (lane.status === 'running') {
					lane.status = 'unfinished';
				}
			}
			return true;
		case 'assistant.message':
			if (data.model && laneId === MAIN_LANE_ID) {
				timeline.lanes.get(MAIN_LANE_ID).model = data.model;
			}
			return false;
		case 'assistant.usage':
			applyUsage(timeline, ensureLane(timeline, laneId, time), data);
			return true;
		case 'session.usage_checkpoint':
			applyCheckpoint(timeline, data);
			return true;
		case 'subagent.started': {
			const spawnCall = timeline.calls.get(data.toolCallId);
			const lane = ensureLane(timeline, event.agentId ?? `tool:${data.toolCallId}`, time);
			Object.assign(lane, {
				parentId: spawnCall?.laneId ?? MAIN_LANE_ID,
				name: data.agentName ?? lane.name,
				displayName: data.agentDisplayName || data.agentName || lane.displayName,
				description: preview(data.agentDescription, SHORT_TEXT_LENGTH),
				type: data.agentType ?? data.agentName ?? 'subagent',
				model: data.model,
				executionMode: data.executionMode,
				start: time ?? lane.start,
				status: 'running',
				spawnCallId: data.toolCallId,
			});
			if (spawnCall) {
				spawnCall.spawnsLaneId = lane.id;
			}
			return true;
		}
		case 'subagent.completed':
		case 'subagent.failed': {
			const lane = ensureLane(timeline, event.agentId ?? `tool:${data.toolCallId}`, time);
			Object.assign(lane, {
				end: time,
				status: subagentStatus(event.type, data),
				error: data.error === undefined ? undefined : preview(data.error, SHORT_TEXT_LENGTH),
				model: data.model ?? lane.model,
				totalTokens: data.totalTokens,
				durationMs: data.durationMs,
			});
			return true;
		}
		case 'tool.execution_start': {
			ensureLane(timeline, laneId, time);
			const existing = timeline.calls.get(data.toolCallId);
			const described = describeToolStart(data);
			timeline.calls.set(data.toolCallId, {
				...existing,
				id: data.toolCallId,
				laneId,
				turn: timeline.turns.length || undefined,
				toolName: data.toolName ?? 'tool',
				title: preview(data.toolTitle, SHORT_TEXT_LENGTH),
				model: data.model || existing?.model,
				readOnly: typeof data.readOnly === 'boolean' ? data.readOnly : undefined,
				mcpServer: data.mcpServerName,
				mcpTool: data.mcpToolName,
				resources: described.resources,
				shell: described.shell,
				argumentsPreview: preview(data.arguments, ARGUMENT_PREVIEW_LENGTH),
				start: time,
				end: existing?.end,
				success: existing?.success,
			});
			return true;
		}
		case 'tool.execution_complete': {
			const call = timeline.calls.get(data.toolCallId) ?? {
				id: data.toolCallId,
				laneId,
				toolName: 'tool',
				title: '',
				start: time,
			};
			call.end = time;
			call.success = data.success !== false;
			const errorText = data.error?.message ?? (typeof data.error === 'string' ? data.error : undefined);
			call.error = errorText === undefined ? undefined : preview(errorText, SHORT_TEXT_LENGTH);
			call.model = call.model || data.model;
			if (Array.isArray(data.fileEdits) && data.fileEdits.length) {
				call.fileEdits = data.fileEdits.map((edit) => ({ path: preview(edit.path, SHORT_TEXT_LENGTH), kind: edit.kind }));
			}
			if (typeof data.shellExecution?.exitCode === 'number') {
				call.exitCode = data.shellExecution.exitCode;
			}
			timeline.calls.set(data.toolCallId, call);
			return true;
		}
		case 'skill.invoked':
			ensureLane(timeline, laneId, time);
			timeline.skills.push({
				laneId,
				name: data.name ?? 'skill',
				folder: /\.github\/skills\/([a-z0-9][a-z0-9-]*)\//.exec(String(data.path ?? ''))?.[1],
				time,
				trigger: preview(triggerText(data.trigger), SHORT_TEXT_LENGTH) || undefined,
			});
			return true;
		case 'permission.requested':
			timeline.permissions.set(data.requestId, {
				requestId: data.requestId,
				laneId: data.ownerAgentId ?? laneId,
				time,
				...describePermissionRequest(data.permissionRequest),
				result: undefined,
			});
			return true;
		case 'permission.completed': {
			const permission = timeline.permissions.get(data.requestId) ?? { requestId: data.requestId, laneId, time, kind: 'unknown', target: '' };
			permission.result = data.result?.kind ?? 'unknown';
			permission.decisionSource = data.decisionSource;
			permission.toolCallId = permission.toolCallId ?? data.toolCallId;
			timeline.permissions.set(data.requestId, permission);
			return true;
		}
		default:
			return false;
	}
}

export function snapshotTimeline(timeline) {
	return {
		firstTime: timeline.firstTime,
		lastTime: timeline.lastTime,
		lanes: orderedLanes(timeline),
		calls: [...timeline.calls.values()].sort((left, right) => (left.start ?? 0) - (right.start ?? 0)),
		skills: timeline.skills,
		turns: timeline.turns,
		usage: snapshotUsage(timeline),
	};
}

export function snapshotUsage(timeline) {
	const models = new Map();
	for (const [model, usage] of timeline.checkpointModels) {
		models.set(model, { ...usage, source: 'session' });
	}
	for (const [model, usage] of timeline.liveModels) {
		const merged = models.get(model) ?? { model, displayName: usage.displayName ?? model, ...emptyUsage(), source: 'live' };
		for (const key of Object.keys(emptyUsage())) {
			merged[key] += usage[key];
		}
		merged.premiumCost = (merged.premiumCost ?? 0) + (usage.premiumCost ?? 0);
		if (usage.aiCredits) {
			merged.aiCredits = (merged.aiCredits ?? 0) + usage.aiCredits;
		}
		models.set(model, merged);
	}
	const totals = { ...timeline.totals };
	if (totals.aiCredits !== undefined || timeline.liveTotalCredits > 0) {
		totals.aiCredits = (totals.aiCredits ?? 0) + timeline.liveTotalCredits;
	}
	return {
		models: [...models.values()],
		totals,
		agentCredits: Object.fromEntries(timeline.agentCredits),
		permissions: [...timeline.permissions.values()].sort((left, right) => (left.time ?? 0) - (right.time ?? 0)),
	};
}

export function summarizeLanes(timeline) {
	const callsByLane = new Map();
	for (const call of timeline.calls.values()) {
		const counts = callsByLane.get(call.laneId) ?? { toolCalls: 0, failedToolCalls: 0, runningToolCalls: 0 };
		counts.toolCalls += 1;
		if (call.success === false) {
			counts.failedToolCalls += 1;
		}
		if (call.end === undefined) {
			counts.runningToolCalls += 1;
		}
		callsByLane.set(call.laneId, counts);
	}
	return orderedLanes(timeline).map((lane) => {
		const parent = lane.parentId ? timeline.lanes.get(lane.parentId) : undefined;
		const counts = callsByLane.get(lane.id) ?? { toolCalls: 0, failedToolCalls: 0, runningToolCalls: 0 };
		return {
			laneId: lane.id,
			name: lane.name,
			displayName: lane.displayName,
			type: lane.type,
			parent: parent?.displayName,
			depth: lane.depth,
			model: lane.model,
			status: lane.status,
			durationMs: lane.durationMs ?? spanMs(lane),
			totalTokens: lane.totalTokens ?? lane.usage?.totalTokens,
			...counts,
			skills: timeline.skills.filter((skill) => skill.laneId === lane.id).map((skill) => skill.name),
		};
	});
}

export function findLanes(timeline, query) {
	const needle = query.trim().toLowerCase();
	return orderedLanes(timeline).filter((lane) =>
		[lane.id, lane.name, lane.displayName, lane.type].some((value) => value && String(value).toLowerCase() === needle),
	);
}

function applyUsage(timeline, lane, data) {
	const model = data.model ?? 'unknown';
	const delta = {
		requests: 1,
		inputTokens: data.inputTokens ?? 0,
		outputTokens: data.outputTokens ?? 0,
		cacheReadTokens: data.cacheReadTokens ?? 0,
		cacheWriteTokens: data.cacheWriteTokens ?? 0,
		reasoningTokens: data.reasoningTokens ?? 0,
	};
	const live = timeline.liveModels.get(model) ?? { model, displayName: data.modelDisplayName ?? model, ...emptyUsage(), premiumCost: 0 };
	lane.usage ??= { ...emptyUsage(), totalTokens: 0, models: [] };
	for (const [key, value] of Object.entries(delta)) {
		live[key] += value;
		lane.usage[key] += value;
	}
	live.premiumCost += typeof data.cost === 'number' ? data.cost : 0;
	const credits = typeof data.copilotUsage?.totalNanoAiu === 'number' ? data.copilotUsage.totalNanoAiu / NANO_AIU_PER_CREDIT : 0;
	live.aiCredits = (live.aiCredits ?? 0) + credits;
	lane.liveCredits = (lane.liveCredits ?? 0) + credits;
	timeline.liveTotalCredits += credits;
	lane.usage.totalTokens = totalTokens(lane.usage);
	if (!lane.usage.models.includes(model)) {
		lane.usage.models.push(model);
	}
	lane.model ??= model;
	timeline.liveModels.set(model, live);
}

function applyCheckpoint(timeline, data) {
	if (typeof data.totalPremiumRequests === 'number') {
		timeline.totals.premiumRequests = data.totalPremiumRequests;
	}
	// Each checkpoint already includes every model call made before it, so live counters restart from zero.
	if (typeof data.totalNanoAiu === 'number') {
		timeline.totals.aiCredits = data.totalNanoAiu / NANO_AIU_PER_CREDIT;
		timeline.liveTotalCredits = 0;
	}
	const accounting = data.accountingSnapshot;
	if (accounting?.agentMetrics && typeof accounting.agentMetrics === 'object') {
		timeline.agentCredits = new Map(
			Object.entries(accounting.agentMetrics)
				.filter(([, metric]) => typeof metric?.totalNanoAiu === 'number')
				.map(([key, metric]) => [key, metric.totalNanoAiu / NANO_AIU_PER_CREDIT]),
		);
		for (const lane of timeline.lanes.values()) {
			lane.liveCredits = 0;
		}
	}
	if (accounting) {
		timeline.totals.apiDurationMs = accounting.totalApiDurationMs ?? timeline.totals.apiDurationMs;
		timeline.totals.linesAdded = accounting.codeChanges?.linesAdded ?? timeline.totals.linesAdded;
		timeline.totals.linesRemoved = accounting.codeChanges?.linesRemoved ?? timeline.totals.linesRemoved;
		timeline.totals.filesModified = accounting.codeChanges?.filesModifiedCount ?? timeline.totals.filesModified;
	}
	if (!Array.isArray(data.providerModelMetrics)) {
		return;
	}
	timeline.checkpointModels = new Map(
		data.providerModelMetrics.map((entry) => {
			const usage = entry.metrics?.usage ?? {};
			return [
				entry.modelId,
				{
					model: entry.modelId,
					displayName: entry.modelDisplayName ?? entry.modelId,
					provider: entry.provider?.label,
					requests: entry.metrics?.requests?.count ?? 0,
					premiumCost: entry.metrics?.requests?.cost ?? 0,
					aiCredits: typeof entry.metrics?.totalNanoAiu === 'number' ? entry.metrics.totalNanoAiu / NANO_AIU_PER_CREDIT : undefined,
					inputTokens: usage.inputTokens ?? 0,
					outputTokens: usage.outputTokens ?? 0,
					cacheReadTokens: usage.cacheReadTokens ?? 0,
					cacheWriteTokens: usage.cacheWriteTokens ?? 0,
					reasoningTokens: usage.reasoningTokens ?? 0,
				},
			];
		}),
	);
	// The checkpoint already counts every call made before it.
	timeline.liveModels.clear();
}

function describePermissionRequest(request) {
	if (!request || typeof request !== 'object') {
		return { kind: 'unknown', target: '' };
	}
	const target = {
		shell: request.fullCommandText,
		write: request.fileName ?? request.resolvedPath,
		read: request.path ?? request.resolvedPath,
		mcp: request.serverName && request.toolName ? `${request.serverName}/${request.toolName}` : undefined,
		url: request.url,
		'custom-tool': request.toolName,
	}[request.kind];
	return {
		kind: request.kind ?? 'unknown',
		target: preview(target ?? request.intention ?? '', 160),
		readOnly: typeof request.readOnly === 'boolean' ? request.readOnly : undefined,
		toolCallId: request.toolCallId,
	};
}

function orderedLanes(timeline) {
	const children = new Map();
	for (const lane of timeline.lanes.values()) {
		if (lane.id === MAIN_LANE_ID) {
			continue;
		}
		const parentId = timeline.lanes.has(lane.parentId) ? lane.parentId : MAIN_LANE_ID;
		const siblings = children.get(parentId) ?? [];
		siblings.push(lane);
		children.set(parentId, siblings);
	}
	const ordered = [];
	const visited = new Set();
	const visit = (lane, depth) => {
		visited.add(lane.id);
		ordered.push({ ...lane, depth });
		const siblings = (children.get(lane.id) ?? []).sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
		for (const child of siblings) {
			if (!visited.has(child.id)) {
				visit(child, depth + 1);
			}
		}
	};
	visit(timeline.lanes.get(MAIN_LANE_ID), 0);
	return ordered;
}

function newLane(laneId, time) {
	return {
		id: laneId,
		parentId: MAIN_LANE_ID,
		name: 'subagent',
		displayName: `Agent ${laneId.slice(0, 8)}`,
		description: '',
		type: 'subagent',
		model: undefined,
		executionMode: undefined,
		start: time,
		end: undefined,
		status: 'running',
		error: undefined,
		totalTokens: undefined,
		durationMs: undefined,
		spawnCallId: undefined,
		usage: undefined,
		liveCredits: 0,
	};
}

function ensureLane(timeline, laneId, time) {
	let lane = timeline.lanes.get(laneId);
	if (!lane) {
		lane = newLane(laneId, time);
		timeline.lanes.set(laneId, lane);
	}
	return lane;
}

function setMainBusy(timeline, busy) {
	timeline.lanes.get(MAIN_LANE_ID).status = busy ? 'running' : 'idle';
}

function subagentStatus(type, data) {
	if (type === 'subagent.failed') {
		return 'failed';
	}
	return data.cancelled ? 'cancelled' : 'completed';
}

function spanMs(lane) {
	if (lane.start === undefined || lane.end === undefined) {
		return undefined;
	}
	return lane.end - lane.start;
}

function eventTime(event) {
	const parsed = Date.parse(event.occurredAt ?? event.timestamp ?? '');
	return Number.isNaN(parsed) ? undefined : parsed;
}

function triggerText(trigger) {
	if (!trigger) {
		return undefined;
	}
	return typeof trigger === 'string' ? trigger : (trigger.type ?? trigger.kind);
}

function preview(value, maxLength) {
	if (value === undefined || value === null) {
		return '';
	}
	const text = redactSecrets(typeof value === 'string' ? value : safeStringify(redactValue(value)));
	return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function safeStringify(value) {
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
