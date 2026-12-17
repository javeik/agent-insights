import { CanvasError } from '@github/copilot-sdk/extension';
import { COST_BASIS, creditsToEur, filterCalls, groupByAccess, isActiveAgent, summarizeAgents, summarizeModels } from '../public/usageModel.mjs';
import { peekSkillHealth, subscribeSkillHealth } from './skillHealthStore.mjs';
import { applyEvent, createTimeline, findLanes, snapshotTimeline, summarizeLanes } from './timeline.mjs';

const PUBLISH_DELAY_MS = 250;

// Session data is kept in memory only and dropped when the canvas closes; nothing is written to disk.
function createSessionCanvas(server, { kind, title, buildActions }) {
	const instances = new Map();

	function schedulePublish(instance) {
		if (instance.publishTimer) {
			return;
		}
		instance.publishTimer = setTimeout(() => {
			instance.publishTimer = undefined;
			server.publish(instance.token, { type: 'data', data: snapshot(instance) });
		}, PUBLISH_DELAY_MS);
	}

	function snapshot(instance) {
		const timeline = snapshotTimeline(instance.timeline);
		return {
			sessionId: instance.sessionId,
			root: instance.root,
			loaded: instance.loaded,
			error: instance.error,
			...timeline,
			skillHealth: flaggedSkills(instance.root, timeline.skills),
		};
	}

	async function load(instance) {
		instance.timeline = createTimeline();
		instance.loaded = false;
		instance.error = undefined;
		const buffered = [];
		instance.onLiveEvent = (event) => buffered.push(event);
		try {
			for (const event of await instance.session.getEvents()) {
				applyEvent(instance.timeline, event);
			}
		} catch (error) {
			instance.error = `Could not read session history: ${error.message}`;
		}
		for (const event of buffered) {
			applyEvent(instance.timeline, event);
		}
		instance.onLiveEvent = (event) => {
			if (applyEvent(instance.timeline, event)) {
				schedulePublish(instance);
			}
		};
		instance.loaded = true;
		schedulePublish(instance);
	}

	async function dispose(instance) {
		clearTimeout(instance.publishTimer);
		instance.unsubscribe?.();
		instance.unsubscribeHealth?.();
		instance.timeline = createTimeline();
		await server.unregister(instance.token);
	}

	function requireInstance(instanceId) {
		const instance = instances.get(instanceId);
		if (!instance) {
			throw new CanvasError('not_open', `${title} instance "${instanceId}" is not open.`);
		}
		return instance;
	}

	const context = {
		requireInstance,
		load,
		snapshot,
		select: (instance, message) => server.publish(instance.token, { type: 'select', ...message }),
	};

	return {
		async open({ instanceId, session, workingDirectory }) {
			if (!session) {
				throw new CanvasError('no_session', `The ${title.toLowerCase()} needs an active session.`);
			}
			const existing = instances.get(instanceId);
			if (existing?.sessionId === session.sessionId) {
				return { url: existing.url, title };
			}
			if (existing) {
				instances.delete(instanceId);
				await dispose(existing);
			}
			const instance = { session, sessionId: session.sessionId, root: workingDirectory, timeline: createTimeline(), loaded: false };
			Object.assign(
				instance,
				await server.register({
					kind,
					getData: () => snapshot(instance),
					onRefresh: () => load(instance),
				}),
			);
			instance.unsubscribe = session.on((event) => instance.onLiveEvent?.(event));
			if (instance.root) {
				instance.unsubscribeHealth = subscribeSkillHealth(instance.root, (state) => {
					if (!state.progressOnly) {
						schedulePublish(instance);
					}
				});
			}
			instances.set(instanceId, instance);
			await load(instance);
			if (instance.error) {
				session.log?.('Agent insights could not read the session history.', { level: 'warning' });
			}
			return { url: instance.url, title };
		},

		async onClose({ instanceId }) {
			const instance = instances.get(instanceId);
			instances.delete(instanceId);
			if (instance) {
				await dispose(instance);
			}
		},

		actions: buildActions(context),
	};
}

// Health of the skills this session used, from an analysis the Agent Map already ran; the timeline never starts one itself.
function flaggedSkills(root, skills) {
	const result = root ? peekSkillHealth(root).result : undefined;
	if (!result) {
		return {};
	}
	const flagged = {};
	for (const name of new Set(skills.map((skill) => skill.folder ?? skill.name))) {
		const skill = result.skills.find((candidate) => candidate.name === name);
		if (skill && (skill.health === 'stale' || skill.warnings > 0)) {
			flagged[name] = { health: skill.health, flags: skill.flags, issues: skill.issues.length };
		}
	}
	return flagged;
}

function resolveLane(instance, name) {
	const query = typeof name === 'string' ? name.trim() : '';
	if (!query) {
		throw new CanvasError('invalid_input', 'Provide the agent name, display name, agent type or lane id.');
	}
	const matches = findLanes(instance.timeline, query);
	if (matches.length === 0) {
		throw new CanvasError('not_found', `No agent lane matches "${query}".`);
	}
	return matches[matches.length - 1];
}

export function createTimelineCanvas(server) {
	return createSessionCanvas(server, {
		kind: 'timeline',
		title: 'Agent timeline',
		buildActions: ({ requireInstance, load, select }) => ({
			async get_summary({ instanceId }) {
				const instance = requireInstance(instanceId);
				return { sessionId: instance.sessionId, turns: instance.timeline.turns.length, lanes: summarizeLanes(instance.timeline) };
			},
			async select_agent({ instanceId, input }) {
				const instance = requireInstance(instanceId);
				const lane = resolveLane(instance, input?.name);
				select(instance, { laneId: lane.id });
				return summarizeLanes(instance.timeline).find((summary) => summary.laneId === lane.id);
			},
			async refresh({ instanceId }) {
				const instance = requireInstance(instanceId);
				await load(instance);
				return { lanes: instance.timeline.lanes.size, toolCalls: instance.timeline.calls.size, historyLoaded: !instance.error };
			},
		}),
	});
}

// Action results are saved in the chat history, so they carry counts and names but never commands, paths or URLs.
export function createUsageCanvas(server) {
	return createSessionCanvas(server, {
		kind: 'usage',
		title: 'Tools and usage',
		buildActions: ({ requireInstance, load, snapshot, select }) => ({
			async get_tool_access({ instanceId, input }) {
				const instance = requireInstance(instanceId);
				const data = snapshot(instance);
				const lane = input?.agent === undefined ? undefined : resolveLane(instance, input.agent);
				return {
					agent: lane?.displayName ?? 'all agents',
					groups: groupByAccess(filterCalls(data, { laneId: lane?.id })).map((group) => ({
						category: group.label,
						calls: group.calls,
						changingCalls: group.changing,
						failedCalls: group.failed,
						tools: group.tools.map(({ name, calls, failed, mode, modeSource }) => ({ name, calls, failed, mode, modeSource })),
						distinctTargets: Object.fromEntries(group.resources.map((resource) => [resource.label, resource.values.length])),
					})),
				};
			},
			async get_usage({ instanceId }) {
				const instance = requireInstance(instanceId);
				const data = snapshot(instance);
				const permissions = {};
				for (const permission of data.usage.permissions) {
					const key = `${permission.kind}: ${permission.result ?? 'pending'}`;
					permissions[key] = (permissions[key] ?? 0) + 1;
				}
				return {
					totals: { ...data.usage.totals, estimatedCostEur: creditsToEur(data.usage.totals.aiCredits) },
					costBasis: COST_BASIS,
					models: summarizeModels(data, data.calls),
					agents: summarizeAgents(data, data.calls)
						.filter(isActiveAgent)
						.map(({ usage, ...agent }) => agent),
					permissions,
				};
			},
			async select_agent({ instanceId, input }) {
				const instance = requireInstance(instanceId);
				const lane = resolveLane(instance, input?.name);
				select(instance, { laneId: lane.id });
				const data = snapshot(instance);
				return summarizeAgents(data, data.calls)
					.map(({ usage, ...agent }) => agent)
					.find((agent) => agent.laneId === lane.id);
			},
			async refresh({ instanceId }) {
				const instance = requireInstance(instanceId);
				await load(instance);
				return { toolCalls: instance.timeline.calls.size, historyLoaded: !instance.error };
			},
		}),
	});
}
