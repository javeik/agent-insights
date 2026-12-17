import { stat } from 'node:fs/promises';
import path from 'node:path';
import { CanvasError } from '@github/copilot-sdk/extension';
import { scanWorkspace } from './agentMap.mjs';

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
				instance = { root, data };
				Object.assign(
					instance,
					await server.register({
						kind: 'map',
						getData: () => instance.data,
						onRefresh: () => rescan(instance),
					}),
				);
				instances.set(instanceId, instance);
			}
			Object.assign(instance, { root, data });
			server.publish(instance.token, { type: 'data', data });
			return { url: instance.url, title: `Agent map · ${path.basename(root)}` };
		},

		async onClose({ instanceId }) {
			const instance = instances.get(instanceId);
			instances.delete(instanceId);
			if (instance) {
				await server.unregister(instance.token);
			}
		},

		// Action results are saved in the chat history, so they leave out file paths.
		actions: {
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
