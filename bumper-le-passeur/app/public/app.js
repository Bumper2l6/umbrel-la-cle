'use strict';
(() => {
	const $ = (id) => document.getElementById(id);
	const h = (tag, props = {}, ...kids) => {
		const el = document.createElement(tag);
		for (const [k, v] of Object.entries(props)) {
			if (v == null || v === false) continue;
			if (k === 'class') el.className = v;
			else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
			else if (k in el && typeof v !== 'string') el[k] = v;
			else el.setAttribute(k, v === true ? '' : v);
		}
		for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
		return el;
	};

	const fmtBytes = (n) => {
		if (n == null) return '';
		const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
		let i = 0;
		while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
		return n.toFixed(i && n < 100 ? 1 : 0).replace('.', ',') + ' ' + u[i];
	};
	const fmtDuration = (s) => {
		if (!isFinite(s) || s <= 0) return '';
		if (s < 1) return '< 1 s';
		s = Math.round(s);
		if (s < 60) return s + ' s';
		const m = Math.floor(s / 60);
		if (m < 60) return m + ' min ' + String(s % 60).padStart(2, '0');
		return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0');
	};
	const fmtDate = (t) => t ? new Date(t).toLocaleString('fr-CA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
	const join = (a, b) => a ? a + '/' + b : b;
	const plural = (n, w) => n + ' ' + w + (n > 1 ? 's' : '');

	async function api(method, url, body) {
		const res = await fetch(url, {
			method,
			headers: { 'x-passeur': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
			body: body ? JSON.stringify(body) : undefined,
			credentials: 'same-origin',
		});
		if (res.status === 204) return null;
		const data = await res.json().catch(() => ({}));
		if (!res.ok) throw new Error(data.error || ('Erreur ' + res.status));
		return data;
	}

	let toastTimer;
	function toast(msg, err = false) {
		const t = $('toast');
		t.textContent = msg;
		t.className = 'toast' + (err ? ' err' : '');
		t.hidden = false;
		clearTimeout(toastTimer);
		toastTimer = setTimeout(() => { t.hidden = true; }, err ? 6000 : 3000);
	}

	// ------------------------------------------------------------ state
	const state = {
		src: { path: '', entries: [] },
		dst: { path: '', entries: [], writable: false, space: null, share: null },
		shares: [],
		selected: new Map(), // path -> { dir, size }
		selSize: null,
	};

	// ------------------------------------------------------------ source pane
	const isCoveredByParent = (p) => {
		for (const s of state.selected.keys()) if (p.startsWith(s + '/')) return true;
		return false;
	};

	function crumbs(container, rootLabel, rel, onGo, offset = 0) {
		container.textContent = '';
		const parts = rel ? rel.split('/') : [];
		container.append(h('button', { type: 'button', onclick: () => onGo('') }, rootLabel));
		// For the destination, the first two segments (host/share) form a single crumb.
		let i = 0;
		if (offset && parts.length >= offset) {
			const p = parts.slice(0, offset).join('/');
			container.append(h('span', { class: 'sep' }, '›'), h('button', { type: 'button', onclick: () => onGo(p) }, shareLabel(p)));
			i = offset;
		}
		for (; i < parts.length; i++) {
			const p = parts.slice(0, i + 1).join('/');
			container.append(h('span', { class: 'sep' }, '›'), h('button', { type: 'button', title: parts[i], onclick: () => onGo(p) }, parts[i]));
		}
	}

	async function loadSrc(p) {
		const list = $('src-list');
		try {
			const data = await api('GET', '/api/list?root=source&path=' + encodeURIComponent(p));
			state.src = data;
			renderSrc();
		} catch (e) {
			toast(e.message, true);
			if (p) loadSrc('');
			else list.replaceChildren(h('li', { class: 'info' }, e.message));
		}
	}

	function renderSrc() {
		const { path: cur, entries } = state.src;
		crumbs($('src-crumbs'), 'Umbrel', cur, loadSrc);
		const list = $('src-list');
		list.textContent = '';
		if (cur) {
			const up = cur.split('/').slice(0, -1).join('/');
			list.append(h('li', { class: 'dir' }, h('span', { class: 'ico' }, '↩'), h('span', { class: 'name', onclick: () => loadSrc(up) }, '..')));
		}
		if (!entries.length) list.append(h('li', { class: 'info' }, 'Dossier vide'));
		for (const e of entries) {
			const p = join(cur, e.name);
			const covered = isCoveredByParent(p);
			const checked = covered || state.selected.has(p);
			const cb = h('input', {
				type: 'checkbox', checked, disabled: covered,
				title: covered ? 'Déjà inclus via le dossier parent' : '',
				onchange: () => toggle(p, e, cb.checked),
			});
			list.append(h('li', { class: (e.dir ? 'dir' : 'file') + (checked ? ' sel' : '') },
				cb,
				h('span', { class: 'ico' }, e.dir ? '📁' : fileIcon(e.name)),
				h('span', { class: 'name', title: e.name, onclick: e.dir ? () => loadSrc(p) : () => { cb.checked = !cb.checked; toggle(p, e, cb.checked); } }, e.name),
				h('span', { class: 'meta' }, e.dir ? '' : fmtBytes(e.size)),
			));
		}
		$('src-all').disabled = !entries.length || isCoveredByParent(join(cur, 'x'));
	}

	function fileIcon(name) {
		const ext = name.split('.').pop().toLowerCase();
		if (['mkv', 'mp4', 'avi', 'm4v', 'mov', 'ts', 'wmv', 'webm'].includes(ext)) return '🎬';
		if (['srt', 'ass', 'sub', 'idx', 'vtt'].includes(ext)) return '💬';
		if (['jpg', 'jpeg', 'png', 'gif', 'heic', 'webp'].includes(ext)) return '🖼';
		if (['mp3', 'flac', 'm4a', 'ogg', 'wav', 'aac'].includes(ext)) return '🎵';
		return '📄';
	}

	function toggle(p, e, on) {
		if (on) {
			for (const k of [...state.selected.keys()]) if (k.startsWith(p + '/')) state.selected.delete(k);
			state.selected.set(p, { dir: e.dir, size: e.size });
		} else {
			state.selected.delete(p);
		}
		renderSrc();
		selectionChanged();
	}

	$('src-all').addEventListener('click', () => {
		const cur = state.src.path;
		const visible = state.src.entries.map((e) => [join(cur, e.name), e]);
		const allOn = visible.every(([p]) => state.selected.has(p));
		for (const [p, e] of visible) {
			if (allOn) state.selected.delete(p);
			else {
				for (const k of [...state.selected.keys()]) if (k.startsWith(p + '/')) state.selected.delete(k);
				state.selected.set(p, { dir: e.dir, size: e.size });
			}
		}
		renderSrc();
		selectionChanged();
	});

	let sizeTimer, sizeSeq = 0;
	function selectionChanged() {
		state.selSize = null;
		renderBar();
		clearTimeout(sizeTimer);
		const hasDir = [...state.selected.values()].some((v) => v.dir);
		if (!state.selected.size) return;
		if (!hasDir) {
			state.selSize = { bytes: [...state.selected.values()].reduce((s, v) => s + v.size, 0), files: state.selected.size };
			return renderBar();
		}
		const seq = ++sizeSeq;
		sizeTimer = setTimeout(async () => {
			try {
				const r = await api('POST', '/api/size', { sources: [...state.selected.keys()] });
				if (seq === sizeSeq) { state.selSize = r; renderBar(); }
			} catch { /* size is informational only */ }
		}, 350);
	}

	// ------------------------------------------------------------ destination pane
	const shareLabel = (p) => {
		const [host, ...rest] = p.split('/');
		return rest.join('/') + ' (' + host + ')';
	};

	async function loadShares() {
		try {
			const { shares } = await api('GET', '/api/state');
			state.shares = shares;
		} catch (e) { toast(e.message, true); }
	}

	async function loadDst(p) {
		if (!p) {
			await loadShares();
			state.dst = { path: '', entries: [], writable: false, space: null, share: null };
			return renderDst();
		}
		try {
			state.dst = await api('GET', '/api/list?root=dest&path=' + encodeURIComponent(p));
			renderDst();
		} catch (e) {
			toast(e.message, true);
			loadDst('');
		}
	}

	function renderDst() {
		const d = state.dst;
		crumbs($('dst-crumbs'), 'Partages', d.path, loadDst, 2);
		const list = $('dst-list');
		list.textContent = '';
		const space = $('dst-space');
		space.className = 'space';
		space.textContent = '';
		$('no-shares').hidden = !!(d.path || state.shares.length);
		list.hidden = !(d.path || state.shares.length);

		if (!d.path) {
			for (const s of state.shares) {
				list.append(h('li', { class: 'dir share' },
					h('span', { class: 'ico' }, '🖥'),
					h('span', { class: 'name', onclick: () => loadDst(s.path) }, shareLabel(s.path)),
					h('span', { class: 'meta' }, s.space ? fmtBytes(s.space.free) + ' libres' : ''),
				));
			}
			space.textContent = state.shares.length ? 'Choisis le partage du PC, puis le dossier où copier.' : '';
		} else {
			if (d.space) {
				space.textContent = 'Les fichiers seront copiés ici · ' + fmtBytes(d.space.free) + ' libres sur ' + fmtBytes(d.space.total);
				if (state.selSize && state.selSize.bytes > d.space.free) {
					space.className = 'space warn';
					space.textContent += ' · pas assez de place pour la sélection';
				}
			}
			const up = d.path.split('/').length <= 2 ? '' : d.path.split('/').slice(0, -1).join('/');
			list.append(h('li', { class: 'dir' }, h('span', { class: 'ico' }, '↩'), h('span', { class: 'name', onclick: () => loadDst(up) }, '..')));
			const dirs = d.entries.filter((e) => e.dir);
			const files = d.entries.filter((e) => !e.dir);
			for (const e of dirs) {
				list.append(h('li', { class: 'dir' },
					h('span', { class: 'ico' }, '📁'),
					h('span', { class: 'name', title: e.name, onclick: () => loadDst(join(d.path, e.name)) }, e.name),
				));
			}
			if (files.length) {
				list.append(h('li', { class: 'info' }, plural(files.length, 'fichier') + ' dans ce dossier'));
			}
			if (!dirs.length && !files.length) list.append(h('li', { class: 'info' }, 'Dossier vide'));
		}
		$('dst-mkdir').disabled = !d.writable;
		renderBar();
	}

	$('dst-mkdir').addEventListener('click', async () => {
		const name = prompt('Nom du nouveau dossier :');
		if (!name) return;
		try {
			const r = await api('POST', '/api/mkdir', { path: state.dst.path, name });
			await loadDst(r.path);
		} catch (e) { toast(e.message, true); }
	});
	$('reload-shares').addEventListener('click', () => loadDst(''));

	// ------------------------------------------------------------ action bar
	function renderBar() {
		const n = state.selected.size;
		const sum = $('sel-summary');
		sum.textContent = '';
		if (!n) sum.append('Aucun fichier sélectionné');
		else {
			sum.append(h('b', {}, plural(n, 'élément')), ' sélectionné' + (n > 1 ? 's' : ''));
			if (state.selSize) {
				sum.append(' · ' + plural(state.selSize.files, 'fichier') + ' · ' + fmtBytes(state.selSize.bytes) + (state.selSize.partial ? ' (au moins)' : ''));
			} else sum.append(' · calcul de la taille…');
		}
		const chips = $('sel-chips');
		chips.textContent = '';
		const keys = [...state.selected.keys()].sort();
		for (const p of keys.slice(0, 40)) {
			chips.append(h('span', { class: 'chip', title: p },
				h('span', {}, (state.selected.get(p).dir ? '📁 ' : '') + p.split('/').pop()),
				h('button', { type: 'button', title: 'Retirer', onclick: () => { state.selected.delete(p); renderSrc(); selectionChanged(); } }, '×'),
			));
		}
		if (keys.length > 40) chips.append(h('span', { class: 'chip' }, h('span', {}, '+ ' + (keys.length - 40))));

		const go = $('go');
		const d = state.dst;
		go.disabled = !n || !d.writable;
		go.textContent = d.writable
			? 'Transférer vers « ' + (d.path.split('/').length > 2 ? d.path.split('/').pop() : shareLabel(d.path)) + ' »'
			: 'Transférer';
		go.title = !d.writable ? 'Choisis d\'abord un dossier de destination' : d.path;
	}

	$('go').addEventListener('click', async () => {
		const go = $('go');
		go.disabled = true;
		try {
			await api('POST', '/api/jobs', {
				sources: [...state.selected.keys()],
				dest: state.dst.path,
				conflict: $('conflict').value,
			});
			toast('Transfert ajouté à la file');
			state.selected.clear();
			renderSrc();
			selectionChanged();
			pollJobs(true);
		} catch (e) { toast(e.message, true); }
		renderBar();
	});

	// ------------------------------------------------------------ jobs
	const STATUS = {
		queued: 'En attente', scanning: 'Analyse', running: 'En cours', done: 'Terminé',
		partial: 'Terminé avec erreurs', failed: 'Échec', cancelled: 'Annulé', interrupted: 'Interrompu',
	};
	const ACTIVE = ['queued', 'scanning', 'running'];
	let lastStatuses = new Map();
	let pollTimer;

	async function pollJobs(soon = false) {
		clearTimeout(pollTimer);
		let active = false;
		try {
			const { jobs } = await api('GET', '/api/jobs');
			renderJobs(jobs);
			active = jobs.some((j) => ACTIVE.includes(j.status));
			// Refreshes the destination folder when a transfer ends.
			let finished = false;
			for (const j of jobs) {
				const prev = lastStatuses.get(j.id);
				if (prev && ACTIVE.includes(prev) && !ACTIVE.includes(j.status)) {
					finished = true;
					if (j.status === 'done') toast('Transfert terminé : ' + plural(j.filesDone - j.filesSkipped, 'fichier') + ' copié' + (j.filesDone - j.filesSkipped > 1 ? 's' : ''));
				}
			}
			lastStatuses = new Map(jobs.map((j) => [j.id, j.status]));
			if (finished && state.dst.path) loadDst(state.dst.path);
		} catch { /* network hiccup: retry on next tick */ }
		pollTimer = setTimeout(pollJobs, soon || active ? 1200 : 5000);
	}

	function renderJobs(jobs) {
		const ul = $('jobs');
		ul.textContent = '';
		$('clear-jobs').disabled = !jobs.some((j) => !ACTIVE.includes(j.status));
		if (!jobs.length) return ul.append(h('li', { class: 'muted' }, 'Aucun transfert pour l\'instant.'));
		for (const j of jobs) {
			const pct = j.bytesTotal ? Math.min(100, (j.bytesDone / j.bytesTotal) * 100) : (j.status === 'done' ? 100 : 0);
			const srcLabel = j.sources.length === 1 ? j.sources[0].split('/').pop() : plural(j.sources.length, 'élément');
			const bar = h('div');
			bar.style.width = pct.toFixed(1) + '%';
			const progress = h('div', { class: 'progress' + (j.status === 'scanning' ? ' indeterminate' : '') }, bar);

			const stats = [];
			if (j.status === 'scanning') stats.push('Analyse des fichiers… ' + (j.filesTotal ? plural(j.filesTotal, 'fichier') : ''));
			else if (j.filesTotal) {
				stats.push(fmtBytes(j.bytesDone) + ' / ' + fmtBytes(j.bytesTotal) + ' (' + Math.floor(pct) + ' %)');
				stats.push(j.filesDone + ' / ' + plural(j.filesTotal, 'fichier'));
				if (j.filesSkipped) stats.push(j.filesSkipped + ' déjà présent' + (j.filesSkipped > 1 ? 's' : ''));
			}
			if (j.status === 'running' && j.speed) {
				stats.push(fmtBytes(j.speed) + '/s');
				const eta = (j.bytesTotal - j.bytesDone) / j.speed;
				if (eta > 1) stats.push('reste ' + fmtDuration(eta));
			}
			if (!ACTIVE.includes(j.status) && j.startedAt && j.finishedAt) stats.push('durée ' + (fmtDuration((j.finishedAt - j.startedAt) / 1000) || '< 1 s'));
			stats.push(fmtDate(j.createdAt));

			const actions = h('div', { class: 'job-actions' });
			if (ACTIVE.includes(j.status)) {
				actions.append(h('button', { class: 'btn small danger', type: 'button', onclick: () => jobAction(j, 'cancel') }, 'Annuler'));
			} else {
				if (j.status !== 'done') actions.append(h('button', { class: 'btn small', type: 'button', title: 'Relance en ignorant les fichiers déjà copiés', onclick: () => jobAction(j, 'retry') }, 'Relancer'));
				actions.append(h('button', { class: 'btn small', type: 'button', title: 'Retirer de l\'historique', onclick: () => jobAction(j, 'delete') }, '✕'));
			}

			ul.append(h('li', {},
				h('div', { class: 'job-head' },
					h('div', { class: 'job-title' },
						h('span', { class: 'badge ' + j.status }, STATUS[j.status] || j.status),
						j.auto ? h('span', { class: 'badge auto', title: 'Envoyé automatiquement par ' + (j.auto.arr === 'radarr' ? 'Radarr' : 'Sonarr') }, j.auto.kind === 'movie' ? 'Film auto' : 'Série auto') : null,
						j.auto ? j.auto.title : srcLabel, h('span', { class: 'arrow' }, '→'), shareLabelFull(j.dest)),
					actions),
				ACTIVE.includes(j.status) || j.status === 'done' || j.bytesDone ? progress : null,
				h('div', { class: 'job-stats' }, stats.map((s) => h('span', {}, s))),
				j.current && j.status === 'running' ? h('div', { class: 'job-current', title: j.current }, '↳ ' + j.current) : null,
				j.message ? h('div', { class: 'job-msg' + (j.status === 'failed' ? ' failed' : '') }, j.message) : null,
				j.errors && j.errors.length ? h('details', { class: 'job-errors' },
					h('summary', {}, plural(j.errors.length, 'erreur')),
					h('ul', {}, j.errors.map((e) => h('li', {}, e.file + ' — ' + e.error)))) : null,
			));
		}
	}

	const shareLabelFull = (p) => {
		const parts = p.split('/');
		return parts.length <= 2 ? shareLabel(p) : shareLabel(parts.slice(0, 2).join('/')) + ' / ' + parts.slice(2).join('/');
	};

	async function jobAction(j, action) {
		try {
			if (action === 'delete') await api('DELETE', '/api/jobs/' + j.id);
			else await api('POST', '/api/jobs/' + j.id + '/' + action);
			pollJobs(true);
		} catch (e) { toast(e.message, true); }
	}

	$('clear-jobs').addEventListener('click', async () => {
		try { await api('DELETE', '/api/jobs'); pollJobs(); } catch (e) { toast(e.message, true); }
	});

	// ------------------------------------------------------------ boot
	(async () => {
		await Promise.all([loadSrc(''), loadDst('')]);
		// Opens the share directly when there is only one.
		if (state.shares.length === 1) loadDst(state.shares[0].path);
		renderBar();
		pollJobs();
	})();
})();
