import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { splitFrontmatter } from './frontmatter.mjs';

const AGENT_SUFFIX = '.agent.md';
const SKILL_FILE = 'SKILL.md';
const SKILL_PATH_REFERENCE = /skills\/([a-z0-9][a-z0-9-]*)|\.\.\/([a-z0-9][a-z0-9-]*)\/SKILL\.md/gi;

export async function scanWorkspace(root) {
	const warnings = [];
	const agents = await readAgents(path.join(root, '.github', 'agents'), root, warnings);
	const skills = await readSkills(path.join(root, '.github', 'skills'), root, warnings);
	const edges = buildEdges(agents, skills, warnings);
	return {
		root,
		scannedAt: new Date().toISOString(),
		agents: agents.map(withoutBody),
		skills: skills.map(withoutBody),
		edges,
		warnings,
	};
}

async function readAgents(directory, root, warnings) {
	const entries = await listDirectory(directory, warnings);
	const agents = [];
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(AGENT_SUFFIX)) {
			continue;
		}
		const filePath = path.join(directory, entry.name);
		const text = await readText(filePath, warnings);
		if (text === undefined) {
			continue;
		}
		const { attributes, body } = splitFrontmatter(text);
		const slug = entry.name.slice(0, -AGENT_SUFFIX.length);
		const description = asText(attributes.description);
		agents.push({
			id: `agent:${slug}`,
			kind: 'agent',
			slug,
			file: path.relative(root, filePath),
			name: asText(attributes.name) || slug,
			description,
			tools: asList(attributes.tools),
			model: asList(attributes.model),
			target: asText(attributes.target),
			userInvocable: attributes['user-invocable'] !== false,
			modelInvocable: attributes['disable-model-invocation'] !== true,
			mandatory: /\bMANDATORY\b/.test(description),
			declaredAgents: asList(attributes.agents),
			handoffs: asList(attributes.handoffs)
				.map((handoff) => (typeof handoff === 'object' ? asText(handoff.agent) : asText(handoff)))
				.filter(Boolean),
			body,
		});
	}
	return agents.sort((left, right) => left.name.localeCompare(right.name));
}

async function readSkills(directory, root, warnings) {
	const entries = await listDirectory(directory, warnings);
	const skills = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const filePath = path.join(directory, entry.name, SKILL_FILE);
		const text = await readText(filePath, warnings, { optional: true });
		if (text === undefined) {
			continue;
		}
		const { attributes, body } = splitFrontmatter(text);
		skills.push({
			id: `skill:${entry.name}`,
			kind: 'skill',
			slug: entry.name,
			file: path.relative(root, filePath),
			name: asText(attributes.name) || entry.name,
			description: asText(attributes.description),
			body,
		});
	}
	return skills.sort((left, right) => left.name.localeCompare(right.name));
}

export function buildEdges(agents, skills, warnings = []) {
	const edges = new Map();
	const addEdge = (from, to, kind) => {
		if (from !== to) {
			edges.set(`${from}|${to}|${kind}`, { from, to, kind });
		}
	};

	const agentsByKey = new Map();
	for (const agent of agents) {
		agentsByKey.set(agent.name.toLowerCase(), agent);
		agentsByKey.set(agent.slug.toLowerCase(), agent);
	}
	const skillsBySlug = new Map(skills.map((skill) => [skill.slug.toLowerCase(), skill]));
	for (const skill of skills) {
		skillsBySlug.set(skill.name.toLowerCase(), skill);
	}

	for (const agent of agents) {
		for (const [names, kind] of [
			[agent.declaredAgents, 'declares'],
			[agent.handoffs, 'handoff'],
		]) {
			for (const name of names) {
				if (name === '*') {
					continue;
				}
				const target = agentsByKey.get(String(name).toLowerCase());
				if (target) {
					addEdge(agent.id, target.id, kind);
				} else {
					warnings.push(`${agent.file}: ${kind} target "${name}" is not an agent in .github/agents`);
				}
			}
		}
		for (const other of agents) {
			if (other !== agent && mentionsAgent(agent.body, other)) {
				addEdge(agent.id, other.id, 'mentions');
			}
		}
		for (const slug of skillReferences(agent.body)) {
			const skill = skillsBySlug.get(slug);
			if (skill) {
				addEdge(agent.id, skill.id, 'uses-skill');
			}
		}
	}

	for (const skill of skills) {
		for (const slug of skillReferences(skill.body)) {
			const target = skillsBySlug.get(slug);
			if (target) {
				addEdge(skill.id, target.id, 'references-skill');
			}
		}
	}

	return [...edges.values()];
}

function mentionsAgent(body, agent) {
	if (body.includes(`${agent.slug}${AGENT_SUFFIX}`)) {
		return true;
	}
	return new RegExp(`(?<![\\w-])${escapeRegExp(agent.name)}(?![\\w-])`).test(body);
}

function skillReferences(body) {
	const slugs = new Set();
	for (const match of body.matchAll(SKILL_PATH_REFERENCE)) {
		slugs.add((match[1] ?? match[2]).toLowerCase());
	}
	return slugs;
}

async function listDirectory(directory, warnings) {
	try {
		return await readdir(directory, { withFileTypes: true });
	} catch (error) {
		if (error.code !== 'ENOENT') {
			warnings.push(`Could not read ${directory}: ${error.message}`);
		}
		return [];
	}
}

async function readText(filePath, warnings, { optional = false } = {}) {
	try {
		return await readFile(filePath, 'utf8');
	} catch (error) {
		if (!(optional && error.code === 'ENOENT')) {
			warnings.push(`Could not read ${filePath}: ${error.message}`);
		}
		return undefined;
	}
}

function withoutBody({ body, ...rest }) {
	return rest;
}

function asText(value) {
	if (value === undefined || value === null || typeof value === 'object') {
		return '';
	}
	return String(value).trim();
}

function asList(value) {
	if (Array.isArray(value)) {
		return value.filter((item) => item !== '' && item !== undefined && item !== null);
	}
	const text = asText(value);
	return text ? [text] : [];
}

function escapeRegExp(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
