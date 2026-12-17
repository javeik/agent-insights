import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { scanWorkspace } from '../lib/agentMap.mjs';
import { splitFrontmatter } from '../lib/frontmatter.mjs';

describe('splitFrontmatter', () => {
	it('parses block lists, multi-line inline lists, booleans and lists of maps', () => {
		const { attributes, body } = splitFrontmatter(
			[
				'---',
				"name: 'Builder'",
				'description: >',
				'  Builds components',
				'  and hooks.',
				'tools:',
				'  - read',
				'  - edit',
				'other-tools:',
				'  [',
				"    'read',",
				"    'github/actions_get',",
				'  ]',
				'user-invocable: false',
				'handoffs:',
				'  - label: Review',
				'    agent: Reviewer',
				'    send: true',
				'---',
				'Body text',
			].join('\n'),
		);
		assert.equal(attributes.name, 'Builder');
		assert.equal(attributes.description, 'Builds components and hooks.');
		assert.deepEqual(attributes.tools, ['read', 'edit']);
		assert.deepEqual(attributes['other-tools'], ['read', 'github/actions_get']);
		assert.equal(attributes['user-invocable'], false);
		assert.deepEqual(attributes.handoffs, [{ label: 'Review', agent: 'Reviewer', send: true }]);
		assert.equal(body, 'Body text');
	});

	it('returns the whole text as body when there is no frontmatter', () => {
		assert.deepEqual(splitFrontmatter('# Title'), { attributes: {}, body: '# Title' });
	});
});

describe('scanWorkspace', () => {
	let root;

	before(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'agent-insights-'));
		await mkdir(path.join(root, '.github', 'agents'), { recursive: true });
		await mkdir(path.join(root, '.github', 'skills', 'interview'), { recursive: true });
		await mkdir(path.join(root, '.github', 'skills', 'draft-plan'), { recursive: true });
		await writeFile(
			path.join(root, '.github', 'agents', 'dev.agent.md'),
			"---\nname: 'Builder'\ndescription: Builds things.\nagents:\n  - Reviewer\n  - Ghost\n  - '*'\n---\nFollow [interview](../skills/interview/SKILL.md). Ask the Planner.\n",
		);
		await writeFile(
			path.join(root, '.github', 'agents', 'reviewer.agent.md'),
			"---\nname: 'Reviewer'\ndescription: MANDATORY — review every change.\ndisable-model-invocation: true\n---\nReview only.\n",
		);
		await writeFile(path.join(root, '.github', 'agents', 'planner.agent.md'), "---\nname: 'Planner'\n---\nPlan.\n");
		await writeFile(path.join(root, '.github', 'skills', 'interview', 'SKILL.md'), '---\nname: interview\n---\nThen use [draft-plan](../draft-plan/SKILL.md).\n');
		await writeFile(path.join(root, '.github', 'skills', 'draft-plan', 'SKILL.md'), '# Write plan\n');
	});

	after(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('builds agent, skill and cross-reference edges and reports unknown agents', async () => {
		const result = await scanWorkspace(root);

		assert.deepEqual(
			result.agents.map((agent) => agent.name),
			['Builder', 'Planner', 'Reviewer'],
		);
		const reviewer = result.agents.find((agent) => agent.slug === 'reviewer');
		assert.equal(reviewer.mandatory, true);
		assert.equal(reviewer.modelInvocable, false);
		assert.deepEqual(
			result.edges.map((edge) => `${edge.from}>${edge.to}:${edge.kind}`).sort(),
			[
				'agent:dev>agent:planner:mentions',
				'agent:dev>agent:reviewer:declares',
				'agent:dev>skill:interview:uses-skill',
				'skill:interview>skill:draft-plan:references-skill',
			],
		);
		assert.equal(result.warnings.length, 1);
		assert.match(result.warnings[0], /Ghost/);
	});

	it('returns empty results for a repository without agent folders', async () => {
		const empty = await mkdtemp(path.join(os.tmpdir(), 'agent-insights-empty-'));
		try {
			const result = await scanWorkspace(empty);
			assert.deepEqual([result.agents, result.skills, result.edges, result.warnings], [[], [], [], []]);
		} finally {
			await rm(empty, { recursive: true, force: true });
		}
	});
});
