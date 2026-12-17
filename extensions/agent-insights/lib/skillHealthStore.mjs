import path from 'node:path';
import { analyzeSkillHealth } from './skillHealth.mjs';

const MAX_AGE_MS = 10 * 60_000;
const entries = new Map();

// One analysis per repository, shared by the map and timeline canvases. Kept in memory only, and dropped when the last canvas watching it closes.
function entryFor(root) {
	const key = path.resolve(root);
	if (!entries.has(key)) {
		entries.set(key, { key, result: undefined, running: undefined, error: undefined, progress: undefined, listeners: new Set() });
	}
	return entries.get(key);
}

function stateOf(entry) {
	return { result: entry.result, running: Boolean(entry.running), error: entry.error, progress: entry.progress };
}

export function peekSkillHealth(root) {
	return stateOf(entryFor(root));
}

// Resolves to the new result, or rejects when the analysis fails; an older result stays visible alongside the error.
export function loadSkillHealth(root, { force = false } = {}) {
	const entry = entryFor(root);
	if (entry.running) {
		return entry.running;
	}
	if (!force && entry.result && !entry.error && Date.now() - entry.result.computedAt < MAX_AGE_MS) {
		return Promise.resolve(entry.result);
	}
	entry.error = undefined;
	entry.progress = { done: 0, total: 0 };
	entry.running = analyzeSkillHealth({
		root: entry.key,
		onProgress: (progress) => {
			entry.progress = progress;
			if (progress.done === progress.total || progress.done % 10 === 0) {
				notify(entry, { progressOnly: true });
			}
		},
	})
		.then((result) => {
			entry.result = result;
			return result;
		})
		.catch((error) => {
			entry.error = 'Could not analyse skill usage.';
			throw error;
		})
		.finally(() => {
			entry.running = undefined;
			entry.progress = undefined;
			notify(entry);
			dropIfUnwatched(entry);
		});
	notify(entry, { progressOnly: true });
	return entry.running;
}

export function subscribeSkillHealth(root, listener) {
	const entry = entryFor(root);
	entry.listeners.add(listener);
	return () => {
		entry.listeners.delete(listener);
		dropIfUnwatched(entry);
	};
}

function dropIfUnwatched(entry) {
	if (entry.listeners.size === 0 && !entry.running) {
		entries.delete(entry.key);
	}
}

function notify(entry, { progressOnly = false } = {}) {
	const state = { ...stateOf(entry), progressOnly };
	for (const listener of entry.listeners) {
		listener(state);
	}
}
