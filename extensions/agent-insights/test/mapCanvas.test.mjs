import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

// The Copilot runtime normally provides the SDK; a small stand-in is enough to drive the canvas directly.
const sdkStub = `data:text/javascript,${encodeURIComponent(
	'export class CanvasError extends Error { constructor(code, message) { super(message); this.code = code; } } export const createCanvas = (options) => options; export const joinSession = async () => ({});',
)}`;
registerHooks({
	resolve(specifier, context, next) {
		return specifier === '@github/copilot-sdk/extension' ? { url: sdkStub, shortCircuit: true } : next(specifier, context);
	},
});
const { CanvasServer } = await import(pathToFileURL(path.resolve('lib/server.mjs')).href);
const { createMapCanvas } = await import(pathToFileURL(path.resolve('lib/mapCanvas.mjs')).href);

describe('skill candidate sharing', () => {
	let base;
	let repo;
	let map;
	let url;
	const previousHome = process.env.COPILOT_HOME;

	before(async () => {
		base = await mkdtemp(path.join(os.tmpdir(), 'agent-insights-share-'));
		repo = path.join(base, 'repo');
		await mkdir(path.join(repo, '.github', 'skills', 'alpha'), { recursive: true });
		await writeFile(path.join(repo, '.github', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\nAlpha.\n');
		const now = Date.now();
		for (const [index, runs] of [2, 2, 1].entries()) {
			const dir = path.join(base, 'home', 'session-state', `s${index}`);
			await mkdir(dir, { recursive: true });
			await writeFile(path.join(dir, 'workspace.yaml'), `cwd: ${repo}\n`);
			const events = [{ type: 'user.message', timestamp: new Date(now - 60_000).toISOString(), data: { content: 'Check the docs' } }];
			for (let run = 0; run < runs; run += 1) {
				events.push({ type: 'tool.execution_start', timestamp: new Date(now - 30_000).toISOString(), data: { toolCallId: `c${run}`, toolName: 'bash', arguments: { command: 'vale lint docs/guide.md' } } });
			}
			await writeFile(path.join(dir, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'));
		}
		process.env.COPILOT_HOME = path.join(base, 'home');
		map = createMapCanvas(new CanvasServer());
		({ url } = await map.open({ instanceId: 'test', input: {}, workingDirectory: repo }));
	});

	after(async () => {
		await map.onClose({ instanceId: 'test' });
		process.env.COPILOT_HOME = previousHome;
		await rm(base, { recursive: true, force: true });
	});

	const post = (endpoint, body, headers = { Origin: new URL(url).origin }) =>
		fetch(new URL(endpoint, url), { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });

	it('keeps evidence back until the user shares a candidate, and resets sharing on re-analysis', async () => {
		const health = await map.actions.get_skill_health({ instanceId: 'test' });
		assert.equal(health.candidates.length, 1);
		assert.doesNotMatch(JSON.stringify(health), /vale|guide\.md|docs/);
		const { id } = health.candidates[0];

		await assert.rejects(map.actions.get_skill_candidate_evidence({ instanceId: 'test', input: { id } }), { code: 'not_shared' });
		assert.equal((await post('share', { id }, {})).status, 403);
		assert.equal((await post('share', 'x'.repeat(5000))).status, 400);

		assert.equal((await post('share', { id })).status, 200);
		const evidence = await map.actions.get_skill_candidate_evidence({ instanceId: 'test', input: { id } });
		assert.match(evidence.examples[0].text, /vale lint docs\/guide\.md/);

		await map.actions.refresh_skill_health({ instanceId: 'test' });
		await assert.rejects(map.actions.get_skill_candidate_evidence({ instanceId: 'test', input: { id } }), { code: 'not_found' });
		const fresh = (await map.actions.get_skill_health({ instanceId: 'test' })).candidates[0];
		assert.notEqual(fresh.id, id);
		assert.equal(fresh.sharedWithAgent, false);
	});
});
