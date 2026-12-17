const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

export function element(tag, attributes = {}, children = []) {
	return populate(document.createElement(tag), attributes, children);
}

export function svgElement(tag, attributes = {}, children = []) {
	return populate(document.createElementNS(SVG_NAMESPACE, tag), attributes, children);
}

function populate(node, attributes, children) {
	for (const [name, value] of Object.entries(attributes)) {
		if (value === undefined || value === null || value === false) {
			continue;
		}
		if (name === 'text') {
			node.textContent = String(value);
		} else if (name.startsWith('on') && typeof value === 'function') {
			node.addEventListener(name.slice(2).toLowerCase(), value);
		} else if (name === 'dataset') {
			Object.assign(node.dataset, value);
		} else {
			node.setAttribute(name, value === true ? '' : String(value));
		}
	}
	for (const child of [].concat(children)) {
		if (child === undefined || child === null || child === false) {
			continue;
		}
		node.append(child instanceof Node ? child : document.createTextNode(String(child)));
	}
	return node;
}

export function connect({ onData, onSelect, onMessage, onConnectionChange }) {
	const loadData = async () => {
		const response = await fetch('data', { cache: 'no-store' });
		if (!response.ok) {
			throw new Error(`Loading data failed (${response.status})`);
		}
		onData(await response.json());
	};
	const stream = new EventSource('stream');
	stream.addEventListener('open', () => {
		onConnectionChange?.(true);
		loadData().catch((error) => onConnectionChange?.(false, error.message));
	});
	stream.addEventListener('error', () => onConnectionChange?.(false, 'Connection lost, reconnecting…'));
	stream.addEventListener('message', (event) => {
		let message;
		try {
			message = JSON.parse(event.data);
		} catch {
			return;
		}
		if (message.type === 'data') {
			onData(message.data);
		} else if (message.type === 'select') {
			onSelect?.(message);
		} else {
			onMessage?.(message);
		}
	});
	return loadData;
}

export async function postJson(endpoint, body) {
	const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
	if (!response.ok) {
		throw new Error((await response.text()) || `Request failed (${response.status})`);
	}
	return response.json();
}

export async function requestRefresh() {
	const response = await fetch('refresh', { method: 'POST' });
	if (!response.ok) {
		throw new Error((await response.text()) || `Refresh failed (${response.status})`);
	}
}

export function formatDuration(milliseconds) {
	if (milliseconds === undefined || milliseconds === null || Number.isNaN(milliseconds)) {
		return '–';
	}
	if (milliseconds < 1000) {
		return `${Math.round(milliseconds)} ms`;
	}
	const totalSeconds = Math.round(milliseconds / 1000);
	if (totalSeconds < 60) {
		return `${(milliseconds / 1000).toFixed(totalSeconds < 10 ? 1 : 0)} s`;
	}
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min ${seconds} s`;
}

export function formatClock(time) {
	if (time === undefined || time === null) {
		return '–';
	}
	return new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function formatTokens(tokens) {
	if (!tokens) {
		return '–';
	}
	return `${formatNumber(tokens)} tokens`;
}

export function pluralize(count, singular, plural = `${singular}s`) {
	return `${count} ${count === 1 ? singular : plural}`;
}

export function formatNumber(value) {
	if (value === undefined || value === null || Number.isNaN(value)) {
		return '–';
	}
	const absolute = Math.abs(value);
	if (absolute >= 1e9) return `${(value / 1e9).toFixed(1)}B`;
	if (absolute >= 1e6) return `${(value / 1e6).toFixed(absolute >= 1e8 ? 0 : 1)}M`;
	if (absolute >= 1e4) return `${(value / 1e3).toFixed(absolute >= 1e5 ? 0 : 1)}k`;
	return Number.isInteger(value) ? value.toLocaleString() : value.toFixed(2);
}

export function createDetailsPanel({ panel, body, heading, closeButton, emptyText, onClose }) {
	heading.tabIndex = -1;
	let returnKey;
	const clear = () => {
		document.body.classList.remove('details-open');
		panel.setAttribute('data-empty', '');
		closeButton.hidden = true;
		body.replaceChildren(element('p', { class: 'muted', text: emptyText }));
	};
	const close = () => {
		clear();
		onClose();
		// The close button disappears with the panel, so focus goes back to whatever opened it.
		const opener = returnKey && document.querySelector(`[data-key="${CSS.escape(returnKey)}"]`);
		if (opener) {
			opener.focus();
		}
	};
	closeButton.addEventListener('click', close);
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' && !panel.hasAttribute('data-empty') && !event.target.closest?.('select, input, textarea')) {
			close();
		}
	});
	clear();
	return {
		// Pass `returnKey` when the opener may be rebuilt before the panel opens.
		show(nodes, { focus = false, returnKey: opener } = {}) {
			const wasEmpty = panel.hasAttribute('data-empty');
			document.body.classList.add('details-open');
			panel.removeAttribute('data-empty');
			closeButton.hidden = false;
			preserveFocus(() => body.replaceChildren(...nodes.filter(Boolean)));
			if (wasEmpty) {
				panel.scrollTop = 0;
			}
			if (focus && wasEmpty) {
				returnKey = opener ?? document.activeElement?.dataset?.key;
				heading.focus();
			}
		},
		clear,
	};
}

// Live data re-renders whole sections; elements carrying data-key get focus back after a rebuild.
export function preserveFocus(renderFn) {
	const key = document.activeElement?.dataset?.key;
	renderFn();
	if (key && (!document.activeElement || document.activeElement === document.body)) {
		document.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
	}
}

export function bindRefresh(button, status) {
	button.addEventListener('click', async () => {
		button.disabled = true;
		status.textContent = 'Reloading…';
		try {
			await requestRefresh();
		} catch (error) {
			status.textContent = error.message;
		} finally {
			button.disabled = false;
		}
	});
}

export function turnOptions(turns) {
	return turns.map((turn) => element('option', { value: String(turn.index), text: `${turn.index}: ${turn.text || '(no text)'}`.slice(0, 70) }));
}

export function factList(facts) {
	return element(
		'dl',
		{ class: 'facts' },
		facts.filter(Boolean).flatMap(([term, value]) => [element('dt', { text: term }), element('dd', {}, [value])]),
	);
}

export function truncate(text, length) {
	if (length < 2) {
		return '';
	}
	return text.length > length ? `${text.slice(0, length - 1)}…` : text;
}

export function groupBy(items, keyOf) {
	const groups = new Map();
	for (const item of items) {
		const key = keyOf(item);
		const group = groups.get(key);
		if (group) {
			group.push(item);
		} else {
			groups.set(key, [item]);
		}
	}
	return groups;
}

export function setLive(pill, live) {
	pill.classList.toggle('live', live);
	pill.textContent = live ? 'Live' : 'Idle';
}
