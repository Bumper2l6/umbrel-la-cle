'use strict';
// Automatic mode: Radarr / Sonarr call a webhook after each import, and Le Passeur
// copies the file to the PC's Plex folders. Once the copy is verified, the file is
// optionally removed from Umbrel through the *arr API (never directly: the Umbrel
// storage stays mounted read-only), and the item is unmonitored so it is not
// downloaded again.
//
// Configuration: DATA_DIR/auto.json (written by hand, never served):
// {
//   "token": "<long random string, part of the webhook URL>",
//   "pathMap": [["/downloads", "Downloads"]],      // *arr path -> path under SOURCE_DIR
//   "radarr": { "url": "http://radarr_server_1:7878", "apiKey": "…" },
//   "sonarr": { "url": "http://sonarr_server_1:8989", "apiKey": "…" },
//   "movies": "192.168.0.100/D Films/Plex",         // under DEST_DIR
//   "series": "192.168.0.100/F Series/Plex/Séries TV",
//   "deleteAfterCopy": true,
//   "notify": { "url": "http://…", "headers": {} }   // optional, receives { text, … }
// }

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const RETRY_EVERY_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 96; // about 24 h of retries (PC off, share not mounted…)

module.exports = function setupAuto(ctx) {
	const { DATA_DIR, SOURCE_DIR, DEST_DIR, HttpError, safeResolve, relOf, shareOf, createJob, getJobs, requeue, saveJobs } = ctx;
	const CONFIG_FILE = path.join(DATA_DIR, 'auto.json');
	const PENDING_FILE = path.join(DATA_DIR, 'auto-pending.json');

	// Imports received while the PC was off: replayed by retryTick.
	let pending = [];
	try { pending = JSON.parse(fs.readFileSync(PENDING_FILE, 'utf8')); } catch { pending = []; }
	let lastPendingTry = 0;
	function savePending() {
		try { fs.writeFileSync(PENDING_FILE + '.tmp', JSON.stringify(pending)); fs.renameSync(PENDING_FILE + '.tmp', PENDING_FILE); }
		catch (e) { console.error('[auto] sauvegarde des imports en attente impossible :', e.message); }
	}
	async function destReady(rel) {
		try { const abs = await safeResolve(DEST_DIR, rel); return Boolean(shareOf(abs)); } catch { return false; }
	}

	function config() {
		try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return null; }
	}

	function tokenOk(cfg, given) {
		if (!cfg || typeof cfg.token !== 'string' || cfg.token.length < 24) return false;
		const a = Buffer.from(cfg.token), b = Buffer.from(String(given || ''));
		return a.length === b.length && crypto.timingSafeEqual(a, b);
	}

	// *arr container path -> path relative to SOURCE_DIR.
	function mapPath(cfg, p) {
		if (typeof p !== 'string' || !p.startsWith('/')) throw new HttpError(400, 'Chemin de fichier absent');
		for (const [from, to] of cfg.pathMap || []) {
			if (p === from || p.startsWith(from + '/')) return to + p.slice(from.length);
		}
		throw new HttpError(400, 'Chemin non reconnu : ' + p);
	}

	const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '');
	const winSafe = (s) => String(s).replace(/[\\/:*?"<>|\0]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '') || 'Sans titre';

	// Existing folder whose name matches `name` (accents, case and punctuation ignored), else a new safe name.
	async function pickFolder(parentAbs, name, extraMatch) {
		const want = norm(name);
		const list = await fsp.readdir(parentAbs, { withFileTypes: true }).catch(() => []);
		for (const d of list) {
			if (!d.isDirectory()) continue;
			const n = norm(d.name.replace(/\s*\((19|20)\d\d\)\s*$/, ''));
			if (n === want || norm(d.name) === want || (extraMatch && extraMatch(d.name))) return d.name;
		}
		return winSafe(name);
	}

	async function ensureDir(destRel) {
		const abs = await safeResolve(DEST_DIR, destRel, { mustExist: false });
		await fsp.mkdir(abs, { recursive: true });
		return relOf(DEST_DIR, abs);
	}

	async function fromRadarr(cfg, p) {
		const movie = p.movie || {};
		const file = p.movieFile || {};
		const src = file.path || (movie.folderPath && file.relativePath ? movie.folderPath + '/' + file.relativePath : null);
		const title = movie.title + (movie.year ? ` (${movie.year})` : '');
		const destRoot = await safeResolve(DEST_DIR, cfg.movies);
		return {
			source: mapPath(cfg, src),
			dest: relOf(DEST_DIR, destRoot),
			auto: { arr: 'radarr', kind: 'movie', title, itemId: movie.id, fileId: file.id },
		};
	}

	async function fromSonarr(cfg, p) {
		const series = p.series || {};
		const file = p.episodeFile || {};
		const eps = Array.isArray(p.episodes) ? p.episodes : [];
		const src = file.path || (series.path && file.relativePath ? series.path + '/' + file.relativePath : null);
		const season = Number(eps[0]?.seasonNumber ?? file.seasonNumber ?? 1);
		const seriesRoot = await safeResolve(DEST_DIR, cfg.series);
		const showName = await pickFolder(seriesRoot, series.title || 'Série');
		const showAbs = path.join(seriesRoot, showName);
		const seasonName = season === 0 ? 'Specials' : await pickFolder(showAbs, 'Season ' + String(season).padStart(2, '0'),
			(n) => new RegExp(`^(season|saison)\\s*0*${season}$`, 'i').test(n.trim()));
		const epLabel = eps.map((e) => `S${String(e.seasonNumber).padStart(2, '0')}E${String(e.episodeNumber).padStart(2, '0')}`).join('-');
		return {
			source: mapPath(cfg, src),
			dest: await ensureDir(relOf(DEST_DIR, showAbs) + '/' + seasonName),
			auto: { arr: 'sonarr', kind: 'episode', title: `${series.title} ${epLabel}`.trim(), itemId: series.id, fileId: file.id, episodeIds: eps.map((e) => e.id).filter(Number.isInteger) },
		};
	}

	// POST /api/hook/<token>, called by Radarr / Sonarr (Connect -> Webhook).
	async function handleHook(token, payload) {
		const cfg = config();
		if (!tokenOk(cfg, token)) throw new HttpError(403, 'Jeton invalide');
		const ev = payload && payload.eventType;
		if (ev === 'Test') return { ok: true, test: true };
		if (ev !== 'Download') return { ok: true, ignored: ev || null };
		const isRadarr = Boolean(payload.movie), isSonarr = Boolean(payload.series);
		if (isRadarr && !cfg.movies) throw new HttpError(400, 'Dossier des films non configuré');
		if (isSonarr && !cfg.series) throw new HttpError(400, 'Dossier des séries non configuré');
		if (!isRadarr && !isSonarr) throw new HttpError(400, 'Ni film ni série dans la requête');
		if (!(await destReady(isRadarr ? cfg.movies : cfg.series))) {
			pending.push({ at: Date.now(), payload });
			savePending();
			console.log('[auto] PC injoignable, import mis en attente');
			return { ok: true, pending: true };
		}
		return enqueue(cfg, payload);
	}

	async function enqueue(cfg, payload) {
		const isRadarr = Boolean(payload.movie);
		const spec = isRadarr ? await fromRadarr(cfg, payload) : await fromSonarr(cfg, payload);
		const already = getJobs().find((j) => j.auto && j.auto.arr === spec.auto.arr && j.auto.fileId === spec.auto.fileId
			&& ['queued', 'scanning', 'running'].includes(j.status));
		if (already) return { ok: true, job: already.id, duplicate: true };
		const job = await createJob({ sources: [spec.source], dest: spec.dest, conflict: 'skip', auto: { ...spec.auto, attempts: 1 } });
		console.log(`[auto] ${spec.auto.arr}: ${spec.auto.title} -> ${spec.dest}`);
		return { ok: true, job: job.id };
	}

	async function arr(cfg, name, method, route, body) {
		const a = cfg[name];
		if (!a || !a.url || !a.apiKey) throw new Error(`${name} non configuré`);
		const r = await fetch(a.url.replace(/\/+$/, '') + route, {
			method,
			headers: { 'X-Api-Key': a.apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(30000),
		});
		if (!r.ok && r.status !== 404) throw new Error(`${name} ${method} ${route} : HTTP ${r.status}`);
	}

	async function notify(cfg, text, job) {
		if (!cfg.notify || !cfg.notify.url) return;
		try {
			await fetch(cfg.notify.url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', ...(cfg.notify.headers || {}) },
				body: JSON.stringify({ text, title: job.auto.title, kind: job.auto.kind, status: job.status, dest: job.dest }),
				signal: AbortSignal.timeout(15000),
			});
		} catch (e) { console.error('[auto] notification impossible :', e.message); }
	}

	// Called when a job ends (whatever the outcome).
	async function onJobFinished(job) {
		if (!job.auto) return;
		const cfg = config() || {};
		const a = job.auto;
		const ok = job.status === 'done' && job.filesTotal >= 1 && job.filesDone === job.filesTotal && !job.errors.length;
		if (!ok) {
			if (job.status === 'cancelled') { a.retryAt = null; return; }
			if (a.attempts < MAX_ATTEMPTS) {
				a.retryAt = Date.now() + RETRY_EVERY_MS;
				job.message = (job.message ? job.message + ' — ' : '') + 'nouvel essai automatique dans 15 min';
			} else {
				a.retryAt = null;
				await notify(cfg, `⚠️ Le Passeur n'a pas pu copier « ${a.title} » sur le PC après ${a.attempts} essais. Le fichier reste sur l'Umbrel.`, job);
			}
			saveJobs(true);
			return;
		}
		a.retryAt = null;
		let where = job.dest.split('/').slice(1).join('/');
		let text = `✅ « ${a.title} » est copié sur PC-GENERAL (${where}).`;
		if (cfg.deleteAfterCopy && Number.isInteger(a.fileId)) {
			try {
				// Double check: the copy exists on the PC with the same size as the original.
				const src = await safeResolve(SOURCE_DIR, job.sources[0]);
				const dst = await safeResolve(DEST_DIR, job.dest + '/' + path.basename(src));
				const [s, d] = await Promise.all([fsp.stat(src), fsp.stat(dst)]);
				if (s.size !== d.size) throw new Error(`tailles différentes (${s.size} / ${d.size})`);
				if (a.arr === 'radarr') {
					await arr(cfg, 'radarr', 'PUT', '/api/v3/movie/editor', { movieIds: [a.itemId], monitored: false });
					await arr(cfg, 'radarr', 'DELETE', `/api/v3/moviefile/${a.fileId}`);
				} else {
					if (a.episodeIds && a.episodeIds.length) await arr(cfg, 'sonarr', 'PUT', '/api/v3/episode/monitor', { episodeIds: a.episodeIds, monitored: false });
					await arr(cfg, 'sonarr', 'DELETE', `/api/v3/episodefile/${a.fileId}`);
				}
				a.cleanup = 'ok';
				job.message = 'Copié, puis supprimé de l\'Umbrel';
				text += ' Supprimé de l\'Umbrel.';
			} catch (e) {
				a.cleanup = 'error';
				job.message = 'Copié, mais pas supprimé de l\'Umbrel : ' + e.message;
				text += ' (Pas supprimé de l\'Umbrel : ' + e.message + ')';
			}
			saveJobs(true);
		}
		await notify(cfg, text, job);
	}

	// Retries failed automatic jobs (PC off, share disconnected…).
	function retryTick() {
		const now = Date.now();
		if (pending.length && now - lastPendingTry >= RETRY_EVERY_MS) {
			lastPendingTry = now;
			replayPending().catch((e) => console.error('[auto] imports en attente :', e.message));
		}
		for (const j of getJobs()) {
			if (!j.auto) continue;
			if (j.status === 'interrupted' && j.auto.retryAt == null && (j.auto.attempts || 0) < MAX_ATTEMPTS) j.auto.retryAt = now;
			if (['failed', 'partial', 'interrupted'].includes(j.status) && j.auto.retryAt && j.auto.retryAt <= now) {
				j.auto.attempts = (j.auto.attempts || 0) + 1;
				j.auto.retryAt = null;
				requeue(j, `Nouvel essai automatique (n° ${j.auto.attempts})`);
			}
		}
	}

	async function replayPending() {
		const cfg = config();
		if (!cfg) return;
		const keep = [];
		for (const item of pending) {
			const isRadarr = Boolean(item.payload.movie);
			if (!(await destReady(isRadarr ? cfg.movies : cfg.series))) { keep.push(item); continue; }
			try { await enqueue(cfg, item.payload); }
			catch (e) { console.error('[auto] import en attente abandonné :', e.message); }
		}
		pending = keep;
		savePending();
	}

	return { pendingCount: () => pending.length, handleHook, onJobFinished, retryTick, enabled: () => Boolean(config()) };
};
