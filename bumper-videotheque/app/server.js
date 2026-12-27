'use strict';
// La Vidéothèque: index of the films and series stored on a network share
// (for example the PC running Plex), refreshed automatically every week.
// Dependency-free: Node standard library only. Shares are mounted read-only.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const M = require('./media');

const PORT = Number(process.env.PORT || 3000);
const NETWORK_DIR = path.resolve(process.env.NETWORK_DIR || '/network');
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const FILES = {
	config: path.join(DATA_DIR, 'config.json'),
	index: path.join(DATA_DIR, 'index.json'),
	history: path.join(DATA_DIR, 'history.json'),
};
const HISTORY_MAX = 60;
const RETRY_MS = 60 * 60 * 1000; // after a failed scan (PC off), try again in 1 h
const TICK_MS = 10 * 60 * 1000;
const SKIP_DIRS = new Set(['$recycle.bin', 'system volume information', '@eadir', '.trash', '#recycle', 'msdownld.tmp']);

const DEFAULT_CONFIG = {
	intervalDays: 7,
	roots: [
		{ type: 'films', path: '192.168.0.100/D Films/Plex' },
		{ type: 'series', path: '192.168.0.100/F Series/Plex/Séries TV' },
	],
};

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

// ---------------------------------------------------------------- storage

function readJsonFile(file, fallback) {
	try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJsonFile(file, data) {
	const tmp = file + '.tmp';
	fs.writeFileSync(tmp, JSON.stringify(data));
	fs.renameSync(tmp, file);
}

let config = { ...DEFAULT_CONFIG, ...readJsonFile(FILES.config, {}) };
let index = readJsonFile(FILES.index, null);
let history = readJsonFile(FILES.history, []);
const state = {
	scanning: false, progress: null, lastAttempt: index ? index.scannedAt : null,
	lastError: null, lastErrorAt: null,
};

// ---------------------------------------------------------------- shares

function mountedShares() {
	if (process.env.VIDEO_TEST_SHARES) return process.env.VIDEO_TEST_SHARES.split(',').map((p) => path.resolve(NETWORK_DIR, p));
	let txt = '';
	try { txt = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return []; }
	const out = new Set();
	for (const line of txt.split('\n')) {
		const f = line.split(' ');
		if (f.length < 10) continue;
		const mp = f[4].replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
		const sep = f.indexOf('-');
		const fstype = sep > 0 ? f[sep + 1] : '';
		if (mp.startsWith(NETWORK_DIR + '/') && /^(cifs|smb3?|nfs4?|fuse.*)$/.test(fstype)) out.add(mp);
	}
	return [...out];
}

function resolveRoot(rel) {
	if (typeof rel !== 'string' || rel.includes('\0')) throw new HttpError(400, 'Chemin invalide');
	const abs = path.resolve(NETWORK_DIR, '.' + path.sep + rel.replace(/^[/\\]+/, ''));
	if (!abs.startsWith(NETWORK_DIR + path.sep)) throw new HttpError(400, 'Chemin hors zone');
	return abs;
}

const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

// ---------------------------------------------------------------- scan

async function walk(absRoot, onFile, onProgress) {
	const stack = [''];
	let dirs = 0;
	while (stack.length) {
		const rel = stack.pop();
		let entries;
		try { entries = await withTimeout(fsp.readdir(path.join(absRoot, rel), { withFileTypes: true }), 60000, 'Le PC ne répond plus'); }
		catch (e) { if (rel === '') throw e; console.warn('Illisible :', rel, e.message); continue; }
		dirs++;
		const files = [];
		for (const d of entries) {
			const r = rel ? rel + '/' + d.name : d.name;
			if (d.isDirectory()) { if (!SKIP_DIRS.has(d.name.toLowerCase()) && !d.name.startsWith('.') && !d.name.startsWith('_') && d.name.toLowerCase() !== 'sample') stack.push(r); }
			else if (d.isFile() && !d.name.startsWith('._') && !/[.\s_-]sample[.\s_-]/i.test(d.name) && M.VIDEO_EXT.has(path.extname(d.name).toLowerCase()) && !d.name.endsWith('.passeur-part')) files.push(r);
		}
		// stat in small parallel batches (SMB round trips)
		for (let i = 0; i < files.length; i += 16) {
			await Promise.all(files.slice(i, i + 16).map(async (r) => {
				try { const st = await fsp.stat(path.join(absRoot, r)); onFile(r, st); }
				catch (e) { console.warn('stat impossible :', r, e.message); }
			}));
		}
		onProgress(dirs);
	}
}

function filmEntry(rootIdx, rel, st) {
	const parts = rel.split('/');
	const file = parts[parts.length - 1];
	let { title, year } = M.titleYear(file);
	// Unhelpful file names (CD1, "movie", one letter): use the folder name.
	if (parts.length > 1 && (/^(cd|disc|part|partie)\s?\d$/i.test(M.words(M.stripExt(file))) || title.length < 2 || /^(movie|film|video)$/i.test(title))) {
		({ title, year } = M.titleYear(parts[parts.length - 2]));
	}
	if (!year && parts.length > 1) {
		const fromDir = M.titleYear(parts[parts.length - 2]);
		if (fromDir.year && M.normalize(fromDir.title) === M.normalize(title)) year = fromDir.year;
	}
	const tags = M.words(rel);
	return {
		root: rootIdx, rel, title, year, key: M.normalize(title) + '|' + (year || ''),
		collection: parts.length > 1 ? M.titleYear(parts[0]).title : null,
		size: st.size, mtime: Math.round(st.mtimeMs),
		quality: M.quality(tags) || (/\.(avi|mpg|mpeg|divx|vob)$/i.test(file) ? 'SD' : ''),
		codec: M.codec(tags), langs: M.langs(tags), ext: path.extname(file).slice(1).toLowerCase(),
	};
}

function episodeEntry(rootIdx, rel, st) {
	const parts = rel.split('/');
	const file = parts[parts.length - 1];
	let show;
	if (parts.length > 1) show = M.showName(parts[0]);
	else {
		const w = M.words(M.stripExt(file));
		const m = /^(.*?)\s*\bS\d{1,2} ?E\d{1,3}/i.exec(w) || /^(.*?)\s*\b\d{1,2}x\d{2,3}\b/i.exec(w);
		show = m && m[1] ? M.showName(m[1]) : 'Divers';
	}
	// A top-level "Saison 1" folder is itself the season.
	const ep = M.episodeInfo(parts.length > 1 && !/^(saison|season|s)\s?\d{1,2}$/i.test(M.words(parts[0])) ? parts.slice(1) : parts);
	const tags = M.words(rel);
	return {
		root: rootIdx, rel, show, showKey: M.normalize(show), season: ep.season, episode: ep.episode, episodeEnd: ep.episodeEnd,
		size: st.size, mtime: Math.round(st.mtimeMs),
		quality: M.quality(tags) || (/\.(avi|mpg|mpeg|divx|flv)$/i.test(file) ? 'SD' : ''),
		codec: M.codec(tags), langs: M.langs(tags),
	};
}

function buildSeries(episodes) {
	const shows = new Map();
	for (const e of episodes) {
		let s = shows.get(e.showKey);
		if (!s) shows.set(e.showKey, (s = { key: e.showKey, name: e.show, size: 0, count: 0, mtime: 0, seasons: {}, qualities: {} }));
		s.size += e.size; s.count++; s.mtime = Math.max(s.mtime, e.mtime);
		if (e.quality) s.qualities[e.quality] = (s.qualities[e.quality] || 0) + 1;
		const sk = e.season == null ? '?' : String(e.season);
		(s.seasons[sk] ||= []).push({ e: e.episode, e2: e.episodeEnd, rel: e.rel, root: e.root, size: e.size, quality: e.quality, langs: e.langs, codec: e.codec });
	}
	for (const s of shows.values()) {
		for (const k of Object.keys(s.seasons)) {
			const list = s.seasons[k].sort((a, b) => (a.e ?? 999) - (b.e ?? 999) || a.rel.localeCompare(b.rel));
			const nums = new Set();
			for (const x of list) if (x.e != null) for (let n = x.e; n <= (x.e2 || x.e); n++) nums.add(n);
			const max = nums.size ? Math.max(...nums) : 0;
			const missing = [];
			for (let n = 1; n <= max; n++) if (!nums.has(n)) missing.push(n);
			const dup = list.filter((x, i) => x.e != null && list.findIndex((y) => y.e === x.e) !== i).map((x) => x.e);
			s.seasons[k] = { episodes: list, missing, duplicates: [...new Set(dup)] };
		}
	}
	return [...shows.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
}

async function scan(reason) {
	if (state.scanning) return;
	state.scanning = true;
	state.lastAttempt = Date.now();
	state.progress = { root: null, files: 0, dirs: 0 };
	const t0 = Date.now();
	try {
		const shares = mountedShares();
		const films = [];
		const episodes = [];
		const roots = [];
		for (const [i, r] of config.roots.entries()) {
			const abs = resolveRoot(r.path);
			const share = shares.find((mp) => abs === mp || abs.startsWith(mp + '/'));
			if (!share) throw new Error(`Le partage de « ${r.path} » n'est pas monté : le PC est peut-être éteint`);
			try { await withTimeout(fsp.access(abs), 20000, 'délai dépassé'); }
			catch (e) { throw new Error(`« ${r.path} » est injoignable (${e.code || e.message})`); }
			state.progress.root = r.path;
			let count = 0;
			let bytes = 0;
			await walk(abs, (rel, st) => {
				count++; bytes += st.size; state.progress.files++;
				if (r.type === 'series') episodes.push(episodeEntry(i, rel, st));
				else films.push(filmEntry(i, rel, st));
			}, (d) => { state.progress.dirs = d; });
			const before = index && index.roots && index.roots[i] && index.roots[i].path === r.path ? index.roots[i].files : 0;
			// A share that suddenly looks empty is almost always a network hiccup, not a deletion.
			if (count === 0 && before > 0) throw new Error(`« ${r.path} » paraît vide alors qu'il contenait ${before} fichiers : analyse annulée par prudence`);
			let free = null;
			try { const s = await fsp.statfs(abs); free = { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; } catch { /* ignore */ }
			roots.push({ type: r.type, path: r.path, files: count, bytes, disk: free });
		}
		films.sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }) || (a.year || 0) - (b.year || 0));
		const series = buildSeries(episodes);
		const next = { version: 1, scannedAt: Date.now(), durationMs: Date.now() - t0, reason, roots, films, series };
		recordChanges(index, next, episodes);
		index = next;
		writeJsonFile(FILES.index, index);
		state.lastError = null; state.lastErrorAt = null;
		console.log(`Analyse terminée (${reason}) : ${films.length} films, ${series.length} séries, ${episodes.length} épisodes en ${Math.round(next.durationMs / 1000)} s`);
	} catch (e) {
		state.lastError = e.message; state.lastErrorAt = Date.now();
		console.error('Analyse échouée :', e.message);
	} finally {
		state.scanning = false; state.progress = null;
	}
}

function fileMap(idx) {
	const m = new Map();
	if (!idx) return m;
	for (const f of idx.films) m.set(idx.roots[f.root].path + '/' + f.rel, { type: 'film', label: f.title + (f.year ? ` (${f.year})` : ''), size: f.size });
	for (const s of idx.series) for (const [k, season] of Object.entries(s.seasons)) for (const e of season.episodes) {
		const label = `${s.name} – ${k === '?' ? '' : 'S' + String(k).padStart(2, '0')}${e.e != null ? 'E' + String(e.e).padStart(2, '0') : path.basename(e.rel)}`;
		m.set(idx.roots[e.root].path + '/' + e.rel, { type: 'episode', show: s.name, label, size: e.size });
	}
	return m;
}

function recordChanges(prev, next) {
	if (!prev) {
		history.unshift({ at: next.scannedAt, first: true, films: next.films.length, shows: next.series.length, added: [], removed: [], changed: [] });
	} else {
		const a = fileMap(prev);
		const b = fileMap(next);
		const added = []; const removed = []; const changed = [];
		for (const [k, v] of b) { const o = a.get(k); if (!o) added.push({ ...v, path: k }); else if (o.size !== v.size) changed.push({ ...v, path: k, before: o.size }); }
		for (const [k, v] of a) if (!b.has(k)) removed.push({ ...v, path: k });
		history.unshift({ at: next.scannedAt, films: next.films.length, shows: next.series.length, added, removed, changed });
	}
	history = history.slice(0, HISTORY_MAX);
	writeJsonFile(FILES.history, history);
}

function nextScanAt() {
	const intervalMs = Math.max(1, Number(config.intervalDays) || 7) * 86400000;
	if (state.lastError && state.lastErrorAt) return state.lastErrorAt + RETRY_MS;
	return index ? index.scannedAt + intervalMs : Date.now();
}

function tick() {
	if (!state.scanning && Date.now() >= nextScanAt()) scan(index ? 'hebdomadaire' : 'première analyse');
}

// ---------------------------------------------------------------- http

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
};

function send(res, status, body, headers = {}) {
	const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
	const payload = isJson ? JSON.stringify(body) : body;
	res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
	res.end(payload);
}

async function readJson(req) {
	let size = 0; const chunks = [];
	for await (const c of req) { size += c.length; if (size > 256 * 1024) throw new HttpError(413, 'Requête trop volumineuse'); chunks.push(c); }
	try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; } catch { throw new HttpError(400, 'JSON invalide'); }
}

async function serveStatic(res, pathname) {
	const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
	const abs = path.resolve(PUBLIC_DIR, rel);
	if (!abs.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Introuvable');
	try { send(res, 200, await fsp.readFile(abs), { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream', 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=300' }); }
	catch { send(res, 404, 'Introuvable'); }
}

function publicState() {
	return {
		scanning: state.scanning, progress: state.progress,
		scannedAt: index ? index.scannedAt : null, durationMs: index ? index.durationMs : null,
		lastError: state.lastError, lastErrorAt: state.lastErrorAt, nextScanAt: nextScanAt(),
		config, shares: mountedShares().map((p) => path.relative(NETWORK_DIR, p)),
		roots: index ? index.roots : [],
		counts: index ? { films: index.films.length, shows: index.series.length, episodes: index.series.reduce((n, s) => n + s.count, 0) } : null,
	};
}

let indexEtag = null; let indexEtagOf = null;

async function handle(req, res) {
	const url = new URL(req.url, 'http://x');
	const p = url.pathname;
	if (!p.startsWith('/api/')) {
		if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Méthode non autorisée');
		return serveStatic(res, p);
	}
	if (req.method !== 'GET' && req.headers['x-videotheque'] !== '1') throw new HttpError(403, 'Requête refusée');

	if (req.method === 'GET' && p === '/api/state') return send(res, 200, publicState());
	if (req.method === 'GET' && p === '/api/index') {
		if (!index) return send(res, 200, { films: [], series: [], roots: [] });
		if (indexEtagOf !== index.scannedAt) { indexEtagOf = index.scannedAt; indexEtag = '"' + crypto.createHash('sha1').update(String(index.scannedAt)).digest('hex').slice(0, 16) + '"'; }
		if (req.headers['if-none-match'] === indexEtag) { res.writeHead(304, { ETag: indexEtag }); return res.end(); }
		return send(res, 200, { scannedAt: index.scannedAt, roots: index.roots, films: index.films, series: index.series }, { ETag: indexEtag, 'Cache-Control': 'no-cache' });
	}
	if (req.method === 'GET' && p === '/api/history') return send(res, 200, history);
	if (req.method === 'POST' && p === '/api/scan') {
		if (state.scanning) throw new HttpError(409, 'Une analyse est déjà en cours');
		scan('manuelle');
		return send(res, 202, publicState());
	}
	if (req.method === 'POST' && p === '/api/config') {
		const body = await readJson(req);
		const roots = Array.isArray(body.roots) ? body.roots : [];
		if (!roots.length || roots.length > 10) throw new HttpError(400, 'Indique entre 1 et 10 dossiers');
		const clean = roots.map((r) => {
			if (!r || !['films', 'series'].includes(r.type)) throw new HttpError(400, 'Type de dossier invalide');
			const rel = String(r.path || '').trim().replace(/^[/\\]+|[/\\]+$/g, '');
			resolveRoot(rel);
			if (!rel) throw new HttpError(400, 'Chemin vide');
			return { type: r.type, path: rel };
		});
		const days = Math.round(Number(body.intervalDays));
		if (!(days >= 1 && days <= 60)) throw new HttpError(400, 'Fréquence entre 1 et 60 jours');
		config = { intervalDays: days, roots: clean };
		writeJsonFile(FILES.config, config);
		return send(res, 200, publicState());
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

fs.mkdirSync(DATA_DIR, { recursive: true });
server.listen(PORT, () => {
	console.log(`La Vidéothèque écoute sur :${PORT} (partages ${NETWORK_DIR})`);
	setTimeout(tick, 15000);
	setInterval(tick, TICK_MS);
});

function shutdown() { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
