import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

const MARKDOWN_LINK = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const INLINE_CODE = /`([^`\n]+)`/g;
const CODE_FENCE = /```[^\n]*\n([\s\S]*?)```/g;
const PATH_LIKE = /^(?:\.{1,2}\/)?(?:[\w@.\[\]-]+\/)+[\w@.\[\]*-]*\/?$/;
const SKILL_PATH = /([\w.~@:\/-]*?)skills\/([a-z0-9][a-z0-9-]*)(\/SKILL\.md|\/|(?![\w-]))/g;
const SIBLING_SKILL = /(?<![\w-])\.\.\/([a-z0-9][a-z0-9-]*)\/SKILL\.md/g;
const PLACEHOLDER_NAME = /(?:^|use)(?:My|Your|Some|Foo|Bar|Baz|Example|Sample|Placeholder|Something|Xyz)|Name$|^(?:Component|Feature|Thing|Item)$/;
const AGENT_REFERENCE = /agents\/([a-z0-9][a-z0-9-]*)\.agent\.md/g;
const PNPM_COMMAND = /\bpnpm\s+([^\n`|&;]+)/g;
const HOOK_NAME = /^use[A-Z][A-Za-z0-9]+$/;
// Only hook names: component and constant names in skill examples are usually illustrative.
const CODE_IDENTIFIERS = [/\b(use[A-Z][A-Za-z0-9]+)\s*\(/g];
const IMPORT_NAMES = /import\s+(?:type\s+)?\{([^}]+)\}\s+from/g;
const PNPM_VALUE_FLAGS = new Set(['--filter', '-F', '-C', '--dir', '--workspace-dir', '--reporter', '--loglevel']);
const PNPM_BUILTINS = new Set([
	'add', 'audit', 'config', 'create', 'dedupe', 'dlx', 'env', 'exec', 'fetch', 'i', 'import', 'init', 'install', 'link', 'list', 'ls',
	'outdated', 'pack', 'patch', 'patch-commit', 'prune', 'publish', 'rebuild', 'remove', 'rm', 'root', 'setup', 'store', 'un', 'uninstall',
	'unlink', 'up', 'update', 'why', 'run', 'test', 'start', 'licenses', 'server', 'deploy', 'doctor',
]);
const DRIFT_WARNING_COMMITS = 10;
const DRIFT_INFO_COMMITS = 3;
const REFERENCE_FILES = ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'];
const MAX_IDENTIFIERS = 300;
const SOURCE_GLOBS = ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs', '*.vue', '*.svelte'];
const MAX_SOURCE_BYTES = 2_000_000;
const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

function runGit(root, args) {
	return new Promise((resolve) => {
		execFile('git', args, { cwd: root, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
			if (!error) {
				resolve(stdout);
			} else {
				// git grep exits with 1 when nothing matches; any other failure means git is unavailable here.
				resolve(error.code === 1 ? '' : undefined);
			}
		});
	});
}

export async function readRepoSkills(root) {
	const directory = path.join(root, '.github', 'skills');
	const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
	const skills = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) {
			continue;
		}
		const file = path.join(directory, entry.name, 'SKILL.md');
		const text = await readFile(file, 'utf8').catch(() => undefined);
		if (text === undefined) {
			continue;
		}
		const description = /^description:\s*['"]?(.+?)['"]?\s*$/m.exec(text.split(/\n---/)[0] ?? '')?.[1] ?? '';
		skills.push({ name: entry.name, file: path.relative(root, file).split(path.sep).join('/'), dir: path.dirname(file), body: text, description });
	}
	return skills.sort((left, right) => left.name.localeCompare(right.name));
}

export async function checkStaleness({ root, skills }) {
	const known = new Set(skills.map((skill) => skill.name));
	const agents = new Set(
		(await readdir(path.join(root, '.github', 'agents')).catch(() => [])).filter((name) => name.endsWith('.agent.md')).map((name) => name.slice(0, -'.agent.md'.length)),
	);
	const scripts = await collectScripts(root);
	const topLevel = new Set(await readdir(root).catch(() => []));
	const isGitRepo = (await runGit(root, ['rev-parse', '--is-inside-work-tree']))?.trim() === 'true';

	const perSkill = new Map();
	const identifiers = new Map();
	for (const skill of skills) {
		const issues = [];
		const referencedPaths = new Set();
		for (const target of linkTargets(skill.body)) {
			const resolved = path.resolve(skill.dir, target);
			if (await exists(resolved)) {
				addInside(referencedPaths, root, resolved);
			} else if (skillReferences(target).size === 0) {
				issues.push({ kind: 'missing-link', severity: 'error', detail: target });
			}
		}
		for (const candidate of inlinePaths(skill.body, topLevel)) {
			const resolved = path.resolve(root, candidate);
			if (await exists(resolved)) {
				addInside(referencedPaths, root, resolved);
			} else {
				issues.push({ kind: 'missing-path', severity: 'error', detail: candidate });
			}
		}
		for (const name of skillReferences(skill.body)) {
			if (name !== skill.name && !known.has(name)) {
				issues.push({ kind: 'missing-skill', severity: 'error', detail: name });
			}
		}
		for (const name of agentReferences(skill.body)) {
			if (!agents.has(name)) {
				issues.push({ kind: 'missing-agent', severity: 'error', detail: name });
			}
		}
		if (scripts.size) {
			for (const script of pnpmScripts(skill.body)) {
				if (!scripts.has(script)) {
					issues.push({ kind: 'missing-script', severity: 'error', detail: `pnpm ${script}` });
				}
			}
		}
		for (const name of codeIdentifiers(skill.body)) {
			identifiers.set(name, [...(identifiers.get(name) ?? []), skill.name]);
		}
		perSkill.set(skill.name, { issues: dedupeIssues(issues), referencedPaths: [...referencedPaths], lastEditedAt: undefined });
	}

	if (isGitRepo) {
		const missing = await missingIdentifiers(root, [...identifiers.keys()].slice(0, MAX_IDENTIFIERS));
		for (const name of missing) {
			for (const skillName of identifiers.get(name)) {
				perSkill.get(skillName).issues.push({ kind: 'missing-identifier', severity: 'warning', detail: name });
			}
		}
		for (const skill of skills) {
			const entry = perSkill.get(skill.name);
			const relativeDir = path.relative(root, skill.dir).split(path.sep).join('/');
			const lastEdit = Number((await runGit(root, ['log', '-1', '--format=%ct', '--', relativeDir]))?.trim());
			if (!Number.isFinite(lastEdit) || lastEdit === 0) {
				continue;
			}
			entry.lastEditedAt = lastEdit * 1000;
			const paths = entry.referencedPaths.filter((referenced) => !referenced.startsWith(relativeDir));
			if (paths.length === 0) {
				continue;
			}
			const log = await runGit(root, ['log', `--since=@${lastEdit + 1}`, '--format=commit', '--name-only', '--', ...paths]);
			const commits = log ? log.split('\n').filter((line) => line === 'commit').length : 0;
			if (commits >= DRIFT_INFO_COMMITS) {
				const changed = [...new Set((log ?? '').split('\n').filter((line) => line && line !== 'commit'))];
				entry.issues.push({
					kind: 'drift',
					severity: commits >= DRIFT_WARNING_COMMITS ? 'warning' : 'info',
					detail: `${commits} commits changed referenced code since the skill was last edited`,
					files: changed.slice(0, 20),
					commits,
				});
			}
		}
	}
	return perSkill;
}

// Always-loaded guidance: anything it already explains is not worth a separate skill.
export async function readInstructionText(root) {
	const files = [...REFERENCE_FILES];
	for (const name of await readdir(path.join(root, '.github', 'instructions')).catch(() => [])) {
		if (name.endsWith('.md')) {
			files.push(`.github/instructions/${name}`);
		}
	}
	const texts = await Promise.all(files.map((file) => readFile(path.join(root, file), 'utf8').catch(() => '')));
	return texts.join('\n');
}

// Skill names referenced by agents, skills or instruction files that no longer exist in .github/skills.
export async function findDeadReferences(root, skills) {
	const known = new Set(skills.map((skill) => skill.name));
	const files = [...REFERENCE_FILES];
	for (const [directory, suffix] of [
		['.github/agents', '.md'],
		['.github/instructions', '.md'],
	]) {
		for (const name of await readdir(path.join(root, directory)).catch(() => [])) {
			if (name.endsWith(suffix)) {
				files.push(`${directory}/${name}`);
			}
		}
	}
	for (const skill of skills) {
		files.push(skill.file);
	}
	const references = new Map();
	for (const file of files) {
		const text = await readFile(path.join(root, file), 'utf8').catch(() => undefined);
		if (text === undefined) {
			continue;
		}
		for (const name of skillReferences(text)) {
			if (!known.has(name)) {
				references.set(name, [...new Set([...(references.get(name) ?? []), file])]);
			}
		}
	}
	return references;
}

function linkTargets(body) {
	const targets = new Set();
	for (const match of body.matchAll(MARKDOWN_LINK)) {
		const target = match[1].split('#')[0].split('?')[0];
		if (target && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('<')) {
			try {
				targets.add(decodeURIComponent(target));
			} catch {
				// A stray % in a link is not a valid path; skip it rather than failing the analysis.
			}
		}
	}
	return targets;
}

// Only root-relative paths whose first segment exists in the repository are checked: `./x` and `../x` in prose are relative to some other file, and `@scope/pkg/sub` is a package specifier.
function inlinePaths(body, topLevel) {
	const paths = new Set();
	for (const match of body.matchAll(INLINE_CODE)) {
		let token = match[1].trim().replace(/:\d+(?::\d+)?$/, '');
		if (!PATH_LIKE.test(token) || /[<>{}]|\.\.\./.test(token)) {
			continue;
		}
		const wildcard = token.search(/[*\[]/);
		if (wildcard !== -1) {
			token = token.slice(0, token.lastIndexOf('/', wildcard) + 1);
		}
		const first = token.split('/')[0];
		if (token && !token.startsWith('./') && !token.startsWith('../') && topLevel.has(first)) {
			paths.add(token.replace(/\/$/, '') || token);
		}
	}
	return paths;
}

// Repository skill references only: `.github/skills/x`, `skills/x/SKILL.md`, `../x/SKILL.md`; personal or plugin skill paths are ignored.
function skillReferences(text) {
	const names = new Set();
	for (const match of text.matchAll(SKILL_PATH)) {
		const prefix = match[1];
		const repositoryPrefix = prefix === '' || /(?:^|\/)(?:\.\.?\/)+$/.test(prefix) || /(?:^|\/)\.github\/$/.test(prefix) || prefix === './' || prefix === '../';
		if (repositoryPrefix && !/\.copilot|node_modules|[a-z]+:/.test(prefix)) {
			names.add(match[2].toLowerCase());
		}
	}
	for (const match of text.matchAll(SIBLING_SKILL)) {
		names.add(match[1].toLowerCase());
	}
	return names;
}

function agentReferences(text) {
	return new Set([...text.matchAll(AGENT_REFERENCE)].map((match) => match[1]));
}

// Code spans and fences only: prose like "the pnpm workspace" is not a command.
function pnpmScripts(text) {
	const scripts = new Set();
	const code = [...text.matchAll(CODE_FENCE)].map((match) => match[1]).concat([...text.matchAll(INLINE_CODE)].map((match) => match[1])).join('\n');
	for (const match of code.matchAll(PNPM_COMMAND)) {
		const tokens = match[1].trim().split(/\s+/);
		for (let index = 0; index < tokens.length; index += 1) {
			const token = tokens[index];
			if (PNPM_VALUE_FLAGS.has(token)) {
				index += 1;
				continue;
			}
			if (token.startsWith('-')) {
				continue;
			}
			if (token === 'run') {
				continue;
			}
			if (!PNPM_BUILTINS.has(token) && /^[a-z][\w:.-]*$/i.test(token)) {
				scripts.add(token);
			}
			break;
		}
	}
	return scripts;
}

function codeIdentifiers(body) {
	const names = new Set();
	for (const match of body.matchAll(INLINE_CODE)) {
		const token = match[1].trim().replace(/\(.*$/, '');
		if (HOOK_NAME.test(token)) {
			names.add(token);
		}
	}
	for (const fence of body.matchAll(CODE_FENCE)) {
		const code = fence[1];
		for (const pattern of CODE_IDENTIFIERS) {
			for (const match of code.matchAll(pattern)) {
				names.add(match[1]);
			}
		}
		for (const match of code.matchAll(IMPORT_NAMES)) {
			for (const part of match[1].split(',')) {
				const name = part.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, '');
				if (HOOK_NAME.test(name)) {
					names.add(name);
				}
			}
		}
	}
	return names;
}

// Reads tracked source files directly: `git grep` with many fixed-string patterns takes tens of seconds on a large repository.
async function missingIdentifiers(root, allNames) {
	const names = allNames.filter((name) => !PLACEHOLDER_NAME.test(name));
	if (names.length === 0) {
		return [];
	}
	const listing = await runGit(root, ['ls-files', '-z', '--', ...SOURCE_GLOBS]);
	if (!listing) {
		return [];
	}
	const wanted = new Set(names);
	const found = new Set();
	for (const file of listing.split('\0')) {
		if (!file || file.startsWith('.github/')) {
			continue;
		}
		const text = await readFile(path.join(root, file), 'utf8').catch(() => '');
		if (text.length > MAX_SOURCE_BYTES) {
			continue;
		}
		for (const match of text.matchAll(IDENTIFIER)) {
			if (wanted.has(match[0])) {
				found.add(match[0]);
			}
		}
		if (found.size === wanted.size) {
			break;
		}
	}
	return names.filter((name) => !found.has(name));
}

async function collectScripts(root) {
	const scripts = new Set();
	const manifests = ['package.json'];
	const workspace = await readFile(path.join(root, 'pnpm-workspace.yaml'), 'utf8').catch(() => '');
	const globs = [...workspace.matchAll(/^\s*-\s*['"]?([^'"\n#]+?)['"]?\s*$/gm)].map((match) => match[1].trim()).filter((glob) => !glob.startsWith('!'));
	for (const glob of globs.length ? globs : ['apps/*', 'packages/*']) {
		if (glob.endsWith('/*') && !glob.slice(0, -2).includes('*')) {
			for (const name of await readdir(path.join(root, glob.slice(0, -2))).catch(() => [])) {
				manifests.push(`${glob.slice(0, -2)}/${name}/package.json`);
			}
		} else if (!glob.includes('*')) {
			manifests.push(`${glob}/package.json`);
		}
	}
	for (const manifest of manifests) {
		try {
			const parsed = JSON.parse(await readFile(path.join(root, manifest), 'utf8'));
			for (const name of Object.keys(parsed.scripts ?? {})) {
				scripts.add(name);
			}
		} catch {
			// Not every folder has a manifest.
		}
	}
	return scripts;
}

function dedupeIssues(issues) {
	const seen = new Set();
	return issues.filter((issue) => {
		const key = `${issue.kind}|${issue.detail}`;
		if (seen.has(key)) {
			return false;
		}
		seen.add(key);
		return true;
	});
}

function addInside(set, root, absolute) {
	const relative = path.relative(root, absolute);
	if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
		set.add(relative.split(path.sep).join('/'));
	}
}

async function exists(target) {
	try {
		await access(target);
		return true;
	} catch {
		return false;
	}
}
