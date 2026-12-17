import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const RELEVANT_TYPES = new Set(['session.start', 'user.message', 'skill.invoked', 'tool.execution_start', 'tool.execution_complete']);
const TYPE_PREFIX = /^\{"type":"([^"]+)"/;
const WORKSPACE_LINE = /^([a-z_]+):\s*(.*)$/;

function copilotHome() {
	return process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot');
}

// Copilot's own session files; their format is internal, so anything unreadable is skipped rather than reported.
export async function listRepoSessions(root, { since = 0, home = copilotHome() } = {}) {
	const base = path.join(home, 'session-state');
	let entries;
	try {
		entries = await readdir(base, { withFileTypes: true });
	} catch {
		return [];
	}
	const sessions = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const dir = path.join(base, entry.name);
		const eventsFile = path.join(dir, 'events.jsonl');
		const info = await stat(eventsFile).catch(() => undefined);
		if (!info || info.mtimeMs < since) {
			continue;
		}
		const location = await sessionLocation(dir, eventsFile);
		if (location && isInside(location, root)) {
			sessions.push({ id: entry.name, eventsFile, modifiedAt: info.mtimeMs });
		}
	}
	return sessions.sort((left, right) => left.modifiedAt - right.modifiedAt);
}

export async function readSessionEvents(eventsFile, onEvent) {
	const lines = readline.createInterface({ input: createReadStream(eventsFile, { encoding: 'utf8' }), crlfDelay: Infinity });
	for await (const line of lines) {
		const type = TYPE_PREFIX.exec(line)?.[1];
		if (type !== undefined && !RELEVANT_TYPES.has(type)) {
			continue;
		}
		let event;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (RELEVANT_TYPES.has(event?.type)) {
			onEvent(event);
		}
	}
}

async function sessionLocation(dir, eventsFile) {
	const workspace = await readFile(path.join(dir, 'workspace.yaml'), 'utf8').catch(() => undefined);
	if (workspace) {
		const fields = {};
		for (const line of workspace.split('\n')) {
			const match = WORKSPACE_LINE.exec(line);
			if (match) {
				fields[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
			}
		}
		if (fields.git_root || fields.cwd) {
			return fields.git_root || fields.cwd;
		}
	}
	const lines = readline.createInterface({ input: createReadStream(eventsFile, { encoding: 'utf8', end: 64 * 1024 }), crlfDelay: Infinity });
	for await (const line of lines) {
		lines.close();
		try {
			const context = JSON.parse(line)?.data?.context;
			return context?.gitRoot || context?.cwd;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function isInside(location, root) {
	const relative = path.relative(path.resolve(root), path.resolve(location));
	return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
