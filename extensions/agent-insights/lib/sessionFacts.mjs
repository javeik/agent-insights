import path from 'node:path';
import { redactSecrets } from '../public/usageModel.mjs';

export const MAIN_LANE = 'main';
const SKILL_FILE = /([\w.~@:\/-]*?)\.github\/skills\/([a-z0-9][a-z0-9-]*)\/SKILL\.md/g;
const READ_TOOLS = new Set(['view', 'read', 'read_file', 'open_file']);
const SHELL_READ = /(?:^|[;&|]\s*)(?:cat|head|tail|less|more|sed\s+-n)\b[^;&|]*SKILL\.md/;
const SHELL_TOOLS = new Set(['bash', 'shell', 'powershell', 'run_in_terminal']);
const WRITE_TOOLS = new Set(['edit', 'create', 'apply_patch', 'write', 'write_file', 'str_replace', 'insert']);
const COMMAND_LIMIT = 300;
const MESSAGE_LIMIT = 600;
const SHORT_LIMIT = 200;

// Reduces one session's events to the few facts skill analysis needs; free text is masked and clipped on the way in.
export function createFactsCollector({ id, root }) {
	const facts = { id, start: undefined, end: undefined, uses: [], calls: [], userMessages: [] };
	// Only this repository's skills count: other checkouts, worktrees or URLs that mention .github/skills are ignored.
	const repositorySkills = (text) => {
		const names = new Set();
		for (const match of String(text ?? '').matchAll(SKILL_FILE)) {
			const prefix = match[1];
			if (prefix === '' || prefix === './' || prefix === `${root}/` || prefix === `${root.split(path.sep).join('/')}/`) {
				names.add(match[2]);
			}
		}
		return names;
	};
	const callsById = new Map();
	let turn = 0;

	const relative = (filePath) => {
		if (typeof filePath !== 'string' || !filePath) {
			return undefined;
		}
		const absolute = path.isAbsolute(filePath) ? filePath : path.join(root, filePath);
		const result = path.relative(root, absolute);
		return result.startsWith('..') || path.isAbsolute(result) ? undefined : result.split(path.sep).join('/');
	};

	return {
		add(event) {
			const parsed = Date.parse(event.occurredAt ?? event.timestamp ?? '');
			const time = Number.isNaN(parsed) ? undefined : parsed;
			if (time !== undefined) {
				facts.start = Math.min(facts.start ?? time, time);
				facts.end = Math.max(facts.end ?? time, time);
			}
			const data = event.data ?? {};
			const lane = event.agentId ?? MAIN_LANE;
			switch (event.type) {
				case 'user.message':
					if (lane === MAIN_LANE) {
						turn += 1;
						facts.userMessages.push({ time, turn, text: clip(data.content, MESSAGE_LIMIT) });
					}
					return;
				case 'skill.invoked': {
					for (const skill of repositorySkills(data.path)) {
						facts.uses.push({ skill, kind: 'invoke', lane, time, turn, callIndex: facts.calls.length });
					}
					return;
				}
				case 'tool.execution_start': {
					const args = data.arguments && typeof data.arguments === 'object' ? data.arguments : {};
					const tool = data.toolName ?? 'tool';
					const call = { id: data.toolCallId, lane, tool, time, turn };
					const readsFile = READ_TOOLS.has(tool) || (SHELL_TOOLS.has(tool) && SHELL_READ.test(String(args.command ?? '')));
					if (readsFile) {
						const names = repositorySkills(READ_TOOLS.has(tool) ? (args.path ?? args.file_path ?? args.filePath) : args.command);
						for (const skill of names) {
							facts.uses.push({ skill, kind: 'read', lane, time, turn, callIndex: facts.calls.length });
						}
					}
					if (SHELL_TOOLS.has(tool) && typeof args.command === 'string') {
						call.command = clip(args.command, COMMAND_LIMIT);
					}
					if (WRITE_TOOLS.has(tool)) {
						const file = relative(args.path ?? args.file_path ?? args.filePath);
						if (file) {
							call.files = [file];
						}
					}
					if (tool === 'web_fetch' && typeof args.url === 'string') {
						call.url = clip(args.url, SHORT_LIMIT);
					}
					if (tool === 'web_search' && typeof args.query === 'string') {
						call.query = clip(args.query, SHORT_LIMIT);
					}
					const question = args.question ?? args.message;
					if (tool === 'ask_user' && typeof question === 'string') {
						call.question = clip(question, COMMAND_LIMIT);
					}
					facts.calls.push(call);
					callsById.set(call.id, call);
					return;
				}
				case 'tool.execution_complete': {
					const call = callsById.get(data.toolCallId);
					if (!call) {
						return;
					}
					call.success = data.success !== false;
					if (typeof data.shellExecution?.exitCode === 'number') {
						call.exitCode = data.shellExecution.exitCode;
					}
					const error = data.error?.message ?? (typeof data.error === 'string' ? data.error : undefined);
					if (error && isFailed(call)) {
						call.error = clip(error, COMMAND_LIMIT);
					}
					if (Array.isArray(data.fileEdits)) {
						const files = data.fileEdits.map((edit) => relative(edit?.path)).filter(Boolean);
						if (files.length) {
							call.files = [...new Set([...(call.files ?? []), ...files])];
						}
					}
					return;
				}
				default:
			}
		},
		finish() {
			return facts;
		},
	};
}

export function isFailed(call) {
	return call.success === false || (call.exitCode !== undefined && call.exitCode !== 0);
}

function clip(value, limit) {
	if (typeof value !== 'string') {
		return '';
	}
	const text = redactSecrets(value);
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}
