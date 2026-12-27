'use strict';
// Le Veilleur: health dashboard for umbrelOS.
// The data comes from a small root collector on the host (collector/veilleur.py,
// run every 5 minutes) that writes status.json and history.jsonl into /data.
// This web app only reads them, plus a few settings (config.json) the collector honours.
// Dependency-free: Node standard library only.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATUS = path.join(DATA_DIR, 'status.json');
const HISTORY = path.join(DATA_DIR, 'history.jsonl');
const CONFIG = path.join(DATA_DIR, 'config.json');

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
};

function send(res, status, body, headers = {}) {
	const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
	res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
	res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req) {
	let size = 0; const chunks = [];
	for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413, 'Requête trop volumineuse'); chunks.push(c); }
	try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw new HttpError(400, 'JSON invalide'); }
}

async function serveStatic(res, pathname) {
	const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
	const abs = path.resolve(PUBLIC_DIR, rel);
	if (!abs.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Introuvable');
	try { send(res, 200, await fsp.readFile(abs), { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=300' }); }
	catch { send(res, 404, 'Introuvable'); }
}

function readConfig() { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; } }

async function history(hours) {
	let txt = '';
	try { txt = await fsp.readFile(HISTORY, 'utf8'); } catch { return []; }
	const since = Date.now() / 1000 - hours * 3600;
	const rows = [];
	for (const line of txt.split('\n')) {
		if (!line) continue;
		try { const r = JSON.parse(line); if (r.t >= since) rows.push(r); } catch { /* skip */ }
	}
	// at most ~300 points: average in buckets
	const step = Math.max(1, Math.ceil(rows.length / 300));
	if (step === 1) return rows;
	const out = [];
	for (let i = 0; i < rows.length; i += step) {
		const b = rows.slice(i, i + step);
		const avg = (k) => { const v = b.map((r) => r[k]).filter((x) => typeof x === 'number'); return v.length ? Math.round(v.reduce((a, c) => a + c, 0) / v.length * 10) / 10 : null; };
		const lv = b.some((r) => r.lvl === 'crit') ? 'crit' : b.some((r) => r.lvl === 'warn') ? 'warn' : 'ok';
		out.push({ t: b[b.length - 1].t, cpu: avg('cpu'), load: avg('load'), mem: avg('mem'), temp: avg('temp'), disk: avg('disk'), lvl: lv });
	}
	return out;
}

async function handle(req, res) {
	const url = new URL(req.url, 'http://x');
	const p = url.pathname;
	if (!p.startsWith('/api/')) {
		if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Méthode non autorisée');
		return serveStatic(res, p);
	}
	if (req.method !== 'GET' && req.headers['x-veilleur'] !== '1') throw new HttpError(403, 'Requête refusée');

	if (req.method === 'GET' && p === '/api/status') {
		let st = null;
		try { st = JSON.parse(await fsp.readFile(STATUS, 'utf8')); } catch { /* none yet */ }
		return send(res, 200, { status: st, config: readConfig(), now: Math.floor(Date.now() / 1000) });
	}
	if (req.method === 'GET' && p === '/api/history') {
		const h = Math.min(24 * 7, Math.max(1, Number(url.searchParams.get('hours')) || 24));
		return send(res, 200, await history(h));
	}
	if (req.method === 'POST' && p === '/api/config') {
		const body = await readJson(req);
		const cfg = readConfig();
		if (Array.isArray(body.ignoredContainers)) {
			cfg.ignoredContainers = [...new Set(body.ignoredContainers.filter((x) => typeof x === 'string' && /^[\w.-]{1,128}$/.test(x)))].slice(0, 200);
		}
		if (typeof body.notify === 'boolean') cfg.notify = body.notify;
		const tmp = CONFIG + '.tmp';
		await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2));
		await fsp.rename(tmp, CONFIG);
		return send(res, 200, { config: cfg });
	}
	throw new HttpError(404, 'Introuvable');
}

const server = http.createServer((req, res) => {
	handle(req, res).catch((e) => {
		const status = e.status || 500;
		if (status >= 500) console.error(e);
		if (!res.headersSent) send(res, status, { error: e.message || 'Erreur' });
	});
});
server.listen(PORT, () => console.log(`Le Veilleur écoute sur :${PORT} (données ${DATA_DIR})`));
function shutdown() { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
