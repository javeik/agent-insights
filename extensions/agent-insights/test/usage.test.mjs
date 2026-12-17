import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyEvent, createTimeline, snapshotTimeline } from '../lib/timeline.mjs';
import { classifyCall, creditsToEur, describeToolStart, formatEur, groupByAccess, laneCosts, redactSecrets, redactValue, summarizeModels } from '../public/usageModel.mjs';

const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 12, 0, seconds)).toISOString();
let nextId = 0;
const event = (type, seconds, data, agentId) => ({ id: `usage-${(nextId += 1)}`, type, timestamp: at(seconds), data, agentId });

function callFromStart(data, extra = {}) {
	return { toolName: data.toolName, mcpServer: data.mcpServerName, readOnly: data.readOnly, ...describeToolStart(data), ...extra };
}

describe('access model', () => {
	it('masks credentials in commands, headers, query strings and URLs', () => {
		const fakeGithubToken = `gh${'p_'}${'x'.repeat(30)}`;
		const text = redactSecrets(
			`curl -H "Authorization: Bearer abc.def.ghi123" https://user:hunter2@example.com/x?token=s3cr3t&page=2 ${fakeGithubToken} password=hunter2 plain words`,
		);
		assert.doesNotMatch(text, /abc\.def|hunter2|s3cr3t|xxxxxxxxxx/);
		assert.match(text, /page=2/);
		assert.match(text, /plain words/);
	});

	it('masks prefixed names, flags, cookies, token-only URL credentials and quoted JSON values', () => {
		const samples = [
			'DB_PASSWORD=hunter2 GITHUB_TOKEN=abc123 AWS_SECRET_ACCESS_KEY=xyz/987 _authToken=npmsecret',
			JSON.stringify({ content: 'password="quoted1" and token: "quoted2"' }),
			'mysql --password flagsecret --token=flagsecret2; curl -u alice:basicsecret https://x',
			'Cookie: session=cookiesecret',
			'git clone https://urltokensecret@github.com/a/b',
		];
		for (const sample of samples) {
			assert.doesNotMatch(redactSecrets(sample), /hunter2|abc123|xyz\/987|npmsecret|quoted1|quoted2|flagsecret|basicsecret|cookiesecret|urltokensecret/, sample);
		}
		assert.equal(redactSecrets('mkdir -p dir && npm run build -- --watch'), 'mkdir -p dir && npm run build -- --watch');
		assert.deepEqual(redactValue({ apiKey: 'k', nested: { path: '/a' } }), { apiKey: '•••', nested: { path: '/a' } });
	});

	it('classifies calls by access and prefers declared and observed modes over defaults', () => {
		const shell = callFromStart({
			toolName: 'bash',
			arguments: { command: 'ls > out.txt' },
			shellToolInfo: { possiblePaths: ['/repo', '/repo/out.txt'], hasWriteFileRedirection: true },
		});
		assert.deepEqual(classifyCall(shell), { category: 'execute', mode: 'change', modeSource: 'observed' });
		assert.deepEqual(
			shell.resources.map((resource) => resource.kind),
			['command', 'path-scope', 'path-scope'],
		);

		assert.deepEqual(classifyCall(callFromStart({ toolName: 'view', arguments: { path: '/repo/a.ts' } })), { category: 'read', mode: 'read', modeSource: 'inferred' });
		assert.deepEqual(classifyCall(callFromStart({ toolName: 'web_search', mcpServerName: 'github', readOnly: true })), { category: 'network', mode: 'read', modeSource: 'declared' });
		assert.deepEqual(classifyCall(callFromStart({ toolName: 'playwright-browser_take_screenshot', readOnly: true })), { category: 'browser', mode: 'read', modeSource: 'declared' });
		assert.equal(classifyCall(callFromStart({ toolName: 'list_issues', mcpServerName: 'github' })).category, 'mcp');
		assert.deepEqual(classifyCall({ toolName: 'mystery', fileEdits: [{ path: '/x', kind: 'edit' }] }), { category: 'other', mode: 'change', modeSource: 'observed' });
	});

	it('groups calls per category with tool counts and de-duplicated targets', () => {
		const calls = [
			callFromStart({ toolName: 'edit', arguments: { path: '/repo/a.ts' } }, { fileEdits: [{ path: '/repo/a.ts', kind: 'edit' }] }),
			callFromStart({ toolName: 'create', arguments: { path: '/repo/b.ts' } }, { success: false }),
			callFromStart({ toolName: 'edit', arguments: { path: '/repo/a.ts' } }),
			callFromStart({ toolName: 'view', arguments: { path: '/repo/a.ts' } }),
		];
		const [write, read] = groupByAccess(calls);

		assert.deepEqual([write.category, write.calls, write.changing, write.failed], ['write', 3, 3, 1]);
		assert.deepEqual(write.tools.map((tool) => [tool.name, tool.calls]), [['edit', 2], ['create', 1]]);
		assert.deepEqual(write.resources[0].values, [{ value: '/repo/a.ts', count: 2 }, { value: '/repo/b.ts', count: 1 }]);
		assert.equal(read.category, 'read');
	});
});

describe('usage reducer', () => {
	it('adds live model calls on top of the latest checkpoint and attributes them to agents', () => {
		const timeline = createTimeline();
		applyEvent(timeline, event('assistant.usage', 1, { model: 'model-a', inputTokens: 100, outputTokens: 10 }));
		applyEvent(
			timeline,
			event('session.usage_checkpoint', 2, {
				totalPremiumRequests: 3,
				totalNanoAiu: 2_500_000_000,
				providerModelMetrics: [{ modelId: 'model-a', modelDisplayName: 'Model A', metrics: { requests: { count: 2, cost: 3 }, usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800 } } }],
			}),
		);
		applyEvent(timeline, event('assistant.usage', 3, { model: 'model-a', inputTokens: 200, outputTokens: 20 }));
		applyEvent(timeline, event('assistant.usage', 4, { model: 'model-b', inputTokens: 40, outputTokens: 4 }, 'sub-1'));

		const snapshot = snapshotTimeline(timeline);
		const byModel = Object.fromEntries(snapshot.usage.models.map((model) => [model.model, model]));
		assert.deepEqual([byModel['model-a'].requests, byModel['model-a'].inputTokens, byModel['model-a'].outputTokens], [3, 1200, 70]);
		assert.equal(byModel['model-b'].inputTokens, 40);
		assert.deepEqual([snapshot.usage.totals.premiumRequests, snapshot.usage.totals.aiCredits], [3, 2.5]);
		const subagent = snapshot.lanes.find((lane) => lane.id === 'sub-1');
		assert.deepEqual([subagent.usage.totalTokens, subagent.model], [44, 'model-b']);
		assert.deepEqual(
			summarizeModels(snapshot, snapshot.calls).map((model) => model.model),
			['model-a', 'model-b'],
		);
	});

	it('pairs permission requests with their decisions and masks secrets in stored text', () => {
		const timeline = createTimeline();
		applyEvent(timeline, event('user.message', 0, { content: 'deploy with token=abc123' }));
		applyEvent(
			timeline,
			event('permission.requested', 1, { requestId: 'p1', permissionRequest: { kind: 'shell', fullCommandText: 'curl -H "Authorization: Bearer topsecret1" x', intention: 'fetch' } }),
		);
		applyEvent(timeline, event('permission.completed', 2, { requestId: 'p1', result: { kind: 'denied-interactively-by-user' }, decisionSource: 'human_response' }));
		applyEvent(timeline, event('tool.execution_start', 3, { toolCallId: 'c1', toolName: 'bash', arguments: { command: 'echo password=hunter2' } }));

		const snapshot = snapshotTimeline(timeline);
		const [permission] = snapshot.usage.permissions;
		assert.deepEqual([permission.kind, permission.result, permission.decisionSource], ['shell', 'denied-interactively-by-user', 'human_response']);
		assert.doesNotMatch(permission.target, /topsecret1/);
		assert.doesNotMatch(snapshot.turns[0].text, /abc123/);
		assert.doesNotMatch(snapshot.calls[0].argumentsPreview, /hunter2/);
		assert.doesNotMatch(snapshot.calls[0].resources[0].value, /hunter2/);
		assert.equal(snapshot.calls[0].turn, 1);
	});
});

describe('cost estimate', () => {
	it('converts AI credits to EUR and attributes cost per agent from accounting, live calls and token estimates', () => {
		const timeline = createTimeline();
		applyEvent(timeline, event('tool.execution_start', 0, { toolCallId: 'spawn-1', toolName: 'task' }));
		applyEvent(timeline, event('subagent.started', 1, { toolCallId: 'spawn-1', agentName: 'explore', model: 'model-a' }, 'sub-1'));
		applyEvent(timeline, event('subagent.completed', 2, { toolCallId: 'spawn-1', agentName: 'explore', model: 'model-a', totalTokens: 1000 }, 'sub-1'));
		applyEvent(timeline, event('subagent.started', 3, { toolCallId: 'spawn-2', agentName: 'explore', model: 'model-a' }, 'sub-2'));
		applyEvent(timeline, event('subagent.completed', 4, { toolCallId: 'spawn-2', agentName: 'explore', model: 'model-a', totalTokens: 500 }, 'sub-2'));
		applyEvent(
			timeline,
			event('session.usage_checkpoint', 5, {
				totalNanoAiu: 100e9,
				accountingSnapshot: { agentMetrics: { main: { totalNanoAiu: 60e9 }, 'spawn-1': { totalNanoAiu: 30e9 } } },
				providerModelMetrics: [{ modelId: 'model-a', metrics: { requests: { count: 1 }, totalNanoAiu: 90e9, usage: { inputTokens: 9000, outputTokens: 1000 } } }],
			}),
		);
		applyEvent(timeline, event('assistant.usage', 6, { model: 'model-a', inputTokens: 10, outputTokens: 1, copilotUsage: { totalNanoAiu: 2e9 } }));

		const snapshot = snapshotTimeline(timeline);
		const costs = laneCosts(snapshot);
		assert.equal(snapshot.usage.totals.aiCredits, 102);
		assert.deepEqual(costs.get('main'), { credits: 62, source: 'reported' });
		assert.deepEqual(costs.get('sub-1'), { credits: 30, source: 'reported' });
		// 500 tokens at model-a's observed rate: (90 checkpoint + 2 live credits) / (10,000 + 11 tokens).
		assert.equal(costs.get('sub-2').source, 'estimated');
		assert.equal(costs.get('sub-2').credits.toFixed(3), ((92 / 10011) * 500).toFixed(3));
		assert.equal(creditsToEur(107.04), 1);
		assert.equal(formatEur(1.234, { approximate: true }), '≈ €1.23');
		assert.equal(formatEur(0.004), '< €0.01');
	});
});
