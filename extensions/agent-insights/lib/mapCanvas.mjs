import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { CanvasError } from '@github/copilot-sdk/extension';
import { scanWorkspace } from './agentMap.mjs';
import { DEFAULT_DAYS } from './skillHealth.mjs';
import { loadSkillHealth, peekSkillHealth, subscribeSkillHealth } from './skillHealthStore.mjs';

const DAY_MS = 86_400_000;

export function createMapCanvas(server) {
	const instances = new Map();

	async function scan(root) {
		try {
			return await scanWorkspace(root);
		} catch {
			throw new CanvasError('scan_failed', 'Could not scan the agent and skill folders.');
		}
	}

	async function rescan(instance) {
		instance.data = await scan(instance.root);
		server.publish(instance.token, { type: 'data', data: instance.data });
		return instance.data;
	}

	// Candidate ids are random per analysis so they reveal nothing about the commands behind them, and sharing never carries over to a new result.
	function syncResult(instance) {
		const result = peekSkillHealth(instance.root).result;
		if (result !== instance.result) {
			instance.result = result;
			instance.shared.clear();
			instance.ids = new Map((result?.candidates ?? []).map((candidate) => [`${candidate.kind}-${randomBytes(6).toString('hex')}`, candidate]));
		}
		return result;
	}

	function publicResult(instance) {
		const result = syncResult(instance);
		if (!result) {
			return undefined;
		}
		const idOf = new Map([...instance.ids].map(([id, candidate]) => [candidate, id]));
		return {
			...result,
			candidates: result.candidates.map((candidate) => ({ ...candidate, id: idOf.get(candidate) })),
			skills: result.skills.map((skill) => ({ ...skill, notLoadedCandidates: result.candidates.filter((candidate) => skill.notLoadedCandidates.includes(candidate.id)).map((candidate) => idOf.get(candidate)) })),
		};
	}

	function healthPayload(instance) {
		const state = peekSkillHealth(instance.root);
		let status = 'idle';
		if (state.running) status = 'running';
		else if (state.error) status = 'error';
		else if (state.result) status = 'ready';
		return { status, progress: state.progress, error: state.error, days: DEFAULT_DAYS, result: publicResult(instance), shared: [...instance.shared] };
	}

	function publishHealth(instance, state) {
		if (state?.progressOnly) {
			server.publish(instance.token, { type: 'skills-progress', running: state.running, progress: state.progress });
			return;
		}
		server.publish(instance.token, { type: 'skills', data: healthPayload(instance) });
	}

	function watchHealth(instance) {
		instance.unsubscribeHealth?.();
		instance.unsubscribeHealth = subscribeSkillHealth(instance.root, (state) => publishHealth(instance, state));
	}

	async function healthResult(instance, { force = false } = {}) {
		try {
			await loadSkillHealth(instance.root, { force });
		} catch {
			throw new CanvasError('analysis_failed', 'Could not analyse skill usage.');
		}
		const result = syncResult(instance);
		if (!result) {
			throw new CanvasError('analysis_failed', 'Could not analyse skill usage.');
		}
		return result;
	}

	function requireInstance(instanceId) {
		const instance = instances.get(instanceId);
		if (!instance?.data) {
			throw new CanvasError('not_open', `Agent map instance "${instanceId}" is not open.`);
		}
		return instance;
	}

	return {
		async open({ instanceId, input, workingDirectory }) {
			const root = await resolveRoot(input, workingDirectory);
			const data = await scan(root);
			let instance = instances.get(instanceId);
			if (!instance) {
				instance = { root, data, shared: new Set(), ids: new Map(), result: undefined };
				Object.assign(
					instance,
					await server.register({
						kind: 'map',
						getData: () => instance.data,
						onRefresh: () => rescan(instance),
						get: {
							// Analysis starts the first time the Skill health tab asks for it, not on every map open.
							skills: () => {
								const state = peekSkillHealth(instance.root);
								if (!state.result && !state.running) {
									loadSkillHealth(instance.root).catch(() => {});
								}
								return healthPayload(instance);
							},
						},
						post: {
							analyse: () => {
								loadSkillHealth(instance.root, { force: true }).catch(() => {});
								return healthPayload(instance);
							},
							share: (body) => {
								if (typeof body?.id !== 'string') {
									throw new Error('Unknown candidate');
								}
								syncResult(instance);
								if (body.shared === false) {
									instance.shared.delete(body.id);
								} else if (instance.ids.has(body.id)) {
									instance.shared.add(body.id);
								} else {
									throw new Error('Unknown candidate');
								}
								publishHealth(instance);
								return healthPayload(instance);
							},
						},
					}),
				);
				instances.set(instanceId, instance);
				watchHealth(instance);
			}
			if (instance.root !== root) {
				Object.assign(instance, { root, result: undefined, ids: new Map() });
				instance.shared.clear();
				watchHealth(instance);
			}
			Object.assign(instance, { root, data });
			server.publish(instance.token, { type: 'data', data });
			return { url: instance.url, title: `Agent map · ${path.basename(root)}` };
		},

		async onClose({ instanceId }) {
			const instance = instances.get(instanceId);
			instances.delete(instanceId);
			if (instance) {
				instance.unsubscribeHealth?.();
				await server.unregister(instance.token);
			}
		},

		// Action results are saved in the chat history, so they leave out file paths, commands and message text.
		actions: {
			async get_skill_health({ instanceId }) {
				const instance = requireInstance(instanceId);
				await healthResult(instance);
				return summarizeHealth(publicResult(instance), instance.shared);
			},

			async refresh_skill_health({ instanceId }) {
				const instance = requireInstance(instanceId);
				const result = await healthResult(instance, { force: true });
				return { sessionsAnalysed: result.sessionsAnalysed, skills: result.skills.length, candidates: result.candidates.length };
			},

			async select_skill({ instanceId, input }) {
				const instance = requireInstance(instanceId);
				const name = typeof input?.name === 'string' ? input.name.trim().toLowerCase() : '';
				if (!name) {
					throw new CanvasError('invalid_input', 'Provide the skill name to select.');
				}
				const result = await healthResult(instance);
				const skill = result.skills.find((candidate) => candidate.name === name);
				if (!skill) {
					throw new CanvasError('not_found', `No skill named "${input.name}" in .github/skills.`);
				}
				server.publish(instance.token, { type: 'select-skill', name: skill.name });
				return summarizeSkill(skill, result.computedAt);
			},

			async get_skill_candidate_evidence({ instanceId, input }) {
				const instance = requireInstance(instanceId);
				const id = typeof input?.id === 'string' ? input.id.trim() : '';
				syncResult(instance);
				const candidate = instance.ids.get(id);
				if (!candidate) {
					throw new CanvasError('not_found', `No skill candidate with id "${id}". Call get_skill_health for the current ids.`);
				}
				if (!instance.shared.has(id)) {
					throw new CanvasError('not_shared', 'This candidate has not been shared. Ask the user to review it and click "Share with agent" in the Skill health tab first.');
				}
				return {
					id,
					kind: candidate.kind,
					title: candidate.title,
					sessions: candidate.sessions,
					runs: candidate.runs,
					failures: candidate.failures,
					relatedSkills: candidate.relatedSkills,
					suggestedName: candidate.suggestedName,
					draftPath: `.github/skills/${candidate.suggestedName}/SKILL.md`,
					examples: candidate.evidence.examples,
					requests: candidate.evidence.requests,
					note: 'Examples are masked and clipped. Only create the draft file if the user asks for it, and leave it uncommitted for their review.',
				};
			},

			async refresh({ instanceId }) {
				const data = await rescan(requireInstance(instanceId));
				return {
					agents: data.agents.length,
					skills: data.skills.length,
					edges: data.edges.length,
					warnings: data.warnings.length,
				};
			},

			async select_node({ instanceId, input }) {
				const instance = requireInstance(instanceId);
				const name = typeof input?.name === 'string' ? input.name.trim().toLowerCase() : '';
				if (!name) {
					throw new CanvasError('invalid_input', 'Provide the agent or skill name to select.');
				}
				const nodes = [...instance.data.agents, ...instance.data.skills];
				const node = nodes.find((candidate) =>
					[candidate.name, candidate.slug, candidate.id].some((value) => value.toLowerCase() === name),
				);
				if (!node) {
					throw new CanvasError('not_found', `No agent or skill named "${input.name}".`);
				}
				server.publish(instance.token, { type: 'select', nodeId: node.id });
				const nameOf = (id) => nodes.find((candidate) => candidate.id === id)?.name ?? id;
				return {
					id: node.id,
					kind: node.kind,
					name: node.name,
					description: node.description,
					...(node.kind === 'agent'
						? { tools: node.tools, model: node.model, mandatory: node.mandatory, userInvocable: node.userInvocable, modelInvocable: node.modelInvocable }
						: {}),
					outgoing: instance.data.edges.filter((edge) => edge.from === node.id).map((edge) => ({ kind: edge.kind, to: nameOf(edge.to) })),
					incoming: instance.data.edges.filter((edge) => edge.to === node.id).map((edge) => ({ kind: edge.kind, from: nameOf(edge.from) })),
				};
			},
		},
	};
}

function summarizeHealth(result, shared) {
	return {
		days: result.days,
		sessionsAnalysed: result.sessionsAnalysed,
		sessionsWithSkills: result.sessionsWithSkills,
		skills: result.skills.map((skill) => summarizeSkill(skill, result.computedAt)),
		deadReferences: result.deadReferences.map((entry) => ({ name: entry.name, pastSessions: entry.sessions, referencedByFiles: entry.referencedBy.length })),
		loadedTogether: result.coLoaded.map((pair) => ({ skills: pair.skills, sessions: pair.sessions })),
		candidates: result.candidates.map((candidate) => ({
			id: candidate.id,
			kind: candidate.kind,
			sessions: candidate.sessions,
			runs: candidate.runs,
			failures: candidate.failures,
			score: candidate.score,
			relatedSkills: candidate.relatedSkills,
			sharedWithAgent: shared.has(candidate.id),
		})),
	};
}

function summarizeSkill(skill, now) {
	const issueCounts = {};
	for (const issue of skill.issues) {
		issueCounts[issue.kind] = (issueCounts[issue.kind] ?? 0) + 1;
	}
	return {
		name: skill.name,
		health: skill.health,
		sessions: skill.uses.sessions,
		invocations: skill.uses.invocations,
		reads: skill.uses.reads,
		subagentUses: skill.uses.subagentUses,
		lastUsedDaysAgo: skill.uses.lastUsedAt ? Math.floor((now - skill.uses.lastUsedAt) / DAY_MS) : undefined,
		flags: skill.flags,
		issueCounts,
		correctionRate: round(skill.behaviour?.correctionRate),
		failureRateAfter: round(skill.behaviour?.failureRateAfter),
		reachedCommitRate: round(skill.behaviour?.reachedCommitRate),
	};
}

function round(value) {
	return value === undefined ? undefined : Math.round(value * 100) / 100;
}

async function resolveRoot(input, workingDirectory) {
	const requested = input?.workspacePath;
	if (requested !== undefined && (typeof requested !== 'string' || !path.isAbsolute(requested))) {
		throw new CanvasError('invalid_input', 'workspacePath must be an absolute directory path.');
	}
	const root = requested ?? workingDirectory;
	if (!root) {
		throw new CanvasError('no_workspace', 'No workspace is available; pass workspacePath.');
	}
	const info = await stat(root).catch(() => undefined);
	if (!info?.isDirectory()) {
		throw new CanvasError('invalid_input', 'The workspace path is not a directory.');
	}
	return path.resolve(root);
}
