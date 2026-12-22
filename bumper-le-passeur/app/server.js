'use strict';
// Le Passeur: copies files from Umbrel storage to an SMB network share
// (for example the PC running Plex), as mounted by umbrelOS.
// Dependency-free: Node standard library only.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

const PORT = Number(process.env.PORT || 3000);
const SOURCE_DIR = path.resolve(process.env.SOURCE_DIR || '/source');
const DEST_DIR = path.resolve(process.env.DEST_DIR || '/network');
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const HISTORY_MAX = 50;
const PART_SUFFIX = '.passeur-part';

const ROOTS = { source: SOURCE_DIR, dest: DEST_DIR };

// ---------------------------------------------------------------- paths

class HttpError extends Error {
	constructor(status, message) { super(message); this.status = status; }
}

// Turns a relative path supplied by the client into an absolute path
// that is guaranteed to stay inside `root`, symlinks included.
async function safeResolve(root, rel, { mustExist = true } = {}) {
	if (typeof rel !== 'string') rel = '';
	if (rel.includes('\0')) throw new HttpError(400, 'Chemin invalide');
	const abs = path.resolve(root, '.' + path.sep + rel.replace(/^[/\\]+/, ''));
	if (abs !== root && !abs.startsWith(root + path.sep)) throw new HttpError(400, 'Chemin hors zone');
	if (!mustExist) return abs;
	let real;
	try { real = await fsp.realpath(abs); } catch { throw new HttpError(404, 'Introuvable : ' + (rel || '/')); }
	const realRoot = await fsp.realpath(root);
	if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new HttpError(400, 'Lien hors zone');
	return abs;
}

const relOf = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

// Network shares currently mounted (as seen from the container).
// This prevents writing to an unmounted folder, which would fill
// Umbrel's own disk instead of the PC.
function mountedShares() {
	// Local tests only (no /proc on macOS): list of folders treated as shares.
	if (process.env.PASSEUR_TEST_SHARES) return process.env.PASSEUR_TEST_SHARES.split(',').map((p) => path.resolve(DEST_DIR, p));
	let txt = '';
	try { txt = fs.readFileSync('/proc/self/mountinfo', 'utf8'); } catch { return []; }
	const out = new Set();
	for (const line of txt.split('\n')) {
		const f = line.split(' ');
		if (f.length < 10) continue;
		const mp = f[4].replace(/\\(\d{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
		const sep = f.indexOf('-');
		const fstype = sep > 0 ? f[sep + 1] : '';
		if (mp.startsWith(DEST_DIR + '/') && /^(cifs|smb3?|nfs4?|fuse.*)$/.test(fstype)) out.add(mp);
	}
	return [...out];
}

function shareOf(absDest) {
	return mountedShares().find((mp) => absDest === mp || absDest.startsWith(mp + '/')) || null;
}

async function freeSpace(p) {
	try { const s = await fsp.statfs(p); return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }; }
	catch { return null; }
}

// ---------------------------------------------------------------- listing

async function listDir(rootName, rel) {
	const root = ROOTS[rootName];
	if (!root) throw new HttpError(400, 'Racine inconnue');
	const abs = await safeResolve(root, rel);
	const st = await fsp.stat(abs);
	if (!st.isDirectory()) throw new HttpError(400, 'Pas un dossier');
	const dirents = await fsp.readdir(abs, { withFileTypes: true });
	const realRoot = await fsp.realpath(root);
	const entries = [];
	await Promise.all(dirents.map(async (d) => {
		if (d.name.startsWith('.') || d.name.endsWith(PART_SUFFIX)) return;
		try {
			if (d.isSymbolicLink()) {
				const real = await fsp.realpath(path.join(abs, d.name));
				if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return; // link pointing outside
			}
			const s = await fsp.stat(path.join(abs, d.name));
			if (!s.isDirectory() && !s.isFile()) return;
			entries.push({ name: d.name, dir: s.isDirectory(), size: s.isFile() ? s.size : null, mtime: s.mtimeMs });
		} catch { /* broken link or unreadable entry */ }
	}));
	entries.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, 'fr', { numeric: true, sensitivity: 'base' }));
	const res = { root: rootName, path: relOf(root, abs), entries };
	if (rootName === 'dest') {
		const share = shareOf(abs);
		res.share = share ? relOf(DEST_DIR, share) : null;
		res.writable = Boolean(share);
		res.space = share ? await freeSpace(abs) : null;
	}
	return res;
}

// Walks a selection and returns the list of files to copy.
async function scan(absPaths, onProgress) {
	const files = [];
	let bytes = 0;
	async function walk(abs, relTarget) {
		const st = await fsp.stat(abs);
		if (st.isDirectory()) {
			files.push({ dir: true, rel: relTarget });
			const list = await fsp.readdir(abs);
			for (const name of list.sort()) {
				if (name.startsWith('.')) continue;
				await walk(path.join(abs, name), relTarget + '/' + name);
			}
		} else if (st.isFile()) {
			files.push({ abs, rel: relTarget, size: st.size, mtime: st.mtime });
			bytes += st.size;
			if (onProgress && files.length % 200 === 0) onProgress(files.length, bytes);
		}
	}
	for (const abs of absPaths) await walk(abs, path.basename(abs));
	return { files, bytes };
}

// ---------------------------------------------------------------- jobs

let jobs = [];
let running = null; // { job, abort }
let saveTimer = null;
let shuttingDown = false;

function loadJobs() {
	try {
		jobs = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
		for (const j of jobs) {
			if (j.status === 'running' || j.status === 'scanning') {
				j.status = 'interrupted';
				j.message = 'Interrompu (redémarrage de l\'app). Relance-le : les fichiers déjà copiés seront ignorés.';
				j.finishedAt = Date.now();
			}
		}
	} catch { jobs = []; }
}

function saveJobs(now = false) {
	const write = () => {
		saveTimer = null;
		const tmp = JOBS_FILE + '.tmp';
		try { fs.writeFileSync(tmp, JSON.stringify(jobs)); fs.renameSync(tmp, JOBS_FILE); }
		catch (e) { console.error('Sauvegarde de l\'historique impossible :', e.message); }
	};
	if (now) { clearTimeout(saveTimer); write(); }
	else if (!saveTimer) saveTimer = setTimeout(write, 2000);
}

function publicJob(j) {
	const { _files, ...rest } = j;
	return rest;
}

async function createJob({ sources, dest, conflict, auto }) {
	if (!Array.isArray(sources) || sources.length === 0) throw new HttpError(400, 'Aucun fichier sélectionné');
	if (sources.length > 5000) throw new HttpError(400, 'Trop d\'éléments sélectionnés');
	const absSources = [];
	for (const s of sources) {
		const abs = await safeResolve(SOURCE_DIR, s);
		if (abs === SOURCE_DIR) throw new HttpError(400, 'Choisis des fichiers ou dossiers précis');
		absSources.push(abs);
	}
	// Reject a source nested in another selected source (it would be copied twice).
	for (const a of absSources) {
		if (absSources.some((b) => b !== a && a.startsWith(b + path.sep))) {
			throw new HttpError(400, '« ' + relOf(SOURCE_DIR, a) + ' » est déjà inclus dans un dossier sélectionné');
		}
	}
	const absDest = await safeResolve(DEST_DIR, dest);
	if (!(await fsp.stat(absDest)).isDirectory()) throw new HttpError(400, 'La destination n\'est pas un dossier');
	if (!shareOf(absDest)) throw new HttpError(400, 'La destination n\'est pas un partage réseau monté');
	const job = {
		id: crypto.randomUUID(),
		createdAt: Date.now(),
		status: 'queued',
		sources: absSources.map((a) => relOf(SOURCE_DIR, a)),
		dest: relOf(DEST_DIR, absDest),
		conflict: conflict === 'overwrite' ? 'overwrite' : 'skip',
		filesTotal: 0, filesDone: 0, filesSkipped: 0,
		bytesTotal: 0, bytesDone: 0,
		speed: 0, current: null, errors: [], message: null,
	};
	if (auto) job.auto = auto;
	jobs.unshift(job);
	trimHistory();
	saveJobs(true);
	pump();
	return job;
}

function trimHistory() {
	const finished = jobs.filter((j) => !['queued', 'scanning', 'running'].includes(j.status));
	if (finished.length > HISTORY_MAX) {
		const drop = new Set(finished.slice(HISTORY_MAX).map((j) => j.id));
		jobs = jobs.filter((j) => !drop.has(j.id));
	}
}

function pump() {
	if (running) return;
	const next = [...jobs].reverse().find((j) => j.status === 'queued');
	if (!next) return;
	const ctl = new AbortController();
	running = { job: next, abort: ctl };
	runJob(next, ctl.signal)
		.catch((e) => {
			if (ctl.signal.aborted && shuttingDown) {
				next.status = 'interrupted';
				next.message = 'Interrompu (arrêt de l\'app). Relance-le : les fichiers déjà copiés seront ignorés.';
			} else if (ctl.signal.aborted) { next.status = 'cancelled'; next.message = 'Annulé'; }
			else { next.status = 'failed'; next.message = e.message || String(e); }
		})
		.finally(() => {
			next.finishedAt = Date.now();
			next.current = null;
			next.speed = 0;
			running = null;
			saveJobs(true);
			automation.onJobFinished(next).catch((e) => console.error('[auto]', e)).finally(() => setImmediate(pump));
		});
}

async function runJob(job, signal) {
	job.status = 'scanning';
	job.startedAt = Date.now();
	const absSources = await Promise.all(job.sources.map((s) => safeResolve(SOURCE_DIR, s)));
	const absDest = await safeResolve(DEST_DIR, job.dest);
	if (!shareOf(absDest)) throw new Error('Le partage réseau n\'est plus monté (PC éteint ou déconnecté ?)');

	const { files, bytes } = await scan(absSources, (n, b) => { job.filesTotal = n; job.bytesTotal = b; });
	if (signal.aborted) throw new Error('Annulé');
	const regular = files.filter((f) => !f.dir);
	job.filesTotal = regular.length;
	job.bytesTotal = bytes;

	// Space check: ignores what is going to be skipped, so it may be overly cautious.
	const space = await freeSpace(absDest);
	if (space && space.free < bytes) {
		const needed = await neededBytes(regular, absDest, job.conflict);
		if (space.free < needed) {
			throw new Error(`Pas assez de place sur la destination : ${fmtBytes(needed)} nécessaires, ${fmtBytes(space.free)} libres`);
		}
	}

	job.status = 'running';
	saveJobs();
	let windowStart = Date.now();
	let windowBytes = 0;
	const tick = (n) => {
		job.bytesDone += n;
		windowBytes += n;
		const dt = Date.now() - windowStart;
		if (dt >= 1500) {
			const inst = windowBytes / (dt / 1000);
			job.speed = job.speed ? job.speed * 0.6 + inst * 0.4 : inst;
			windowStart = Date.now();
			windowBytes = 0;
		}
	};

	for (const f of files) {
		if (signal.aborted) throw new Error('Annulé');
		const target = await safeResolve(DEST_DIR, relOf(DEST_DIR, absDest) + '/' + f.rel, { mustExist: false });
		if (f.dir) { await fsp.mkdir(target, { recursive: true }); continue; }
		job.current = f.rel;
		try {
			const existing = await fsp.stat(target).catch(() => null);
			if (existing && job.conflict === 'skip') {
				if (existing.size === f.size) {
					job.filesSkipped++; job.filesDone++; job.bytesDone += f.size; continue;
				}
				// Same name but different size: a previous copy is incomplete or the file differs.
				// We replace it, which is the only safe option.
			}
			await copyFile(f, target, signal, tick);
			job.filesDone++;
		} catch (e) {
			if (signal.aborted) throw e;
			job.errors.push({ file: f.rel, error: e.code ? `${e.code} : ${e.message}` : e.message });
			job.filesDone++;
			job.bytesDone += Math.max(0, f.size - (f._written || 0));
			if (!shareOf(absDest)) throw new Error('Le partage réseau a été déconnecté pendant le transfert');
			if (job.errors.length >= 25) throw new Error('Trop d\'erreurs, transfert arrêté');
		}
		saveJobs();
	}
	job.status = job.errors.length ? 'partial' : 'done';
	job.message = job.errors.length ? `${job.errors.length} fichier(s) en erreur` : null;
}

async function neededBytes(files, absDest, conflict) {
	if (conflict !== 'skip') return files.reduce((s, f) => s + f.size, 0);
	let n = 0;
	for (const f of files) {
		const t = path.join(absDest, f.rel);
		const st = await fsp.stat(t).catch(() => null);
		if (!st || st.size !== f.size) n += f.size;
	}
	return n;
}

async function copyFile(f, target, signal, tick) {
	await fsp.mkdir(path.dirname(target), { recursive: true });
	const part = target + PART_SUFFIX;
	f._written = 0;
	const rs = fs.createReadStream(f.abs, { highWaterMark: 1 << 20 });
	const ws = fs.createWriteStream(part, { highWaterMark: 1 << 20 });
	rs.on('data', (chunk) => { f._written += chunk.length; tick(chunk.length); });
	try {
		await pipeline(rs, ws, { signal });
		const st = await fsp.stat(part);
		if (st.size !== f.size) throw new Error(`Taille incorrecte après copie (${st.size} au lieu de ${f.size})`);
		await fsp.rename(part, target);
		await fsp.utimes(target, new Date(), f.mtime).catch(() => {});
	} catch (e) {
		await fsp.rm(part, { force: true }).catch(() => {});
		throw e;
	}
}

function fmtBytes(n) {
	const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
	let i = 0;
	while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
	return n.toFixed(i ? 1 : 0).replace('.', ',') + ' ' + u[i];
}

// Total size of a selection, computed on demand by the UI.
async function selectionSize(sources) {
	if (!Array.isArray(sources)) throw new HttpError(400, 'Liste attendue');
	const abs = [];
	for (const s of sources.slice(0, 5000)) abs.push(await safeResolve(SOURCE_DIR, s));
	const deadline = Date.now() + 15000;
	let bytes = 0, files = 0, partial = false;
	async function walk(p) {
		if (Date.now() > deadline) { partial = true; return; }
		const st = await fsp.stat(p).catch(() => null);
		if (!st) return;
		if (st.isFile()) { bytes += st.size; files++; return; }
		if (!st.isDirectory()) return;
		for (const name of await fsp.readdir(p).catch(() => [])) if (!name.startsWith('.')) await walk(path.join(p, name));
	}
	for (const p of abs) await walk(p);
	return { bytes, files, partial };
}

// Puts a finished job back in the queue (automatic retries).
function requeue(job, message) {
	Object.assign(job, {
		status: 'queued', filesTotal: 0, filesDone: 0, filesSkipped: 0, bytesTotal: 0, bytesDone: 0,
		speed: 0, current: null, errors: [], message, startedAt: undefined, finishedAt: undefined,
	});
	saveJobs(true);
	pump();
}

const automation = require('./auto.js')({
	DATA_DIR, SOURCE_DIR, DEST_DIR, HttpError, safeResolve, relOf, shareOf, createJob, requeue,
	saveJobs, getJobs: () => jobs,
});

// ---------------------------------------------------------------- http

const MIME = {
	'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
};

function send(res, status, body, headers = {}) {
	const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
	const payload = isJson ? JSON.stringify(body) : body;
	res.writeHead(status, {
		...SECURITY_HEADERS,
		'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
		'Cache-Control': 'no-store',
		...headers,
	});
	res.end(payload);
}

async function readJson(req) {
	let size = 0;
	const chunks = [];
	for await (const c of req) {
		size += c.length;
		if (size > 2 * 1024 * 1024) throw new HttpError(413, 'Requête trop volumineuse');
		chunks.push(c);
	}
	try { return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
	catch { throw new HttpError(400, 'JSON invalide'); }
}

async function serveStatic(req, res, pathname) {
	const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
	const abs = path.resolve(PUBLIC_DIR, rel);
	if (!abs.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Introuvable');
	try {
		const data = await fsp.readFile(abs);
		send(res, 200, data, {
			'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream',
			'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=300',
		});
	} catch { send(res, 404, 'Introuvable'); }
}

async function handle(req, res) {
	const url = new URL(req.url, 'http://x');
	const p = url.pathname;
	if (!p.startsWith('/api/')) {
		if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Méthode non autorisée');
		return serveStatic(req, res, p);
	}
	// Webhook for Radarr / Sonarr: authenticated by the secret token in the URL, not by the CSRF header.
	const hook = p.match(/^\/api\/hook\/([A-Za-z0-9_-]{1,200})$/);
	if (hook && req.method === 'POST') return send(res, 200, await automation.handleHook(hook[1], await readJson(req)));

	// CSRF: a custom header cannot be sent cross-origin without CORS preflight.
	if (req.method !== 'GET' && req.headers['x-passeur'] !== '1') throw new HttpError(403, 'Requête refusée');

	if (req.method === 'GET' && p === '/api/state') {
		const shares = [];
		for (const mp of mountedShares()) {
			const [host, ...rest] = relOf(DEST_DIR, mp).split('/');
			shares.push({ path: relOf(DEST_DIR, mp), host, share: rest.join('/'), space: await freeSpace(mp) });
		}
		shares.sort((a, b) => a.path.localeCompare(b.path));
		return send(res, 200, { shares, auto: automation.enabled(), autoPending: automation.pendingCount() });
	}
	if (req.method === 'GET' && p === '/api/list') {
		return send(res, 200, await listDir(url.searchParams.get('root'), url.searchParams.get('path') || ''));
	}
	if (req.method === 'POST' && p === '/api/size') {
		const body = await readJson(req);
		return send(res, 200, await selectionSize(body.sources));
	}
	if (req.method === 'POST' && p === '/api/mkdir') {
		const body = await readJson(req);
		const name = String(body.name || '').trim();
		if (!name || name.length > 200 || /[\\/:*?"<>|\0]/.test(name) || name === '.' || name === '..' || /[. ]$/.test(name)) {
			throw new HttpError(400, 'Nom de dossier invalide (caractères interdits par Windows : \\ / : * ? " < > |)');
		}
		const parent = await safeResolve(DEST_DIR, body.path || '');
		if (!shareOf(parent)) throw new HttpError(400, 'Choisis d\'abord un partage réseau');
		const target = await safeResolve(DEST_DIR, relOf(DEST_DIR, parent) + '/' + name, { mustExist: false });
		await fsp.mkdir(target);
		return send(res, 201, { path: relOf(DEST_DIR, target) });
	}
	if (req.method === 'GET' && p === '/api/jobs') {
		return send(res, 200, { jobs: jobs.map(publicJob) });
	}
	if (req.method === 'POST' && p === '/api/jobs') {
		const body = await readJson(req);
		return send(res, 201, publicJob(await createJob(body)));
	}
	const m = p.match(/^\/api\/jobs\/([0-9a-f-]{36})(?:\/(cancel|retry))?$/);
	if (m) {
		const job = jobs.find((j) => j.id === m[1]);
		if (!job) throw new HttpError(404, 'Transfert introuvable');
		if (req.method === 'POST' && m[2] === 'cancel') {
			if (job.status === 'queued') { job.status = 'cancelled'; job.message = 'Annulé'; job.finishedAt = Date.now(); saveJobs(true); }
			else if (running && running.job === job) running.abort.abort();
			return send(res, 200, publicJob(job));
		}
		if (req.method === 'POST' && m[2] === 'retry') {
			if (['queued', 'scanning', 'running'].includes(job.status)) throw new HttpError(409, 'Ce transfert est en cours');
			if (job.auto) { job.auto.retryAt = null; job.auto.attempts = (job.auto.attempts || 0) + 1; requeue(job, 'Relancé à la main'); return send(res, 200, publicJob(job)); }
			const nj = await createJob({ sources: job.sources, dest: job.dest, conflict: 'skip' });
			return send(res, 201, publicJob(nj));
		}
		if (req.method === 'DELETE' && !m[2]) {
			if (['queued', 'scanning', 'running'].includes(job.status)) throw new HttpError(409, 'Annule-le d\'abord');
			jobs = jobs.filter((j) => j !== job);
			saveJobs(true);
			return send(res, 204, '');
		}
	}
	if (req.method === 'DELETE' && p === '/api/jobs') {
		jobs = jobs.filter((j) => ['queued', 'scanning', 'running'].includes(j.status));
		saveJobs(true);
		return send(res, 204, '');
	}
	throw new HttpError(404, 'Route inconnue');
}

// ---------------------------------------------------------------- boot

fs.mkdirSync(DATA_DIR, { recursive: true });
loadJobs();
setInterval(() => { try { automation.retryTick(); } catch (e) { console.error('[auto]', e); } }, 60 * 1000).unref();
setTimeout(() => automation.retryTick(), 5000).unref();
const server = http.createServer((req, res) => {
	handle(req, res).catch((e) => {
		const status = e.status || (e.code === 'EEXIST' ? 409 : e.code === 'EACCES' || e.code === 'EPERM' ? 403 : 500);
		const msg = e.code === 'EEXIST' ? 'Ce dossier existe déjà'
			: e.code === 'EACCES' || e.code === 'EPERM' ? 'Accès refusé par le PC (droits du partage ?)'
			: e.message || 'Erreur';
		if (status >= 500) console.error(e);
		if (!res.headersSent) send(res, status, { error: msg });
	});
});
server.listen(PORT, () => console.log(`Le Passeur écoute sur :${PORT} (source ${SOURCE_DIR}, destination ${DEST_DIR})`));

function shutdown() {
	shuttingDown = true;
	if (running) running.abort.abort();
	server.closeAllConnections?.();
	server.close(() => setTimeout(() => { saveJobs(true); process.exit(0); }, 500));
	setTimeout(() => { saveJobs(true); process.exit(0); }, 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = { safeResolve, mountedShares };
