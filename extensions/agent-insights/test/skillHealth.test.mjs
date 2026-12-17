import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createFactsCollector } from '../lib/sessionFacts.mjs';
import { listRepoSessions, readSessionEvents } from '../lib/sessionHistory.mjs';
import { commandSignatures } from '../lib/skillCandidates.mjs';
import { computeSkillHealth, isCorrection } from '../lib/skillHealth.mjs';
import { checkStaleness, findDeadReferences, readRepoSkills } from '../lib/skillStaleness.mjs';

const ROOT = '/repo';
const NOW = Date.UTC(2026, 11, 17);
const at = (daysAgo, minute = 0) => new Date(NOW - daysAgo * 86_400_000 + minute * 60_000).toISOString();

function session(id, daysAgo, steps) {
	const collector = createFactsCollector({ id, root: ROOT });
	let minute = 0;
	let call = 0;
	for (const step of steps) {
		minute += 1;
		const timestamp = at(daysAgo, minute);
		if (step.user) {
			collector.add({ type: 'user.message', timestamp, data: { content: step.user } });
		} else if (step.invoke) {
			collector.add({ type: 'skill.invoked', timestamp, agentId: step.agent, data: { name: step.invoke, path: `${ROOT}/.github/skills/${step.invoke}/SKILL.md` } });
		} else if (step.read) {
			call += 1;
			collector.add({ type: 'tool.execution_start', timestamp, agentId: step.agent, data: { toolCallId: `${id}-${call}`, toolName: 'view', arguments: { path: `${ROOT}/.github/skills/${step.read}/SKILL.md` } } });
		} else if (step.run !== undefined) {
			call += 1;
			collector.add({ type: 'tool.execution_start', timestamp, agentId: step.agent, data: { toolCallId: `${id}-${call}`, toolName: 'bash', arguments: { command: step.run } } });
			collector.add({ type: 'tool.execution_complete', timestamp, agentId: step.agent, data: { toolCallId: `${id}-${call}`, success: true, shellExecution: { exitCode: step.exit ?? 0 } } });
		} else if (step.edit) {
			call += 1;
			collector.add({ type: 'tool.execution_start', timestamp, agentId: step.agent, data: { toolCallId: `${id}-${call}`, toolName: 'edit', arguments: { path: `${ROOT}/${step.edit}` } } });
			collector.add({ type: 'tool.execution_complete', timestamp, agentId: step.agent, data: { toolCallId: `${id}-${call}`, success: true } });
		}
	}
	return collector.finish();
}

const skill = (name, body = '') => ({ name, file: `.github/skills/${name}/SKILL.md`, dir: `${ROOT}/.github/skills/${name}`, body: `---\nname: ${name}\n---\n${body}`, description: '' });

describe('session facts', () => {
	it('records invocations and SKILL.md reads per agent, relative edits and masked commands', () => {
		const facts = session('s1', 1, [
			{ user: 'Fix it' },
			{ invoke: 'review' },
			{ read: 'write-tests', agent: 'sub-1' },
			{ edit: 'apps/web/a.ts' },
			{ run: 'curl -H "Authorization: Bearer secrettoken123" https://x', exit: 7 },
		]);
		assert.deepEqual(
			facts.uses.map((use) => [use.skill, use.kind, use.lane, use.turn]),
			[
				['review', 'invoke', 'main', 1],
				['write-tests', 'read', 'sub-1', 1],
			],
		);
		assert.deepEqual(facts.calls[1].files, ['apps/web/a.ts']);
		assert.doesNotMatch(facts.calls[2].command, /secrettoken123/);
		assert.equal(facts.calls[2].exitCode, 7);
	});

	it('ignores skills of other checkouts and searches or prompts that only mention a SKILL.md', () => {
		const collector = createFactsCollector({ id: 's2', root: ROOT });
		const start = (toolCallId, toolName, args) => collector.add({ type: 'tool.execution_start', timestamp: at(1), data: { toolCallId, toolName, arguments: args } });
		start('1', 'view', { path: '/other/repo/.github/skills/review/SKILL.md' });
		start('2', 'grep', { pattern: 'x', paths: `${ROOT}/.github/skills/review/SKILL.md` });
		start('3', 'task', { prompt: 'Read .github/skills/review/SKILL.md first' });
		start('4', 'bash', { command: `cat ${ROOT}/.github/skills/write-tests/SKILL.md` });
		collector.add({ type: 'skill.invoked', timestamp: at(1), data: { name: 'x', path: '/other/repo/.github/skills/review/SKILL.md' } });
		assert.deepEqual(collector.finish().uses.map((use) => use.skill), ['write-tests']);
	});
});

describe('commandSignatures', () => {
	it('normalises arguments, unwraps runners, respects quotes and skips routine or trivial commands', () => {
		const cases = {
			'pnpm --filter ./apps/x test:ci a.spec.tsx 2>&1 | grep -E "Tests|FAIL"': ['pnpm test:ci'],
			'npx prettier --write x.ts && pnpm --filter ./apps/x exec eslint --fix': ['prettier', 'eslint'],
			'timeout 60 pnpm exec tsc --noEmit > /tmp/out.log': ['tsc'],
			'docker exec bold_hermann psql -U postgres -c "select 1"': ['docker exec <arg> psql'],
			'git push origin HEAD && gh pr view 12 && gh pr create --base dev': ['gh pr create'],
			'OUT=$(pnpm exec tsc --noEmit)': ['tsc'],
			'cd apps && ls -la; if [ -f x ]; then echo a; else echo b; fi': [],
		};
		for (const [command, expected] of Object.entries(cases)) {
			assert.deepEqual(commandSignatures(command), expected, command);
		}
	});
});

describe('computeSkillHealth', () => {
	const skills = [
		skill('review', 'Run `docker exec <container> psql` to inspect.'),
		skill('write-tests'),
		skill('animation'),
		skill('broken'),
	];
	const sessions = [
		session('a', 2, [{ user: 'Implement X. Always use pnpm for scripts.' }, { run: 'docker exec db_1 psql -c "x"' }, { invoke: 'review' }, { read: 'write-tests', agent: 'sub' }, { user: 'No, that is wrong.' }]),
		session('b', 10, [{ user: 'Implement Y. Always use pnpm for scripts.' }, { run: 'docker exec db_1 psql -c "y"' }, { run: 'docker exec db_1 psql -c "z"' }, { invoke: 'review' }, { read: 'write-tests', agent: 'sub' }]),
		session('c', 20, [{ user: 'Implement Z. Always use pnpm for scripts.' }, { run: 'docker exec db_1 psql -c "w"' }, { run: 'docker exec db_1 psql -c "v"' }, { invoke: 'review' }, { read: 'write-tests', agent: 'sub' }, { run: 'vale lint docs', exit: 1 }, { run: 'vale lint docs' }]),
		session('d', 30, [{ user: 'Tidy' }, { invoke: 'plan-format' }, { run: 'vale lint docs', exit: 1 }, { run: 'vale lint docs' }, { run: 'vale lint docs' }]),
		session('e', 40, [{ user: 'Docs' }, { run: 'vale lint docs', exit: 1 }, { run: 'vale lint docs' }]),
		session('old', 200, [{ user: 'Old' }, { invoke: 'animation' }]),
	];
	const staleness = new Map([['broken', { issues: [{ kind: 'missing-link', severity: 'error', detail: 'gone.md' }], referencedPaths: [], lastEditedAt: undefined }]]);
	const result = computeSkillHealth({ skills, sessions, staleness, deadReferences: new Map([['plan-format', ['.github/agents/a.agent.md']]]), instructions: 'Run pnpm lint before committing.', now: NOW, days: 90, root: ROOT });
	const byName = Object.fromEntries(result.skills.map((entry) => [entry.name, entry]));

	it('classifies hits, subagent-only use, unused and broken skills within the window', () => {
		assert.deepEqual(
			['review', 'write-tests', 'animation', 'broken'].map((name) => byName[name].health),
			['hit', 'hit', 'unused', 'stale'],
		);
		assert.ok(byName['write-tests'].flags.includes('subagent-only'));
		assert.equal(byName.review.uses.invocations, 3);
		assert.equal(byName.review.behaviour.corrections, 1);
		// review and write-tests always ran in different agents, so they don't count as loaded together.
		assert.deepEqual(result.coLoaded, []);
	});

	it('reports removed skills still used or referenced', () => {
		assert.deepEqual(result.deadReferences.map((entry) => [entry.name, entry.sessions, entry.referencedBy]), [['plan-format', 1, ['.github/agents/a.agent.md']]]);
	});

	it('finds commands run without the skill that covers them, repeated fixes and repeated instructions', () => {
		const kinds = Object.fromEntries(result.candidates.map((candidate) => [candidate.kind, candidate]));
		assert.equal(kinds['not-loaded']?.title, '`docker exec <arg> psql` runs without loading review');
		assert.equal(kinds['fail-fix']?.sessions, 3);
		assert.match(kinds.command?.title, /vale lint/);
		assert.equal(kinds.instruction?.sessions, 3);
		assert.ok(result.candidates.every((candidate) => /^[a-z-]+-[0-9a-f]{10}$/.test(candidate.id)));
	});
});

describe('isCorrection', () => {
	it('spots typical correction phrasing without flagging ordinary requests', () => {
		assert.equal(isCorrection("No, that's not what I asked"), true);
		assert.equal(isCorrection('Why did you change the tests?'), true);
		assert.equal(isCorrection('Add a button with no border'), false);
	});
});

describe('repository checks', () => {
	let root;
	before(async () => {
		root = await mkdtemp(path.join(os.tmpdir(), 'skill-health-'));
		await mkdir(path.join(root, '.github', 'skills', 'alpha'), { recursive: true });
		await mkdir(path.join(root, '.github', 'agents'), { recursive: true });
		await mkdir(path.join(root, 'apps', 'web'), { recursive: true });
		await writeFile(path.join(root, 'package.json'), JSON.stringify({ scripts: { 'test:ci': 'vitest' } }));
		await writeFile(path.join(root, 'apps', 'web', 'real.ts'), '');
		await writeFile(
			path.join(root, '.github', 'skills', 'alpha', 'SKILL.md'),
			'---\nname: alpha\ndescription: Alpha\n---\nSee [guide](../../../docs/missing.md), `apps/web/real.ts`, `apps/web/gone.ts`, `./relative/ignored`, `@scope/pkg/sub`.\nRun `pnpm --filter ./apps/web test:ci` or `pnpm typegen`. Then follow [beta](../beta/SKILL.md).\n',
		);
		await writeFile(path.join(root, '.github', 'agents', 'dev.agent.md'), 'Use .github/skills/old-skill and ~/.copilot/skills/personal/SKILL.md');
	});
	after(() => rm(root, { recursive: true, force: true }));

	it('flags broken links, missing paths, removed skills and unknown pnpm scripts only', async () => {
		const skills = await readRepoSkills(root);
		const result = await checkStaleness({ root, skills });
		assert.deepEqual(
			result.get('alpha').issues.map((issue) => `${issue.kind}:${issue.detail}`).sort(),
			['missing-link:../../../docs/missing.md', 'missing-path:apps/web/gone.ts', 'missing-script:pnpm typegen', 'missing-skill:beta'],
		);
		const dead = await findDeadReferences(root, skills);
		assert.deepEqual([...dead.entries()], [
			['old-skill', ['.github/agents/dev.agent.md']],
			['beta', ['.github/skills/alpha/SKILL.md']],
		]);
	});
});

describe('session history', () => {
	let home;
	before(async () => {
		home = await mkdtemp(path.join(os.tmpdir(), 'copilot-home-'));
		for (const [id, cwd] of [
			['in-repo', '/work/repo'],
			['sub-folder', '/work/repo/apps'],
			['elsewhere', '/work/other'],
		]) {
			await mkdir(path.join(home, 'session-state', id), { recursive: true });
			await writeFile(path.join(home, 'session-state', id, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\n`);
			await writeFile(
				path.join(home, 'session-state', id, 'events.jsonl'),
				[{ type: 'session.start', data: {} }, { type: 'assistant.message', data: { content: 'skip me' } }, { type: 'user.message', data: { content: 'hi' } }].map((event) => JSON.stringify(event)).join('\n'),
			);
		}
	});
	after(() => rm(home, { recursive: true, force: true }));

	it('lists only sessions inside the repository and streams only relevant events', async () => {
		const sessions = await listRepoSessions('/work/repo', { home });
		assert.deepEqual(sessions.map((entry) => entry.id).sort(), ['in-repo', 'sub-folder']);
		const types = [];
		await readSessionEvents(sessions[0].eventsFile, (event) => types.push(event.type));
		assert.deepEqual(types, ['session.start', 'user.message']);
	});
});
