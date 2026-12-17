import { createHash } from 'node:crypto';
import { isFailed } from './sessionFacts.mjs';

const TRIVIAL_PROGRAMS = new Set([
	'cd', 'ls', 'cat', 'echo', 'printf', 'grep', 'rg', 'sed', 'awk', 'head', 'tail', 'find', 'mkdir', 'rm', 'cp', 'mv', 'sleep', 'wc', 'sort',
	'uniq', 'cut', 'tr', 'xargs', 'true', 'false', 'test', 'pwd', 'which', 'date', 'stat', 'touch', 'chmod', 'du', 'df', 'tee', 'env', 'export',
	'source', 'set', 'unset', 'kill', 'ps', 'open', 'python', 'python3', 'node', 'diff', 'less', 'more', 'jq', 'basename', 'dirname', 'realpath',
	'readlink', 'file', 'type', 'command', 'exit', 'for', 'while', 'if', 'do', 'done', 'then', 'fi', '[', '[[', 'read', 'lsof', 'curl',
	'else', 'elif', 'case', 'esac', '{', '}', '(', ')', 'return', 'local', 'shift', 'wait', 'trap', 'eval', 'base64', 'od', 'xxd', 'shasum', 'md5',
]);
const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'branch', 'ls-files', 'grep', 'blame', 'remote', 'config', 'stash', 'fetch', 'describe', 'merge-base', 'rev-list', 'shortlog', 'reflog', 'check-ignore', 'cat-file']);
const VALUE_FLAGS = new Set(['--filter', '-F', '-C', '--dir', '-u', '--user', '-R', '--repo', '-w', '--workdir', '-e', '--env', '--base', '--head', '--title', '--body', '--body-file', '-m', '--message', '-b', '--branch', '--fields', '--jq', '-q', '--template']);
const PREFIX_WORDS = new Set(['sudo', 'time', 'nohup', 'exec', 'timeout', 'gtimeout']);
const PACKAGE_RUNNERS = new Set(['pnpm', 'npm', 'yarn']);
// Runners whose real program is the next word, so `npx prettier` and `pnpm exec prettier` count as one habit.
const RUNNERS = { npx: 1, bunx: 1, pnpx: 1, 'pnpm exec': 2, 'pnpm dlx': 2, 'npm exec': 2, 'yarn dlx': 2 };
// Everyday version-control and lookup commands are routine mechanics rather than missing know-how.
const ROUTINE = /^(?:git(?: |$)|gh (?:pr|issue|run|repo|release|workflow|search) (?:view|diff|list|checks|status|watch)\b|gh api\b|gh auth\b)/;
const SIGNATURE_TOKENS = 3;
const MIN_COMMAND_SESSIONS = 3;
const MIN_COMMAND_RUNS = 5;
const MIN_FAIL_FIX_SESSIONS = 3;
const FIX_WINDOW = 6;
const MIN_AREA_SESSIONS = 5;
const UNGUIDED_AREA_SHARE = 0.6;
const MIN_TEXT_SESSIONS = 3;
const SIMILARITY = 0.5;
const MAX_EXAMPLES = 20;
const MAX_CANDIDATES = 40;
const NOT_LOADED_SHARE = 0.5;
const STOPWORDS = new Set('a an the and or but to of in on for with is are be it this that these those you your we our i me my please just also so as at by from if then than when do does did not no use using always never make sure remember should can could would will'.split(' '));
const INSTRUCTION = /\b(always|never|don'?t|do not|make sure|remember to|please use|use .{2,40} instead|instead of|should(?:n'?t)?|must(?:n'?t)?)\b/i;

export function commandSignatures(command) {
	if (!command) {
		return [];
	}
	const firstLine = command.replace(/\\\n/g, ' ').split('\n')[0].split('<<')[0];
	const signatures = [];
	for (const segment of splitOutsideQuotes(firstLine)) {
		const signature = segmentSignature(segment.trim());
		if (signature && !ROUTINE.test(signature)) {
			signatures.push(signature);
		}
	}
	return [...new Set(signatures)];
}

function splitOutsideQuotes(line) {
	const segments = [];
	let current = '';
	let quote;
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index];
		if (quote) {
			quote = char === quote ? undefined : quote;
			current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			current += char;
		} else if (char === ';' || char === '|' || (char === '&' && line[index + 1] === '&')) {
			segments.push(current);
			current = '';
			if (line[index + 1] === char) {
				index += 1;
			}
		} else {
			current += char;
		}
	}
	segments.push(current);
	return segments;
}

function segmentSignature(rawSegment) {
	// `BASE=$(git merge-base …)`: the command inside the substitution is what runs; elsewhere a substitution is just an argument.
	const assigned = /^[A-Za-z_]\w*=\$\((.*)\)?$/.exec(rawSegment);
	const segment = assigned ? assigned[1] : rawSegment.replace(/\$\([^)]*\)?/g, '$SUB');
	const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index];
		if (/^[A-Za-z_]\w*=/.test(token) || PREFIX_WORDS.has(token) || (index > 0 && PREFIX_WORDS.has(tokens[index - 1]) && /^\d+[smh]?$/.test(token))) {
			index += 1;
			continue;
		}
		break;
	}
	if (index >= tokens.length) {
		return undefined;
	}
	for (const [runner, words] of Object.entries(RUNNERS)) {
		if (tokens.slice(index, index + words).join(' ') === runner) {
			index += words;
			while (index < tokens.length && tokens[index].startsWith('-')) {
				index += 1;
			}
			break;
		}
	}
	if (index >= tokens.length) {
		return undefined;
	}
	const program = tokens[index].replace(/^.*\//, '');
	if (!/^[a-z][\w.-]*$/i.test(program) || TRIVIAL_PROGRAMS.has(program)) {
		return undefined;
	}
	const parts = [program];
	for (index += 1; index < tokens.length && parts.length <= SIGNATURE_TOKENS; index += 1) {
		const token = tokens[index];
		if (token.startsWith('-')) {
			if (VALUE_FLAGS.has(token)) {
				index += 1;
			}
			continue;
		}
		if (/^\d*[<>]/.test(token) || token === '&') {
			break;
		}
		const part = argumentShape(token);
		if (part !== parts[parts.length - 1]) {
			parts.push(part);
		}
	}
	if (PACKAGE_RUNNERS.has(program) && ['exec', 'dlx'].includes(parts[1]) && parts[2] && !parts[2].startsWith('<')) {
		parts.splice(0, 2);
	}
	if (program === 'git' && GIT_READ_ONLY.has(parts[1])) {
		return undefined;
	}
	while (parts.length > 1 && parts[parts.length - 1].startsWith('<')) {
		parts.pop();
	}
	return parts.length > 1 || !TRIVIAL_PROGRAMS.has(program) ? parts.join(' ') : undefined;
}

function argumentShape(token) {
	if (/^["'$]/.test(token)) {
		return '<arg>';
	}
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token)) {
		return '<url>';
	}
	if (/[\/~]|^\.|\.[a-z0-9]{1,5}$/i.test(token)) {
		return '<path>';
	}
	if (/\d|[=_@]/.test(token) || token.length > 30 || /[A-Z]/.test(token.slice(1))) {
		return '<arg>';
	}
	return token.toLowerCase();
}

function editArea(file) {
	const segments = file.split('/');
	const depth = ['apps', 'packages'].includes(segments[0]) ? 4 : 2;
	return segments.slice(0, Math.min(depth, segments.length - 1)).join('/') || segments[0];
}

// Skills an agent loaded before a given call. A loaded skill stays in that agent's context for later turns too.
function loadedSkillsIndex(facts) {
	const byLane = new Map();
	for (const use of facts.uses) {
		const list = byLane.get(use.lane) ?? [];
		list.push(use);
		byLane.set(use.lane, list);
	}
	return (call, callIndex) => [...new Set((byLane.get(call.lane) ?? []).filter((use) => use.callIndex <= callIndex).map((use) => use.skill))];
}

export function mineCandidates({ sessions, skills, instructions: instructionText = '' }) {
	const bodies = skills.map((skill) => ({ name: skill.name, text: skill.body.toLowerCase() }));
	const guidance = instructionText.toLowerCase();
	const coveringSkills = (signature) => bodies.filter((body) => mentions(body.text, signature)).map((body) => body.name);
	const commands = new Map();
	const fixes = new Map();
	const areas = new Map();
	const instructions = [];
	const questions = [];
	const lookups = [];

	for (const facts of sessions) {
		const loadedBefore = loadedSkillsIndex(facts);
		const turnRequests = new Map(facts.userMessages.map((message) => [message.turn, message.text]));
		const lanes = new Map();
		facts.calls.forEach((call, index) => {
			const laneCalls = lanes.get(call.lane) ?? [];
			laneCalls.push(index);
			lanes.set(call.lane, laneCalls);
			const loaded = loadedBefore(call, index);
			for (const signature of commandSignatures(call.command)) {
				const entry = commands.get(signature) ?? { runs: 0, failures: 0, loadedSets: [], sessions: new Set(), examples: [] };
				entry.runs += 1;
				entry.failures += isFailed(call) ? 1 : 0;
				if (loaded.length) {
					entry.loadedSets.push(loaded);
				}
				entry.sessions.add(facts.id);
				addExample(entry.examples, { text: call.command, outcome: outcome(call), date: day(call.time), error: call.error });
				commands.set(signature, entry);
			}
			for (const file of call.files ?? []) {
				const area = editArea(file);
				const entry = areas.get(area) ?? { edits: 0, unguided: 0, sessions: new Set(), files: new Map(), requests: [] };
				entry.edits += 1;
				entry.unguided += loaded.length ? 0 : 1;
				entry.sessions.add(facts.id);
				entry.files.set(file, (entry.files.get(file) ?? 0) + 1);
				const request = turnRequests.get(call.turn);
				if (request && !entry.requests.some((existing) => existing.text === request)) {
					addExample(entry.requests, { text: request, date: day(call.time) });
				}
				areas.set(area, entry);
			}
			if (call.question) {
				questions.push({ session: facts.id, text: call.question.split(/(?<=[.?!])\s/)[0], date: day(call.time) });
			}
			if (call.url) {
				lookups.push({ session: facts.id, key: urlKey(call.url), text: call.url, date: day(call.time) });
			}
			if (call.query) {
				lookups.push({ session: facts.id, text: call.query, date: day(call.time) });
			}
		});
		for (const indices of lanes.values()) {
			indices.forEach((callIndex, position) => {
				const failed = facts.calls[callIndex];
				if (!isFailed(failed) || !failed.command) {
					return;
				}
				for (const signature of commandSignatures(failed.command)) {
					const fixedBy = indices
						.slice(position + 1, position + 1 + FIX_WINDOW)
						.map((index) => facts.calls[index])
						.find((call) => !isFailed(call) && commandSignatures(call.command).includes(signature));
					if (fixedBy) {
						const entry = fixes.get(signature) ?? { pairs: 0, sessions: new Set(), examples: [] };
						entry.pairs += 1;
						entry.sessions.add(facts.id);
						addExample(entry.examples, { text: `${failed.command}\n→ ${fixedBy.command}`, error: failed.error, date: day(failed.time) });
						fixes.set(signature, entry);
					}
				}
			});
		}
		for (const message of facts.userMessages) {
			for (const sentence of message.text.split(/(?<=[.!?])\s+|\n+/)) {
				const words = sentence.trim().split(/\s+/);
				if (words.length >= 4 && words.length <= 30 && INSTRUCTION.test(sentence)) {
					instructions.push({ session: facts.id, text: sentence.trim(), date: day(message.time) });
				}
			}
		}
	}

	const candidates = [];
	for (const [signature, entry] of commands) {
		if (entry.sessions.size < MIN_COMMAND_SESSIONS || entry.runs < MIN_COMMAND_RUNS || mentions(guidance, signature)) {
			continue;
		}
		const coveredBy = coveringSkills(signature);
		const loadedShare = entry.loadedSets.filter((loaded) => loaded.some((name) => coveredBy.includes(name))).length / entry.runs;
		if (coveredBy.length && loadedShare >= NOT_LOADED_SHARE) {
			continue;
		}
		candidates.push(
			candidate({
				kind: coveredBy.length ? 'not-loaded' : 'command',
				key: signature,
				title: coveredBy.length ? `\`${signature}\` runs without loading ${coveredBy.join(', ')}` : `\`${signature}\` runs often with no skill covering it`,
				sessions: entry.sessions.size,
				runs: entry.runs,
				failures: entry.failures,
				loadedShare,
				relatedSkills: coveredBy,
				suggestedName: slug(literalTokens(signature).join('-')),
				examples: entry.examples,
			}),
		);
	}
	for (const [signature, entry] of fixes) {
		if (entry.sessions.size >= MIN_FAIL_FIX_SESSIONS && !mentions(guidance, signature)) {
			candidates.push(
				candidate({
					kind: 'fail-fix',
					key: signature,
					title: `\`${signature}\` often fails, then gets fixed`,
					sessions: entry.sessions.size,
					runs: entry.pairs,
					failures: entry.pairs,
					relatedSkills: coveringSkills(signature),
					suggestedName: `${slug(literalTokens(signature).join('-'))}-troubleshooting`,
					examples: entry.examples,
				}),
			);
		}
	}
	for (const [area, entry] of areas) {
		const covered = bodies.filter((body) => body.text.includes(area.toLowerCase()) || body.text.includes(area.split('/').slice(-2).join('/').toLowerCase())).map((body) => body.name);
		if (entry.sessions.size >= MIN_AREA_SESSIONS && entry.unguided / entry.edits >= UNGUIDED_AREA_SHARE && covered.length === 0) {
			candidates.push(
				candidate({
					kind: 'edit-area',
					key: area,
					title: `Edits in ${area} usually happen with no skill loaded`,
					sessions: entry.sessions.size,
					runs: entry.edits,
					failures: 0,
					loadedShare: 1 - entry.unguided / entry.edits,
					relatedSkills: [],
					suggestedName: `${slug(area.split('/').slice(-2).join('-'))}-conventions`,
					examples: [...entry.files.entries()].sort((left, right) => right[1] - left[1]).slice(0, MAX_EXAMPLES).map(([file, edits]) => ({ text: file, count: edits })),
					requests: entry.requests,
				}),
			);
		}
	}
	for (const [kind, items, titleFor, name] of [
		['instruction', instructions, (text) => `You often repeat: “${text}”`, 'team-conventions'],
		['question', questions, (text) => `The agent often asks: “${text}”`, 'project-facts'],
		['lookup', lookups, (text) => `Looked up again and again: ${text}`, 'reference-notes'],
	]) {
		for (const group of clusterTexts(items)) {
			if (group.sessions.size >= MIN_TEXT_SESSIONS) {
				const label = group.items[0].key ?? group.items[0].text;
				candidates.push(
					candidate({
						kind,
						key: group.signature,
						title: titleFor(label.length > 90 ? `${label.slice(0, 90)}…` : label),
						sessions: group.sessions.size,
						runs: group.items.length,
						failures: 0,
						relatedSkills: [],
						suggestedName: name,
						examples: group.items.slice(0, MAX_EXAMPLES).map((item) => ({ text: item.text, date: item.date })),
					}),
				);
			}
		}
	}
	return candidates.sort((left, right) => right.score - left.score).slice(0, MAX_CANDIDATES);
}

function candidate({ kind, key, title, sessions, runs, failures, loadedShare, relatedSkills, suggestedName, examples, requests }) {
	const score = sessions * 3 + Math.min(runs, 50) * 0.2 + failures * 1.5 + (kind === 'not-loaded' ? 5 : 0);
	return {
		id: `${kind}-${createHash('sha1').update(`${kind}|${key}`).digest('hex').slice(0, 10)}`,
		kind,
		title,
		sessions,
		runs,
		failures,
		loadedShare,
		score: Math.round(score * 10) / 10,
		relatedSkills,
		suggestedName: suggestedName || kind,
		evidence: { examples, requests: requests ?? [] },
	};
}

// Greedy word-set clustering; good enough to spot the same request or question phrased slightly differently.
function clusterTexts(items) {
	const groups = [];
	for (const item of items.slice(-3000)) {
		const words = contentWords(item.key ?? item.text);
		if (words.size < 2) {
			continue;
		}
		const group = groups.find((existing) => jaccard(existing.words, words) >= SIMILARITY);
		if (group) {
			group.items.push(item);
			group.sessions.add(item.session);
		} else {
			groups.push({ words, items: [item], sessions: new Set([item.session]), signature: [...words].sort().join(' ') });
		}
	}
	return groups;
}

function contentWords(text) {
	return new Set(
		text
			.toLowerCase()
			.replace(/`[^`]*`|"[^"]*"/g, ' ')
			.replace(/[^a-z0-9äöå\s-]/g, ' ')
			.split(/\s+/)
			.filter((word) => word.length > 2 && !STOPWORDS.has(word) && !/^\d+$/.test(word)),
	);
}

function jaccard(left, right) {
	let shared = 0;
	for (const word of left) {
		if (right.has(word)) shared += 1;
	}
	return shared / (left.size + right.size - shared);
}

// The command's words in order on one line, allowing flags and arguments between them (`pnpm --filter x test:ci`).
function mentions(text, signature) {
	const tokens = literalTokens(signature);
	if (tokens.length === 0) {
		return false;
	}
	const pattern = tokens.map((token) => `(?<![\\w:-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w:-])`).join('[^\\n`]{0,60}?');
	return new RegExp(pattern).test(text);
}

function literalTokens(signature) {
	return signature.split(' ').filter((token) => !token.startsWith('<'));
}

function urlKey(url) {
	try {
		const parsed = new URL(url);
		return `${parsed.host}${parsed.pathname.split('/').slice(0, 3).join('/')}`;
	} catch {
		return url;
	}
}

function addExample(list, example) {
	if (list.length < MAX_EXAMPLES && !list.some((existing) => existing.text === example.text)) {
		list.push(example);
	}
}

function outcome(call) {
	if (call.success === undefined && call.exitCode === undefined) {
		return 'unknown';
	}
	return isFailed(call) ? 'failed' : 'ok';
}

function day(time) {
	return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : undefined;
}

function slug(text) {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 40);
}
