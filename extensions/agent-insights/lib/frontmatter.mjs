const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const TOP_LEVEL_KEY = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/;
const NESTED_KEY = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/;

export function splitFrontmatter(text) {
	const match = FRONTMATTER.exec(text);
	if (!match) {
		return { attributes: {}, body: text };
	}
	return { attributes: parseYamlSubset(match[1]), body: text.slice(match[0].length) };
}

// Covers the YAML that agent and skill files use in practice: scalars, block scalars, inline and block lists, and lists of flat maps.
export function parseYamlSubset(source) {
	const lines = source.split(/\r?\n/);
	const attributes = {};
	let index = 0;
	while (index < lines.length) {
		const match = TOP_LEVEL_KEY.exec(lines[index]);
		index += 1;
		if (!match) {
			continue;
		}
		const [, key, rawValue] = match;
		const block = [];
		while (index < lines.length && (lines[index].trim() === '' || /^\s/.test(lines[index]))) {
			block.push(lines[index]);
			index += 1;
		}
		attributes[key] = parseValue(rawValue.trim(), block);
	}
	return attributes;
}

function parseValue(rawValue, block) {
	if (/^[>|][+-]?$/.test(rawValue)) {
		return parseBlockScalar(rawValue, block);
	}
	if (rawValue !== '') {
		const continuation = block.map((line) => line.trim()).filter(Boolean);
		const combined = [rawValue, ...continuation].join(' ');
		return combined.startsWith('[') ? parseInlineList(combined) : parseScalar(combined);
	}
	const meaningful = block.filter((line) => line.trim() !== '');
	if (meaningful.length === 0) {
		return '';
	}
	const joined = meaningful.map((line) => line.trim()).join(' ');
	if (joined.startsWith('[')) {
		return parseInlineList(joined);
	}
	if (meaningful[0].trim().startsWith('- ') || meaningful[0].trim() === '-') {
		return parseBlockList(meaningful);
	}
	return parseNestedMap(meaningful);
}

function parseBlockScalar(indicator, block) {
	const content = block.map((line) => line.trim());
	while (content.length > 0 && content[content.length - 1] === '') {
		content.pop();
	}
	return indicator.startsWith('>') ? content.join(' ').replace(/\s+/g, ' ').trim() : content.join('\n');
}

function parseBlockList(lines) {
	const items = [];
	const itemIndent = indentOf(lines[0]);
	let current;
	for (const line of lines) {
		const trimmed = line.trim();
		if (indentOf(line) === itemIndent && trimmed.startsWith('-')) {
			const itemText = trimmed.replace(/^-\s*/, '');
			const pair = NESTED_KEY.exec(itemText);
			if (pair && !isQuoted(itemText)) {
				current = { [pair[1]]: parseScalar(pair[2]) };
				items.push(current);
			} else {
				current = undefined;
				items.push(parseScalar(itemText));
			}
			continue;
		}
		const pair = NESTED_KEY.exec(trimmed);
		if (current && pair) {
			current[pair[1]] = parseScalar(pair[2]);
		}
	}
	return items;
}

function parseNestedMap(lines) {
	const map = {};
	for (const line of lines) {
		const pair = NESTED_KEY.exec(line.trim());
		if (pair) {
			map[pair[1]] = parseScalar(pair[2]);
		}
	}
	return map;
}

export function parseInlineList(text) {
	const inner = text.trim().replace(/^\[/, '').replace(/\]$/, '');
	return splitOutsideQuotes(inner)
		.map((part) => parseScalar(part.trim()))
		.filter((value) => value !== '');
}

function splitOutsideQuotes(text) {
	const parts = [];
	let current = '';
	let quote;
	for (const char of text) {
		if (quote) {
			if (char === quote) {
				quote = undefined;
			}
			current += char;
		} else if (char === '"' || char === "'") {
			quote = char;
			current += char;
		} else if (char === ',') {
			parts.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	parts.push(current);
	return parts;
}

function parseScalar(text) {
	const trimmed = text.trim();
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n');
	}
	if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
		return parseInlineList(trimmed);
	}
	if (trimmed === 'true') {
		return true;
	}
	if (trimmed === 'false') {
		return false;
	}
	return trimmed;
}

function isQuoted(text) {
	return /^(['"]).*\1$/.test(text.trim());
}

function indentOf(line) {
	return line.length - line.trimStart().length;
}
