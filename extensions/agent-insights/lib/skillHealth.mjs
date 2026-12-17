import { mineCandidates } from './skillCandidates.mjs';
import { createFactsCollector, isFailed, MAIN_LANE } from './sessionFacts.mjs';
import { listRepoSessions, readSessionEvents } from './sessionHistory.mjs';
import { checkStaleness, findDeadReferences, readInstructionText, readRepoSkills } from './skillStaleness.mjs';

export const DEFAULT_DAYS = 90;
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const FOLLOW_UP_CALLS = 15;
const RELOAD_GAP_CALLS = 20;
const HIT_SESSIONS = 3;
const UNUSED_SINCE_EDIT_GRACE_MS = 14 * DAY_MS;
const FLAG_CORRECTION_RATE = 0.3;
const FLAG_FAILURE_RATE = 0.25;
const MIN_FOLLOW_UP_CALLS = 20;
const RELOAD_SHARE = 0.2;
const CO_LOAD_SESSIONS = 3;
const CO_LOAD_SHARE = 0.6;
const COMMIT_OR_PR = /\bgit\s+commit\b|\bgh\s+pr\s+(?:create|edit|ready)\b/;
// Simple English signal on the next message after a skill was used; a hint, not proof the skill was wrong.
const CORRECTION_START = /^\W*(?:no\b|nope\b|wrong\b|incorrect\b|instead\b|actually\b|stop\b|undo\b|revert\b|don'?t\b|do not\b)/i;
const CORRECTION_ANYWHERE = /\b(?:that'?s (?:wrong|not (?:right|correct|what))|not what i (?:asked|meant|wanted)|you (?:shouldn'?t|should not|didn'?t|did not)|why did you|please (?:revert|undo)|i said)\b/i;

export async function analyzeSkillHealth({ root, days = DEFAULT_DAYS, now = Date.now(), home, onProgress = () => {} }) {
	const since = now - days * DAY_MS;
	const skills = await readRepoSkills(root);
	const files = await listRepoSessions(root, { since, home });
	const sessions = [];
	for (const [index, file] of files.entries()) {
		const collector = createFactsCollector({ id: file.id, root });
		try {
			await readSessionEvents(file.eventsFile, (event) => collector.add(event));
		} catch {
			continue;
		}
		const facts = collector.finish();
		if (facts.end !== undefined && facts.end >= since) {
			sessions.push(facts);
		}
		onProgress({ done: index + 1, total: files.length });
	}
	const staleness = await checkStaleness({ root, skills });
	const deadReferences = await findDeadReferences(root, skills);
	const instructions = await readInstructionText(root);
	const result = computeSkillHealth({ skills, sessions, staleness, deadReferences, instructions, now, days, root });
	// Copilot's session format is internal; if files were found but none could be read, say so instead of showing an empty tab.
	if (files.length > 0 && sessions.length === 0) {
		result.warning = `Found ${files.length} session files for this repository but could not read their activity. Copilot's session format may have changed.`;
	}
	return result;
}

export function computeSkillHealth({ skills, sessions, staleness = new Map(), deadReferences = new Map(), instructions = '', now = Date.now(), days = DEFAULT_DAYS, root }) {
	const since = now - days * DAY_MS;
	const known = new Set(skills.map((skill) => skill.name));
	const usage = new Map();
	const behaviour = new Map();
	const ghosts = new Map();
	const coLoaded = new Map();
	const usageFor = (name) => {
		if (!usage.has(name)) {
			usage.set(name, { invocations: 0, reads: 0, mainUses: 0, subagentUses: 0, sessions: new Set(), lastUsedAt: undefined, weeks: new Map() });
		}
		return usage.get(name);
	};
	const behaviourFor = (name) => {
		if (!behaviour.has(name)) {
			behaviour.set(name, { useSessions: new Set(), followUpCalls: 0, followUpFailures: 0, corrections: 0, correctionChecks: 0, reachedCommit: 0, reloads: 0, editsAfter: new Map() });
		}
		return behaviour.get(name);
	};

	for (const facts of sessions) {
		const uses = facts.uses.filter((use) => use.time === undefined || use.time >= since);
		let lastCommitIndex = -1;
		facts.calls.forEach((call, index) => {
			if (COMMIT_OR_PR.test(call.command ?? '')) {
				lastCommitIndex = index;
			}
		});
		const seenInSession = new Set();
		const perLaneTurn = new Map();
		const lastUseIndex = new Map();
		for (const use of uses) {
			if (!known.has(use.skill)) {
				const ghost = ghosts.get(use.skill) ?? { sessions: new Set(), lastUsedAt: undefined };
				ghost.sessions.add(facts.id);
				ghost.lastUsedAt = Math.max(ghost.lastUsedAt ?? 0, use.time ?? 0) || undefined;
				ghosts.set(use.skill, ghost);
				continue;
			}
			const entry = usageFor(use.skill);
			entry[use.kind === 'invoke' ? 'invocations' : 'reads'] += 1;
			entry[use.lane === MAIN_LANE ? 'mainUses' : 'subagentUses'] += 1;
			entry.sessions.add(facts.id);
			entry.lastUsedAt = Math.max(entry.lastUsedAt ?? 0, use.time ?? 0) || entry.lastUsedAt;
			if (use.time !== undefined) {
				const week = Math.floor((now - use.time) / WEEK_MS);
				const sessionsThisWeek = entry.weeks.get(week) ?? new Set();
				sessionsThisWeek.add(facts.id);
				entry.weeks.set(week, sessionsThisWeek);
			}

			const signals = behaviourFor(use.skill);
			const reloadKey = `${use.skill}|${use.lane}|${use.turn}`;
			if (lastUseIndex.has(reloadKey) && use.callIndex - lastUseIndex.get(reloadKey) >= RELOAD_GAP_CALLS) {
				signals.reloads += 1;
			}
			lastUseIndex.set(reloadKey, use.callIndex);
			const laneTurnKey = `${use.lane}|${use.turn}`;
			perLaneTurn.set(laneTurnKey, new Set([...(perLaneTurn.get(laneTurnKey) ?? []), use.skill]));

			const firstUseInSession = !seenInSession.has(use.skill);
			seenInSession.add(use.skill);
			signals.useSessions.add(facts.id);
			const followUp = facts.calls.slice(use.callIndex).filter((call) => call.lane === use.lane).slice(0, FOLLOW_UP_CALLS);
			signals.followUpCalls += followUp.length;
			signals.followUpFailures += followUp.filter(isFailed).length;
			for (const call of facts.calls.slice(use.callIndex)) {
				if (call.lane !== use.lane || call.turn !== use.turn) {
					continue;
				}
				for (const file of call.files ?? []) {
					signals.editsAfter.set(file, (signals.editsAfter.get(file) ?? 0) + 1);
				}
			}
			if (firstUseInSession) {
				signals.reachedCommit += lastCommitIndex >= use.callIndex ? 1 : 0;
				const next = facts.userMessages.find((message) => message.turn > use.turn);
				if (next) {
					signals.correctionChecks += 1;
					signals.corrections += isCorrection(next.text) ? 1 : 0;
				}
			}
		}
		const sessionPairs = new Set();
		for (const names of perLaneTurn.values()) {
			const list = [...names].sort();
			for (let left = 0; left < list.length; left += 1) {
				for (let right = left + 1; right < list.length; right += 1) {
					sessionPairs.add(`${list[left]}|${list[right]}`);
				}
			}
		}
		for (const pair of sessionPairs) {
			coLoaded.set(pair, (coLoaded.get(pair) ?? 0) + 1);
		}
	}

	const candidates = mineCandidates({ sessions, skills, instructions });
	const notLoaded = new Map();
	for (const candidate of candidates.filter((entry) => entry.kind === 'not-loaded')) {
		for (const name of candidate.relatedSkills) {
			notLoaded.set(name, [...(notLoaded.get(name) ?? []), candidate.id]);
		}
	}

	const results = skills.map((skill) => {
		const used = usage.get(skill.name);
		const signals = behaviour.get(skill.name);
		const stale = staleness.get(skill.name) ?? { issues: [], referencedPaths: [], lastEditedAt: undefined };
		const sessionsUsed = used?.sessions.size ?? 0;
		const editsAfter = signals ? [...signals.editsAfter.entries()] : [];
		const totalEdits = editsAfter.reduce((sum, [, count]) => sum + count, 0);
		const behaviourSummary = signals && {
			useSessions: signals.useSessions.size,
			followUpCalls: signals.followUpCalls,
			failureRateAfter: signals.followUpCalls ? signals.followUpFailures / signals.followUpCalls : undefined,
			corrections: signals.corrections,
			correctionRate: signals.correctionChecks ? signals.corrections / signals.correctionChecks : undefined,
			reachedCommitRate: signals.useSessions.size ? signals.reachedCommit / signals.useSessions.size : undefined,
			reloads: signals.reloads,
			editsAfter: totalEdits,
			topEditAreas: topAreas(editsAfter),
		};
		const flags = [];
		if (sessionsUsed === 0) flags.push('unused');
		else if (sessionsUsed < HIT_SESSIONS) flags.push('rare');
		if (used && used.mainUses === 0 && used.subagentUses > 0) flags.push('subagent-only');
		if (stale.lastEditedAt && now - stale.lastEditedAt > UNUSED_SINCE_EDIT_GRACE_MS && (used?.lastUsedAt ?? 0) < stale.lastEditedAt) flags.push('unused-since-edit');
		if (behaviourSummary?.correctionRate >= FLAG_CORRECTION_RATE && behaviourSummary.useSessions >= HIT_SESSIONS) flags.push('often-corrected');
		if (behaviourSummary?.failureRateAfter >= FLAG_FAILURE_RATE && behaviourSummary.followUpCalls >= MIN_FOLLOW_UP_CALLS) flags.push('failures-after-use');
		if ((behaviourSummary?.reloads ?? 0) >= 3 && behaviourSummary.reloads / behaviourSummary.useSessions >= RELOAD_SHARE) flags.push('reloaded');
		if (notLoaded.has(skill.name)) flags.push('run-without-loading');
		const errors = stale.issues.filter((issue) => issue.severity === 'error').length;
		const warnings = stale.issues.filter((issue) => issue.severity === 'warning').length + flags.filter((flag) => !['unused', 'rare'].includes(flag)).length;
		return {
			name: skill.name,
			description: skill.description,
			file: skill.file,
			lastEditedAt: stale.lastEditedAt,
			health: healthOf({ errors, sessionsUsed }),
			warnings,
			uses: {
				invocations: used?.invocations ?? 0,
				reads: used?.reads ?? 0,
				mainUses: used?.mainUses ?? 0,
				subagentUses: used?.subagentUses ?? 0,
				sessions: sessionsUsed,
				lastUsedAt: used?.lastUsedAt,
			},
			trend: weeklyTrend(used?.weeks, days),
			flags,
			issues: stale.issues,
			behaviour: behaviourSummary,
			notLoadedCandidates: notLoaded.get(skill.name) ?? [],
		};
	});

	const dead = new Map();
	for (const [name, ghost] of ghosts) {
		dead.set(name, { name, sessions: ghost.sessions.size, lastUsedAt: ghost.lastUsedAt, referencedBy: [] });
	}
	for (const [name, files] of deadReferences) {
		const entry = dead.get(name) ?? { name, sessions: 0, lastUsedAt: undefined, referencedBy: [] };
		entry.referencedBy = files;
		dead.set(name, entry);
	}

	const sessionsPerSkill = new Map(results.map((result) => [result.name, result.uses.sessions]));
	return {
		root,
		computedAt: now,
		days,
		sessionsAnalysed: sessions.length,
		sessionsWithSkills: sessions.filter((facts) => facts.uses.some((use) => known.has(use.skill))).length,
		skills: results.sort((left, right) => right.uses.sessions - left.uses.sessions || left.name.localeCompare(right.name)),
		deadReferences: [...dead.values()].sort((left, right) => right.referencedBy.length - left.referencedBy.length || right.sessions - left.sessions),
		coLoaded: [...coLoaded.entries()]
			.map(([pair, count]) => {
				const [left, right] = pair.split('|');
				return { skills: [left, right], sessions: count, share: count / Math.max(1, Math.min(sessionsPerSkill.get(left) ?? 0, sessionsPerSkill.get(right) ?? 0)) };
			})
			.filter((pair) => pair.sessions >= CO_LOAD_SESSIONS && pair.share >= CO_LOAD_SHARE)
			.sort((left, right) => right.sessions - left.sessions),
		candidates,
	};
}

export function isCorrection(text) {
	const value = String(text ?? '');
	return CORRECTION_START.test(value) || CORRECTION_ANYWHERE.test(value);
}

function healthOf({ errors, sessionsUsed }) {
	if (errors > 0) return 'stale';
	if (sessionsUsed === 0) return 'unused';
	if (sessionsUsed < HIT_SESSIONS) return 'rare';
	return 'hit';
}

function weeklyTrend(weeks, days) {
	const count = Math.ceil(days / 7);
	return Array.from({ length: count }, (_, index) => weeks?.get(count - 1 - index)?.size ?? 0);
}

function topAreas(editsAfter) {
	const areas = new Map();
	for (const [file, count] of editsAfter) {
		const area = file.split('/').slice(0, 3).join('/');
		areas.set(area, (areas.get(area) ?? 0) + count);
	}
	return [...areas.entries()]
		.sort((left, right) => right[1] - left[1])
		.slice(0, 5)
		.map(([area, edits]) => ({ area, edits }));
}

