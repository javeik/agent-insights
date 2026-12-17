import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIRECTORY = fileURLToPath(new URL('../public/', import.meta.url));
const CSS = 'text/css; charset=utf-8';
const JAVASCRIPT = 'text/javascript; charset=utf-8';
const ASSET_TYPES = new Map([
	['common.css', CSS],
	['timeline.css', CSS],
	['usage.css', CSS],
	['shared.js', JAVASCRIPT],
	['map.js', JAVASCRIPT],
	['timeline.js', JAVASCRIPT],
	['timeScale.js', JAVASCRIPT],
	['mindMap.js', JAVASCRIPT],
	['usage.js', JAVASCRIPT],
	['usageModel.mjs', JAVASCRIPT],
]);
const PAGES = { map: 'map.html', timeline: 'timeline.html', usage: 'usage.html' };
const ROUTE = /^\/i\/([a-f0-9]{32})\/(|data|stream|refresh)$/;
const HEARTBEAT_MS = 25_000;
const SECURITY_HEADERS = {
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Content-Security-Policy':
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
};

export class CanvasServer {
	#server;
	#startPromise;
	#origin;
	#routes = new Map();
	#heartbeat;

	constructor({ log } = {}) {
		this.log = log ?? (() => {});
	}

	async register({ kind, getData, onRefresh }) {
		if (!PAGES[kind]) {
			throw new Error(`Unknown page kind: ${kind}`);
		}
		const token = randomBytes(16).toString('hex');
		// Recorded before awaiting start so a concurrent unregister of the last route cannot stop the server under it.
		this.#routes.set(token, { kind, getData, onRefresh, clients: new Set() });
		try {
			await this.#ensureStarted();
		} catch (error) {
			this.#routes.delete(token);
			throw error;
		}
		return { token, url: `${this.#origin}/i/${token}/` };
	}

	publish(token, message) {
		const route = this.#routes.get(token);
		if (!route) {
			return;
		}
		const frame = `data: ${JSON.stringify(message)}\n\n`;
		for (const client of route.clients) {
			client.write(frame);
		}
	}

	async unregister(token) {
		const route = this.#routes.get(token);
		if (!route) {
			return;
		}
		for (const client of route.clients) {
			client.end();
		}
		this.#routes.delete(token);
		if (this.#routes.size === 0) {
			await this.#stop();
		}
	}

	async #ensureStarted() {
		this.#startPromise ??= new Promise((resolve, reject) => {
			const server = http.createServer((request, response) => {
				this.#handle(request, response).catch(() => {
					this.log('agent-insights: a canvas request failed.');
					if (!response.headersSent) {
						sendText(response, 500, 'Internal error');
					} else {
						response.end();
					}
				});
			});
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				server.off('error', reject);
				this.#server = server;
				this.#origin = `http://127.0.0.1:${server.address().port}`;
				this.#heartbeat = setInterval(() => this.#sendHeartbeat(), HEARTBEAT_MS);
				this.#heartbeat.unref();
				resolve();
			});
		});
		try {
			await this.#startPromise;
		} catch (error) {
			this.#startPromise = undefined;
			throw error;
		}
	}

	async #stop() {
		const server = this.#server;
		clearInterval(this.#heartbeat);
		this.#server = undefined;
		this.#startPromise = undefined;
		if (server) {
			await new Promise((resolve) => server.close(() => resolve()));
		}
	}

	#sendHeartbeat() {
		for (const route of this.#routes.values()) {
			for (const client of route.clients) {
				client.write(': keep-alive\n\n');
			}
		}
	}

	async #handle(request, response) {
		const url = new URL(request.url ?? '/', this.#origin);
		if (url.pathname.startsWith('/assets/')) {
			return this.#serveAsset(request, response, url.pathname.slice('/assets/'.length));
		}
		const match = ROUTE.exec(url.pathname);
		const route = match ? this.#routes.get(match[1]) : undefined;
		if (!route) {
			return sendText(response, 404, 'Not found');
		}
		const endpoint = match[2];
		if (endpoint === 'refresh') {
			return this.#refresh(request, response, route);
		}
		if (request.method !== 'GET') {
			return sendText(response, 405, 'Method not allowed');
		}
		if (endpoint === '') {
			const html = await readFile(`${PUBLIC_DIRECTORY}${PAGES[route.kind]}`, 'utf8');
			response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' });
			return response.end(html);
		}
		if (endpoint === 'data') {
			response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
			return response.end(JSON.stringify(await route.getData()));
		}
		response.writeHead(200, {
			...SECURITY_HEADERS,
			'Content-Type': 'text/event-stream; charset=utf-8',
			Connection: 'keep-alive',
		});
		response.write(': connected\n\n');
		route.clients.add(response);
		request.on('close', () => route.clients.delete(response));
	}

	async #refresh(request, response, route) {
		if (request.method !== 'POST') {
			return sendText(response, 405, 'Method not allowed');
		}
		const sameOrigin = request.headers.origin === this.#origin || request.headers['sec-fetch-site'] === 'same-origin';
		if (!sameOrigin) {
			return sendText(response, 403, 'Forbidden');
		}
		try {
			await route.onRefresh();
			response.writeHead(204, SECURITY_HEADERS);
			response.end();
		} catch (error) {
			sendText(response, 500, error.message);
		}
	}

	async #serveAsset(request, response, name) {
		const contentType = ASSET_TYPES.get(name);
		if (request.method !== 'GET' || !contentType) {
			return sendText(response, 404, 'Not found');
		}
		const body = await readFile(`${PUBLIC_DIRECTORY}${name}`);
		response.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': contentType });
		response.end(body);
	}
}

function sendText(response, status, text) {
	response.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
	response.end(text);
}
