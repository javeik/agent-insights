import { element, factList, formatClock, pluralize, postJson, preserveFocus, svgElement } from './shared.js';

const DAY_MS = 86_400_000;
const TABS = [
	{ id: 'hits', label: 'Hits' },
	{ id: 'unused', label: 'Unused' },
	{ id: 'outdated', label: 'Out of date' },
	{ id: 'dead', label: 'Dead references' },
	{ id: 'candidates', label: 'Candidates' },
];
export const HEALTH_LABELS = { hit: 'Hit', rare: 'Rare', unused: 'Unused', stale: 'Out of date' };
const FLAG_LABELS = {
	unused: 'Not used in this period',
	rare: 'Used in fewer than 3 sessions',
	'subagent-only': 'Only subagents use it',
	'unused-since-edit': 'Not used since it was last edited',
	'often-corrected': 'Often followed by a correction from you',
	'failures-after-use': 'Tool failures are common right after it loads',
	reloaded: 'Re-read later in the same task',
	'run-without-loading': 'Its commands often run without it being loaded',
};
const ISSUE_LABELS = {
	'missing-link': 'Broken link',
	'missing-path': 'Path no longer exists',
	'missing-skill': 'Refers to a skill that no longer exists',
	'missing-agent': 'Refers to an agent that no longer exists',
	'missing-script': 'pnpm script no longer exists',
	'missing-identifier': 'Code name not found in the repo',
	drift: 'Referenced code changed since the skill was edited',
};
const KIND_LABELS = {
	command: 'Repeated command',
	'not-loaded': 'Skill not loaded',
	'fail-fix': 'Fails, then fixed',
	'edit-area': 'Unguided edits',
	instruction: 'Repeated instruction',
	question: 'Repeated question',
	lookup: 'Repeated lookup',
};
const KIND_WHY = {
	command: 'The agent keeps running this command and no skill or instruction explains it. A skill could capture when and how to run it.',
	'not-loaded': "A skill explains this command, but the agent usually runs it without loading that skill. The skill's description may not match how the work is asked for.",
	'fail-fix': 'This command often fails and is then fixed by a similar call. A skill could record the right way to run it the first time.',
	'edit-area': 'Edits in this folder usually happen with no skill loaded and no skill mentions the folder. Conventions for it may be worth writing down.',
	instruction: 'You have written much the same instruction in several sessions. It could become a skill or a line in the instructions.',
	question: 'The agent asks you much the same question in several sessions. The answer could be written down once.',
	lookup: 'The agent looks up the same source in several sessions. A short reference skill could save the lookups.',
};

export function createSkillHealthView({ elements, details, onShowOnMap }) {
	const state = { payload: undefined, tab: 'hits', selected: undefined, focusDetails: false, requested: false, busy: false };

	elements.analyse.addEventListener('click', async () => {
		// aria-disabled rather than disabled, so keyboard focus stays on the button while the analysis runs.
		if (elements.analyse.getAttribute('aria-disabled') === 'true') {
			return;
		}
		elements.analyse.setAttribute('aria-disabled', 'true');
		try {
			setPayload(await postJson('analyse'));
		} catch (error) {
			elements.summary.textContent = error.message;
		}
	});
	renderTabs();

	async function activate() {
		if (state.requested) {
			render();
			return;
		}
		state.requested = true;
		elements.summary.textContent = 'Starting analysis…';
		try {
			const response = await fetch('skills', { cache: 'no-store' });
			setPayload(await response.json());
		} catch (error) {
			elements.summary.textContent = `Could not load skill health: ${error.message}`;
		}
	}

	function setPayload(payload) {
		state.payload = payload;
		if (state.pendingSkill && payload?.result) {
			const name = state.pendingSkill;
			state.pendingSkill = undefined;
			selectSkill(name);
			return;
		}
		render();
	}

	function render() {
		preserveFocus(() => {
			renderStatus();
			renderTabs();
			renderPanel();
		});
	}

	function renderProgress(running, progress) {
		elements.progress.hidden = !running;
		elements.analyse.setAttribute('aria-disabled', String(running));
		if (running) {
			const { done = 0, total = 0 } = progress ?? {};
			elements.progressBar.max = Math.max(1, total);
			elements.progressBar.value = done;
			elements.progressText.textContent = total ? `Reading session ${done} of ${total}…` : 'Finding sessions…';
		}
	}

	function renderStatus() {
		const payload = state.payload;
		const running = payload?.status === 'running';
		renderProgress(running, payload?.progress);
		const result = payload?.result;
		const parts = [];
		if (running) {
			parts.push(`Analysing the last ${payload.days} days of sessions in this repo…`);
		}
		if (payload?.status === 'error') {
			parts.push(`${payload.error ?? 'Analysis failed.'}${result ? ' Showing the previous results.' : ''}`);
		}
		if (result && !running) {
			parts.push(`Last ${result.days} days · ${pluralize(result.sessionsAnalysed, 'session')} in this repo, ${result.sessionsWithSkills} used a skill · analysed ${formatClock(result.computedAt)}`);
		}
		if (result?.warning) {
			parts.push(result.warning);
		}
		const text = parts.join(' ');
		if (elements.summary.textContent !== text) {
			elements.summary.textContent = text;
		}
	}

	function counts(result) {
		return {
			hits: result.skills.filter((skill) => skill.uses.sessions > 0).length,
			unused: unusedSkills(result).length,
			outdated: outdatedSkills(result).length,
			dead: result.deadReferences.length,
			candidates: result.candidates.length,
		};
	}

	function renderTabs() {
		const result = state.payload?.result;
		const tabCounts = result ? counts(result) : {};
		elements.tabs.replaceChildren(
			...TABS.map((tab, index) =>
				element(
					'button',
					{
						type: 'button',
						role: 'tab',
						id: `health-tab-${tab.id}`,
						'aria-selected': String(tab.id === state.tab),
						'aria-controls': 'health-tabpanel',
						tabindex: tab.id === state.tab ? '0' : '-1',
						dataset: { key: `tab:${tab.id}` },
						onclick: () => selectTab(tab.id),
						onkeydown: (event) => {
							const targets = { ArrowRight: (index + 1) % TABS.length, ArrowLeft: (index - 1 + TABS.length) % TABS.length, Home: 0, End: TABS.length - 1 };
							if (event.key in targets) {
								event.preventDefault();
								const next = TABS[targets[event.key]];
								selectTab(next.id);
								elements.tabs.querySelector(`#health-tab-${next.id}`)?.focus();
							}
						},
					},
					[tab.label, tabCounts[tab.id] !== undefined ? element('span', { class: 'tab-count', text: tabCounts[tab.id] }) : undefined],
				),
			),
		);
		elements.panel.setAttribute('aria-labelledby', `health-tab-${state.tab}`);
	}

	function selectTab(tabId) {
		state.tab = tabId;
		render();
	}

	function renderPanel() {
		const result = state.payload?.result;
		if (!result) {
			elements.panel.replaceChildren(element('p', { class: 'muted', text: state.payload?.status === 'error' ? 'No results.' : 'Results appear here when the analysis finishes.' }));
			renderDetails();
			return;
		}
		const views = { hits: hitsView, unused: unusedView, outdated: outdatedView, dead: deadView, candidates: candidatesView };
		elements.panel.replaceChildren(...views[state.tab](result).filter(Boolean));
		renderDetails();
	}

	function hitsView(result) {
		const used = result.skills.filter((skill) => skill.uses.sessions > 0);
		return [
			element('p', { class: 'section-note', text: 'Sessions where each skill was used: invoked, or its SKILL.md read by the agent or a subagent.' }),
			table(
				['Skill', 'Sessions', 'Trend (weeks)', 'Main / subagents', 'Last used', 'Signals'],
				used.map((skill) => [
					skillButton(skill),
					{ text: skill.uses.sessions, num: true },
					{ node: trendChart(skill.trend) },
					{ text: `${skill.uses.mainUses} / ${skill.uses.subagentUses}`, num: true },
					{ text: ago(skill.uses.lastUsedAt, result.computedAt) },
					{ node: signalChip(skill) },
				]),
			),
			result.coLoaded.length ? element('h3', { text: 'Often loaded together' }) : undefined,
			result.coLoaded.length
				? element(
						'ul',
						{ class: 'plain-list pair-list' },
						result.coLoaded.map((pair) =>
							element('li', {}, [
								pair.skills.map((name) => skillLink(result, name)).flatMap((node, index) => (index ? [' + ', node] : [node])),
								element('span', { class: 'muted', text: ` · ${pluralize(pair.sessions, 'session')}, ${Math.round(pair.share * 100)}% of the time` }),
							].flat()),
						),
					)
				: undefined,
		];
	}

	function unusedView(result) {
		const skills = unusedSkills(result);
		if (skills.length === 0) {
			return [element('p', { class: 'muted', text: 'Every skill was used in at least 3 sessions.' })];
		}
		return [
			element('p', { class: 'section-note', text: 'Skills that are unused, rarely used, only used by subagents, or not used since their last edit.' }),
			table(
				['Skill', 'Status', 'Sessions', 'Last used', 'Last edited'],
				skills.map((skill) => [
					skillButton(skill),
					{ text: skill.flags.filter((flag) => USAGE_FLAGS.includes(flag)).map((flag) => FLAG_LABELS[flag]).join('; ') },
					{ text: skill.uses.sessions, num: true },
					{ text: ago(skill.uses.lastUsedAt, result.computedAt) },
					{ text: ago(skill.lastEditedAt, result.computedAt) },
				]),
			),
		];
	}

	function outdatedView(result) {
		const skills = outdatedSkills(result);
		if (skills.length === 0) {
			return [element('p', { class: 'muted', text: 'No out-of-date references or warning signals found.' })];
		}
		return [
			element('p', { class: 'section-note', text: 'Broken references in the skill file, code that moved on since it was edited, and usage signals worth a look. Signals are hints, not verdicts.' }),
			element(
				'div',
				{ class: 'card-grid' },
				skills.map((skill) =>
					element('article', { class: `health-card health-${skill.health}` }, [
						element('div', { class: 'card-head' }, [element('h3', {}, [skillButton(skill)]), healthBadge(skill.health)]),
						element(
							'ul',
							{ class: 'issue-list' },
							[
								...skill.issues.map((issue) => element('li', { class: `issue ${issue.severity}` }, [element('strong', { text: ISSUE_LABELS[issue.kind] ?? issue.kind }), `: ${issue.detail}`])),
								...skill.flags.filter((flag) => !USAGE_FLAGS.includes(flag)).map((flag) => element('li', { class: 'issue signal', text: FLAG_LABELS[flag] ?? flag })),
							],
						),
					]),
				),
			),
		];
	}

	function deadView(result) {
		if (result.deadReferences.length === 0) {
			return [element('p', { class: 'muted', text: 'No references to missing skills.' })];
		}
		return [
			element('p', { class: 'section-note', text: 'Skill names that past sessions used or repository files still mention, but that no longer exist in .github/skills. Usually renamed or removed skills.' }),
			table(
				['Name', 'Past sessions', 'Last used', 'Still referenced by'],
				result.deadReferences.map((entry) => [
					{ text: entry.name },
					{ text: entry.sessions, num: true },
					{ text: ago(entry.lastUsedAt, result.computedAt) },
					{ node: entry.referencedBy.length ? element('ul', { class: 'plain-list mono' }, entry.referencedBy.map((file) => element('li', { text: file }))) : element('span', { class: 'muted', text: 'No files' }) },
				]),
			),
		];
	}

	function candidatesView(result) {
		if (result.candidates.length === 0) {
			return [element('p', { class: 'muted', text: 'No recurring work stood out as missing a skill.' })];
		}
		const shared = new Set(state.payload.shared ?? []);
		return [
			element('p', { class: 'section-note', text: 'Recurring work that no skill covers. Review the evidence and choose Share with agent to let the agent use it for a draft.' }),
			element(
				'div',
				{ class: 'card-grid' },
				result.candidates.map((candidate) =>
					element('article', { class: `health-card candidate kind-${candidate.kind}`, 'aria-current': state.selected?.id === candidate.id ? 'true' : undefined }, [
						element('div', { class: 'card-head' }, [
							element('span', { class: 'badge', text: KIND_LABELS[candidate.kind] ?? candidate.kind }),
							shared.has(candidate.id) ? element('span', { class: 'badge shared', text: 'Shared with agent' }) : undefined,
						]),
						element('h3', { class: 'candidate-title', text: candidate.title }),
						element('p', { class: 'card-sub', text: candidateCounts(candidate) }),
						candidate.relatedSkills.length ? element('p', { class: 'card-sub', text: `Related: ${candidate.relatedSkills.join(', ')}` }) : undefined,
						element('button', {
							type: 'button',
							class: 'link-button',
							dataset: { key: `candidate:${candidate.id}` },
							text: 'Review evidence',
							onclick: () => select({ type: 'candidate', id: candidate.id }),
						}),
					]),
				),
			),
		];
	}

	function renderDetails() {
		const result = state.payload?.result;
		const focus = state.focusDetails;
		const returnKey = state.returnKey;
		state.focusDetails = false;
		if (!result || !state.selected) {
			return;
		}
		if (state.selected.type === 'skill') {
			const skill = result.skills.find((candidate) => candidate.name === state.selected.id);
			if (skill) {
				details.show(skillDetails(result, skill), { focus, returnKey });
				return;
			}
		}
		if (state.selected.type === 'candidate') {
			const candidate = result.candidates.find((entry) => entry.id === state.selected.id);
			if (candidate) {
				details.show(candidateDetails(candidate), { focus, returnKey });
				return;
			}
		}
		state.selected = undefined;
		details.clear();
	}

	function skillDetails(result, skill) {
		const behaviour = skill.behaviour;
		const partners = result.coLoaded.filter((pair) => pair.skills.includes(skill.name)).map((pair) => pair.skills.find((name) => name !== skill.name));
		const notLoaded = result.candidates.filter((candidate) => skill.notLoadedCandidates.includes(candidate.id));
		return [
			element('h3', { text: skill.name }),
			element('p', {}, [healthBadge(skill.health)]),
			skill.description ? element('p', { text: skill.description }) : undefined,
			factList([
				['Sessions', String(skill.uses.sessions)],
				['Invoked', String(skill.uses.invocations)],
				['SKILL.md read', String(skill.uses.reads)],
				['Main / subagents', `${skill.uses.mainUses} / ${skill.uses.subagentUses}`],
				['Last used', ago(skill.uses.lastUsedAt, result.computedAt)],
				['Last edited', ago(skill.lastEditedAt, result.computedAt)],
				['File', skill.file],
			]),
			element('h3', { text: `Weekly sessions, last ${result.days} days` }),
			trendChart(skill.trend, { large: true }),
			skill.issues.length ? element('h3', { text: `Issues (${skill.issues.length})` }) : undefined,
			skill.issues.length
				? element(
						'ul',
						{ class: 'issue-list' },
						skill.issues.map((issue) =>
							element('li', { class: `issue ${issue.severity}` }, [
								element('strong', { text: ISSUE_LABELS[issue.kind] ?? issue.kind }),
								`: ${issue.detail}`,
								issue.files?.length ? element('ul', { class: 'plain-list mono' }, issue.files.slice(0, 8).map((file) => element('li', { text: file }))) : undefined,
							]),
						),
					)
				: undefined,
			skill.flags.length ? element('h3', { text: 'Signals' }) : undefined,
			skill.flags.length ? element('ul', { class: 'issue-list' }, skill.flags.map((flag) => element('li', { class: 'issue signal', text: FLAG_LABELS[flag] ?? flag }))) : undefined,
			behaviour
				? factList([
						['Failures right after', percent(behaviour.failureRateAfter, `of ${behaviour.followUpCalls} calls`)],
						['Corrections after', percent(behaviour.correctionRate, `(${pluralize(behaviour.corrections, 'time')})`)],
						['Reached commit or PR', percent(behaviour.reachedCommitRate)],
						['Re-read in same task', String(behaviour.reloads)],
					])
				: undefined,
			behaviour?.topEditAreas.length ? element('h3', { text: 'Where edits happen after it loads' }) : undefined,
			behaviour?.topEditAreas.length
				? element('ul', { class: 'plain-list mono' }, behaviour.topEditAreas.map((area) => element('li', {}, [area.area, element('span', { class: 'muted', text: ` · ${pluralize(area.edits, 'edit')}` })])))
				: undefined,
			partners.length ? element('h3', { text: 'Often loaded with' }) : undefined,
			partners.length ? element('p', {}, partners.flatMap((name, index) => (index ? [', ', skillLink(result, name)] : [skillLink(result, name)]))) : undefined,
			notLoaded.length ? element('h3', { text: 'Run without it being loaded' }) : undefined,
			notLoaded.length
				? element(
						'ul',
						{ class: 'plain-list' },
						notLoaded.map((candidate) =>
							element('li', {}, [
								element('button', { type: 'button', class: 'link-button', dataset: { key: `skill-candidate:${candidate.id}` }, text: candidate.title, onclick: () => openCandidate(candidate.id) }),
							]),
						),
					)
				: undefined,
			element('button', { type: 'button', class: 'details-action', dataset: { key: `show-on-map:${skill.name}` }, text: 'Show on map', onclick: () => onShowOnMap(skill.name) }),
		];
	}

	function candidateDetails(candidate) {
		const isShared = (state.payload.shared ?? []).includes(candidate.id);
		const draftPath = `.github/skills/${candidate.suggestedName}/SKILL.md`;
		return [
			element('p', {}, [element('span', { class: 'badge', text: KIND_LABELS[candidate.kind] ?? candidate.kind })]),
			element('h3', { text: candidate.title }),
			element('p', { text: KIND_WHY[candidate.kind] ?? '' }),
			factList([
				['Sessions', String(candidate.sessions)],
				['Occurrences', String(candidate.runs)],
				['Failures', String(candidate.failures)],
				candidate.loadedShare !== undefined ? ['Skill loaded', percent(candidate.loadedShare, 'of the time')] : undefined,
				candidate.relatedSkills.length ? ['Related skills', candidate.relatedSkills.join(', ')] : undefined,
				['Suggested draft', draftPath],
				['Candidate id', candidate.id],
			]),
			element('section', { class: `share-box${isShared ? ' shared' : ''}` }, [
				element('h3', { text: isShared ? 'Shared with the agent' : 'Share with the agent' }),
				element('p', {
					text: isShared
						? `The agent can now read the examples below. Ask it to "draft a skill for candidate ${candidate.id}" and it creates an uncommitted ${draftPath} for you to review.`
						: 'Sharing lets the agent read the masked examples below when you ask it to draft a skill. They then become part of this chat: saved in its history and sent to the model.',
				}),
				element('button', {
					type: 'button',
					class: isShared ? '' : 'primary',
					dataset: { key: `share:${candidate.id}` },
					text: isShared ? 'Stop sharing' : 'Share with agent',
					'aria-busy': state.sharing ? 'true' : undefined,
					onclick: async () => {
						// Not disabled while pending: a disabled button drops keyboard focus.
						if (state.sharing) {
							return;
						}
						state.sharing = true;
						try {
							setPayload(await postJson('share', { id: candidate.id, shared: !isShared }));
						} catch (error) {
							elements.summary.textContent = error.message;
						} finally {
							state.sharing = false;
						}
					},
				}),
			]),
			element('h3', { text: `Examples (${candidate.evidence.examples.length})` }),
			element(
				'ol',
				{ class: 'evidence-list' },
				candidate.evidence.examples.map((example) =>
					element('li', {}, [
						element('pre', { text: example.text }),
						element('span', { class: 'muted', text: [example.date, example.outcome && example.outcome !== 'ok' ? example.outcome : undefined, example.count ? pluralize(example.count, 'edit') : undefined].filter(Boolean).join(' · ') }),
						example.error ? element('p', { class: 'warnings', text: example.error }) : undefined,
					]),
				),
			),
			candidate.evidence.requests.length ? element('h3', { text: 'What you asked for in those sessions' }) : undefined,
			candidate.evidence.requests.length
				? element('ol', { class: 'evidence-list' }, candidate.evidence.requests.map((request) => element('li', {}, [element('pre', { text: request.text }), element('span', { class: 'muted', text: request.date ?? '' })])))
				: undefined,
		];
	}

	function select(selection) {
		state.selected = selection;
		state.focusDetails = true;
		state.returnKey = document.activeElement?.dataset?.key;
		render();
	}

	function openCandidate(id) {
		state.tab = 'candidates';
		select({ type: 'candidate', id });
	}

	function selectSkill(name) {
		const result = state.payload?.result;
		const skill = result?.skills.find((candidate) => candidate.name === name);
		if (skill) {
			state.tab = tabForSkill(skill);
			select({ type: 'skill', id: name });
		} else {
			state.pendingSkill = name;
		}
	}

	function skillButton(skill) {
		return element('button', {
			type: 'button',
			class: 'link-button',
			'aria-pressed': String(state.selected?.type === 'skill' && state.selected.id === skill.name),
			dataset: { key: `skill:${state.tab}:${skill.name}` },
			text: skill.name,
			onclick: () => select({ type: 'skill', id: skill.name }),
		});
	}

	function skillLink(result, name) {
		return result.skills.some((skill) => skill.name === name)
			? element('button', { type: 'button', class: 'link-button', dataset: { key: `skill-link:${name}` }, text: name, onclick: () => select({ type: 'skill', id: name }) })
			: element('span', { text: name });
	}

	return {
		activate,
		setPayload,
		setProgress({ running, progress }) {
			if (state.payload) {
				state.payload = { ...state.payload, status: running ? 'running' : state.payload.status, progress };
			}
			renderProgress(running, progress);
		},
		selectSkill,
		clearSelection() {
			state.selected = undefined;
			render();
		},
		renderDetails() {
			if (state.selected) {
				renderDetails();
			} else {
				details.clear();
			}
		},
		healthOf(name) {
			return state.payload?.result?.skills.find((skill) => skill.name === name);
		},
	};
}

const USAGE_FLAGS = ['unused', 'rare', 'subagent-only', 'unused-since-edit'];

function tabForSkill(skill) {
	if (skill.issues.length) {
		return 'outdated';
	}
	if (skill.flags.some((flag) => USAGE_FLAGS.includes(flag))) {
		return 'unused';
	}
	return 'hits';
}

function unusedSkills(result) {
	return result.skills.filter((skill) => skill.flags.some((flag) => USAGE_FLAGS.includes(flag)));
}

function outdatedSkills(result) {
	return result.skills
		.filter((skill) => skill.issues.length || skill.flags.some((flag) => !USAGE_FLAGS.includes(flag)))
		.sort((left, right) => severityRank(right) - severityRank(left) || left.name.localeCompare(right.name));
}

function severityRank(skill) {
	return skill.issues.filter((issue) => issue.severity === 'error').length * 100 + skill.issues.filter((issue) => issue.severity === 'warning').length * 10 + skill.flags.length;
}

export function healthBadge(health) {
	return element('span', { class: `badge health-badge health-${health}`, text: HEALTH_LABELS[health] ?? health });
}

function signalChip(skill) {
	if (!skill.warnings) {
		return element('span', { class: 'muted', text: '–' });
	}
	const names = skill.flags.filter((flag) => !USAGE_FLAGS.includes(flag)).map((flag) => FLAG_LABELS[flag] ?? flag);
	return element('span', { class: 'badge warn', title: names.join('\n') }, [pluralize(skill.warnings, 'signal'), element('span', { class: 'visually-hidden', text: `: ${names.join('; ')}` })]);
}

function trendChart(trend, { large = false } = {}) {
	const width = large ? 260 : 96;
	const height = large ? 40 : 18;
	const max = Math.max(1, ...trend);
	const barWidth = width / Math.max(1, trend.length);
	const total = trend.reduce((sum, value) => sum + value, 0);
	const recent = trend.slice(-4).reduce((sum, value) => sum + value, 0);
	return element('span', { class: 'trend' }, [
		svgElement(
			'svg',
			{ width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true', class: 'trend-chart' },
			trend.map((value, index) => {
				const barHeight = value ? Math.max(2, (value / max) * height) : 1;
				return svgElement('rect', { x: index * barWidth + 1, y: height - barHeight, width: Math.max(1, barWidth - 2), height: barHeight, class: value ? 'trend-bar' : 'trend-empty' });
			}),
		),
		element('span', { class: 'visually-hidden', text: `${total} session-weeks in total, ${recent} in the last 4 weeks` }),
	]);
}

function table(headings, rows) {
	return element('div', { class: 'table-scroll' }, [
		element('table', { class: 'health-table' }, [
			element('thead', {}, [element('tr', {}, headings.map((heading) => element('th', { scope: 'col', text: heading })))]),
			element(
				'tbody',
				{},
				rows.map((cells) =>
					element(
						'tr',
						{},
						cells.map((cell) => {
							if (cell instanceof Node) {
								return element('td', {}, [cell]);
							}
							return element('td', { class: cell.num ? 'num' : undefined, text: cell.node ? undefined : cell.text }, cell.node ? [cell.node] : []);
						}),
					),
				),
			),
		]),
	]);
}

function candidateCounts(candidate) {
	return [pluralize(candidate.sessions, 'session'), pluralize(candidate.runs, 'occurrence'), candidate.failures ? pluralize(candidate.failures, 'failure') : undefined].filter(Boolean).join(' · ');
}

function percent(value, suffix) {
	if (value === undefined || value === null) {
		return '–';
	}
	return `${Math.round(value * 100)}%${suffix ? ` ${suffix}` : ''}`;
}

function ago(time, now) {
	if (!time) {
		return '–';
	}
	const days = Math.floor((now - time) / DAY_MS);
	if (days <= 0) return 'today';
	if (days === 1) return 'yesterday';
	return `${days} days ago`;
}
