'use strict';
// La Vidéothèque — interface. DOM built with textContent only (no innerHTML on data).

const $ = (id) => document.getElementById(id);
let ST = null;
let IDX = { films: [], series: [], roots: [] };
let HIST = [];
let etag = null;
let filmLimit = 200;
const openShows = new Set();

function el(tag, attrs, ...kids) {
	const n = document.createElement(tag);
	if (attrs) for (const [k, v] of Object.entries(attrs)) {
		if (v == null || v === false) continue;
		if (k === 'class') n.className = v;
		else if (k === 'text') n.textContent = v;
		else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
		else n.setAttribute(k, v === true ? '' : v);
	}
	for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
	return n;
}

const fmtSize = (b) => {
	if (b == null) return '—';
	const u = ['o', 'Ko', 'Mo', 'Go', 'To'];
	let i = 0; let n = b;
	while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
	return (n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)).toString().replace('.', ',') + ' ' + u[i];
};
const fmtDate = (t) => t ? new Date(t).toLocaleDateString('fr-CA', { day: 'numeric', month: 'short', year: 'numeric' }) : '—';
const fmtDateTime = (t) => t ? new Date(t).toLocaleString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
const ago = (t) => {
	const s = (Date.now() - t) / 1000;
	if (s < 90) return 'à l\'instant';
	if (s < 3600) return `il y a ${Math.round(s / 60)} min`;
	if (s < 86400) return `il y a ${Math.round(s / 3600)} h`;
	return `il y a ${Math.round(s / 86400)} j`;
};
const norm = (s) => (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function toast(msg, err) {
	const t = $('toast');
	t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false;
	clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 4000);
}

async function api(path, opts = {}) {
	const r = await fetch('api/' + path, { ...opts, headers: { 'X-Videotheque': '1', ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) } });
	if (r.status === 304) return null;
	const data = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(data.error || 'Erreur ' + r.status);
	return data;
}

// ---------------------------------------------------------------- state

async function refreshState() {
	ST = await api('state');
	const sub = $('sub');
	if (ST.scanning) {
		const p = ST.progress || {};
		sub.textContent = `Analyse en cours… ${p.files || 0} fichiers lus${p.root ? ' dans ' + p.root : ''}`;
	} else if (ST.scannedAt) {
		sub.textContent = `Dernière analyse ${ago(ST.scannedAt)} (${Math.round((ST.durationMs || 0) / 1000)} s) · prochaine : ${fmtDateTime(ST.nextScanAt)}`;
	} else sub.textContent = 'Aucune analyse encore : la première démarre dans quelques secondes.';
	$('scan').disabled = ST.scanning;
	$('scan').textContent = ST.scanning ? 'Analyse en cours…' : 'Actualiser maintenant';
	const al = $('alert');
	if (ST.lastError) { al.hidden = false; al.textContent = `Dernière tentative échouée (${fmtDateTime(ST.lastErrorAt)}) : ${ST.lastError}. Nouvel essai automatique dans l'heure.`; }
	else al.hidden = true;
	renderStats();
	if (!ST.scanning && ST.scannedAt && ST.scannedAt !== IDX.scannedAt) await loadIndex();
}

async function loadIndex() {
	const r = await fetch('api/index', { headers: etag ? { 'If-None-Match': etag } : {} });
	if (r.status === 304) return;
	if (!r.ok) return;
	etag = r.headers.get('ETag');
	IDX = await r.json();
	HIST = await api('history');
	renderAll();
}

function renderStats() {
	const box = $('stats');
	box.replaceChildren();
	if (!ST.counts) return;
	const filmsBytes = ST.roots.filter((r) => r.type === 'films').reduce((n, r) => n + r.bytes, 0);
	const seriesBytes = ST.roots.filter((r) => r.type === 'series').reduce((n, r) => n + r.bytes, 0);
	const stat = (label, value, hint) => el('div', { class: 'stat' }, el('div', { class: 'v', text: value }), el('div', { class: 'l', text: label }), hint ? el('div', { class: 'h', text: hint }) : null);
	box.append(
		stat('films', ST.counts.films.toLocaleString('fr-CA'), fmtSize(filmsBytes)),
		stat('séries', ST.counts.shows.toLocaleString('fr-CA'), fmtSize(seriesBytes)),
		stat('épisodes', ST.counts.episodes.toLocaleString('fr-CA')),
	);
	const seen = new Set();
	for (const r of ST.roots) {
		if (!r.disk) continue;
		const share = r.path.split('/').slice(0, 2).join('/');
		if (seen.has(share)) continue; seen.add(share);
		const used = r.disk.total - r.disk.free;
		const pct = Math.round(used / r.disk.total * 100);
		box.append(el('div', { class: 'stat disk' + (pct >= 90 ? ' warn' : '') },
			el('div', { class: 'v', text: fmtSize(r.disk.free) + ' libres' }),
			el('div', { class: 'l', text: share.split('/')[1] }),
			(() => { const f = el('div'); f.style.width = pct + '%'; return el('div', { class: 'bar' }, f); })(),
			el('div', { class: 'h', text: `${pct} % utilisés sur ${fmtSize(r.disk.total)}` })));
	}
}

// ---------------------------------------------------------------- films

const qualityBadge = (q) => el('span', { class: 'q q-' + (q ? q.toLowerCase() : 'none'), text: q || '?' });

function renderFilms() {
	const q = norm($('f-q').value.trim());
	const qual = $('f-quality').value;
	const fmt = $('f-format').value;
	const sort = $('f-sort').value;
	let list = IDX.films.filter((f) => (!q || norm(f.title + ' ' + (f.year || '') + ' ' + (f.collection || '') + ' ' + f.rel).includes(q))
		&& (!qual || (qual === '-' ? !f.quality : f.quality === qual))
		&& (!fmt || f.ext === fmt));
	if (sort === 'year') list = [...list].sort((a, b) => (b.year || 0) - (a.year || 0));
	else if (sort === 'size') list = [...list].sort((a, b) => b.size - a.size);
	else if (sort === 'mtime') list = [...list].sort((a, b) => b.mtime - a.mtime);
	$('f-count').textContent = `${list.length} film${list.length > 1 ? 's' : ''} · ${fmtSize(list.reduce((n, f) => n + f.size, 0))}`;
	const body = $('f-body');
	body.replaceChildren(...list.slice(0, filmLimit).map((f) => el('tr', { title: f.rel },
		el('td', { class: 'title' }, el('span', { text: f.title }), f.collection && f.collection !== f.title ? el('span', { class: 'coll', text: f.collection }) : null),
		el('td', { text: f.year || '' }),
		el('td', null, qualityBadge(f.quality), f.codec ? el('span', { class: 'codec', text: f.codec }) : null),
		el('td', null, el('span', { class: 'fmt fmt-' + f.ext, text: '.' + f.ext })),
		el('td', { class: 'langs', text: f.langs.join(' ') }),
		el('td', { class: 'num', text: fmtSize(f.size) }),
		el('td', { class: 'muted', text: fmtDate(f.mtime) }))));
	$('f-more').hidden = list.length <= filmLimit;
}

// ---------------------------------------------------------------- series

function renderSeries() {
	const q = norm($('s-q').value.trim());
	const sort = $('s-sort').value;
	let list = IDX.series.filter((s) => !q || norm(s.name).includes(q));
	if (sort === 'size') list = [...list].sort((a, b) => b.size - a.size);
	else if (sort === 'count') list = [...list].sort((a, b) => b.count - a.count);
	else if (sort === 'mtime') list = [...list].sort((a, b) => b.mtime - a.mtime);
	$('s-count').textContent = `${list.length} série${list.length > 1 ? 's' : ''} · ${list.reduce((n, s) => n + s.count, 0)} épisodes`;
	$('s-list').replaceChildren(...list.map((s) => {
		const seasons = Object.keys(s.seasons).sort((a, b) => (a === '?' ? 999 : a === '0' ? 998 : +a) - (b === '?' ? 999 : b === '0' ? 998 : +b));
		const gaps = seasons.reduce((n, k) => n + s.seasons[k].missing.length, 0);
		const quals = Object.entries(s.qualities).sort((a, b) => b[1] - a[1]).map(([k]) => k);
		const open = openShows.has(s.key);
		const head = el('button', { type: 'button', class: 'show-head', onclick: () => { open ? openShows.delete(s.key) : openShows.add(s.key); renderSeries(); } },
			el('span', { class: 'chev', text: open ? '▾' : '▸' }),
			el('span', { class: 'show-name', text: s.name }),
			el('span', { class: 'show-meta' },
				`${seasons.filter((k) => k !== '?' && k !== '0').length || seasons.length} saison${seasons.filter((k) => k !== '?' && k !== '0').length > 1 ? 's' : ''} · ${s.count} ép. · ${fmtSize(s.size)}`),
			...quals.map((k) => qualityBadge(k)),
			gaps ? el('span', { class: 'gap', text: `${gaps} manquant${gaps > 1 ? 's' : ''}` }) : null);
		const li = el('li', { class: 'show' + (open ? ' open' : '') }, head);
		if (open) {
			li.append(el('div', { class: 'seasons' }, ...seasons.map((k) => {
				const se = s.seasons[k];
				return el('div', { class: 'season' },
					el('div', { class: 'season-head' },
						el('strong', { text: k === '?' ? 'Saison inconnue' : k === '0' ? 'Spéciaux et bonus' : `Saison ${k}` }),
						el('span', { class: 'muted', text: ` ${se.episodes.length} fichier${se.episodes.length > 1 ? 's' : ''} · ${fmtSize(se.episodes.reduce((n, e) => n + e.size, 0))}` }),
						se.missing.length ? el('span', { class: 'gap', text: `manque : ${se.missing.join(', ')}` }) : null,
						se.duplicates.length ? el('span', { class: 'dup', text: `en double : ${se.duplicates.join(', ')}` }) : null),
					el('div', { class: 'eps' }, ...se.episodes.map((e) => el('span', { class: 'ep q-' + (e.quality ? e.quality.toLowerCase() : 'none'), title: `${e.rel}\n${fmtSize(e.size)} ${e.quality || ''} ${e.codec || ''} ${e.langs.join(' ')}`, text: e.e != null ? (e.e2 ? `${e.e}-${e.e2}` : e.e) : '•' }))));
			})));
		}
		return li;
	}));
}

// ---------------------------------------------------------------- changes

function renderChanges() {
	const box = $('c-list');
	if (!HIST.length) { box.replaceChildren(el('li', { class: 'muted', text: 'Pas encore d\'historique.' })); return; }
	box.replaceChildren(...HIST.map((h) => {
		const head = el('div', { class: 'ch-head' }, el('strong', { text: fmtDateTime(h.at) }),
			el('span', { class: 'muted', text: ` · ${h.films} films, ${h.shows} séries` }));
		if (h.first) return el('li', null, head, el('div', { class: 'muted', text: 'Première analyse : point de départ de l\'historique.' }));
		const n = h.added.length + h.removed.length + h.changed.length;
		if (!n) return el('li', null, head, el('div', { class: 'muted', text: 'Aucun changement.' }));
		const group = (label, cls, items, sign) => {
			if (!items.length) return null;
			// group episodes per show to keep the list readable
			const films = items.filter((x) => x.type === 'film');
			const eps = new Map();
			for (const x of items.filter((y) => y.type === 'episode')) eps.set(x.show, (eps.get(x.show) || 0) + 1);
			return el('details', { class: 'ch ' + cls, open: items.length <= 15 },
				el('summary', null, `${sign} ${label} : ${items.length} fichier${items.length > 1 ? 's' : ''} (${fmtSize(items.reduce((t, x) => t + x.size, 0))})`),
				el('ul', null, ...films.map((x) => el('li', { title: x.path, text: `🎬 ${x.label}` })),
					...[...eps].map(([show, c]) => el('li', { text: `📺 ${show} — ${c} épisode${c > 1 ? 's' : ''}` }))));
		};
		return el('li', null, head, group('ajoutés', 'add', h.added, '+'), group('retirés', 'del', h.removed, '−'), group('modifiés', 'mod', h.changed, '~'));
	}));
}

// ---------------------------------------------------------------- cleanup

function renderCleanup() {
	const box = $('cleanup');
	const card = (title, hint, rows) => el('div', { class: 'card' }, el('h3', { text: title }), hint ? el('p', { class: 'muted', text: hint }) : null,
		rows.length ? el('ul', { class: 'rows' }, ...rows) : el('p', { class: 'muted', text: 'Rien à signaler.' }));
	const row = (label, meta, title) => el('li', { title }, el('span', { class: 'lbl', text: label }), el('span', { class: 'meta', text: meta }));

	// Same title; a file without a year matches any year of that title.
	const byTitle = new Map();
	for (const f of IDX.films) { const t = f.key.split('|')[0]; (byTitle.get(t) || byTitle.set(t, []).get(t)).push(f); }
	const groups = [];
	for (const l of byTitle.values()) {
		const years = new Set(l.map((f) => f.year).filter(Boolean));
		if (years.size <= 1) { groups.push(l); continue; }
		for (const y of years) groups.push(l.filter((f) => f.year === y));
		groups.push(l.filter((f) => !f.year));
	}
	const dups = groups.filter((l) => l.length > 1 && !l.every((f) => /\b(cd|disc|part|partie)\s?\d\b/i.test(f.rel.split('/').pop().replace(/[._]/g, ' ')))).sort((a, b) => b.reduce((n, f) => n + f.size, 0) - a.reduce((n, f) => n + f.size, 0));
	const dupRows = dups.flatMap((l) => {
		const keep = [...l].sort((a, b) => ({ '4K': 4, '1080p': 3, '720p': 2, SD: 1 }[b.quality] || 0) - ({ '4K': 4, '1080p': 3, '720p': 2, SD: 1 }[a.quality] || 0) || b.size - a.size)[0];
		return l.map((f) => row(`${f === keep ? '✓' : '✗'} ${f.title}${f.year ? ' (' + f.year + ')' : ''} — ${f.quality || '?'}`, fmtSize(f.size), f.rel));
	});
	const dupGain = dups.reduce((n, l) => n + l.reduce((t, f) => t + f.size, 0) - Math.max(...l.map((f) => f.size)), 0);

	const epDup = [];
	for (const s of IDX.series) for (const [k, se] of Object.entries(s.seasons)) for (const e of se.duplicates) {
		const files = se.episodes.filter((x) => x.e === e);
		epDup.push(row(`${s.name} S${String(k).padStart(2, '0')}E${String(e).padStart(2, '0')} ×${files.length}`, fmtSize(files.reduce((n, x) => n + x.size, 0)), files.map((x) => x.rel).join('\n')));
	}

	const big = [...IDX.films].sort((a, b) => b.size - a.size).slice(0, 15).map((f) => row(`${f.title}${f.year ? ' (' + f.year + ')' : ''} — ${f.quality || '?'}`, fmtSize(f.size), f.rel));
	const bigShows = [...IDX.series].sort((a, b) => b.size - a.size).slice(0, 10).map((s) => row(s.name, `${fmtSize(s.size)} · ${s.count} ép.`));
	const sd = IDX.films.filter((f) => f.quality === 'SD' || (!f.quality && /^(avi|mpg|mpeg|divx)$/.test(f.ext)));
	const sdRows = [...sd].sort((a, b) => a.title.localeCompare(b.title, 'fr')).slice(0, 300).map((f) => row(`${f.title}${f.year ? ' (' + f.year + ')' : ''}`, `${f.ext.toUpperCase()} · ${fmtSize(f.size)}`, f.rel));

	box.replaceChildren(
		card(`Films en double (${dups.length})`, dups.length ? `Même titre et même année. En gardant la meilleure version (✓), environ ${fmtSize(dupGain)} récupérables.` : null, dupRows),
		card(`Épisodes en double (${epDup.length})`, null, epDup),
		card('Les 15 plus gros films', null, big),
		card('Les 10 séries les plus lourdes', null, bigShows),
		card(`Films en basse définition (${sd.length})`, sd.length ? `Total ${fmtSize(sd.reduce((n, f) => n + f.size, 0))}. Candidats à remplacer en 1080p VF… ou à supprimer s'ils ne sont plus regardés.` : null, sdRows),
	);
}

// ---------------------------------------------------------------- settings

function rootRow(r) {
	const row = el('div', { class: 'root-row' },
		el('select', { class: 'r-type' }, el('option', { value: 'films', text: 'Films' }), el('option', { value: 'series', text: 'Séries' })),
		el('input', { class: 'r-path', type: 'text', value: r.path || '', placeholder: '192.168.0.100/D Films/Plex', list: 'share-list' }),
		el('button', { class: 'btn small danger', type: 'button', text: 'Retirer', onclick: () => row.remove() }));
	row.querySelector('.r-type').value = r.type || 'films';
	return row;
}

function renderSettings() {
	$('shares').textContent = ST.shares.length ? ST.shares.join(' · ') : 'aucun (le PC est-il allumé ?)';
	$('roots').replaceChildren(...ST.config.roots.map(rootRow), el('datalist', { id: 'share-list' }, ...ST.shares.map((s) => el('option', { value: s }))));
	$('interval').value = ST.config.intervalDays;
}

// ---------------------------------------------------------------- wiring

function fillFormats() {
	const sel = $('f-format');
	const cur = sel.value;
	const counts = new Map();
	for (const f of IDX.films) counts.set(f.ext, (counts.get(f.ext) || 0) + 1);
	sel.replaceChildren(el('option', { value: '', text: 'Tous formats' }),
		...[...counts].sort((a, b) => b[1] - a[1]).map(([e, n]) => el('option', { value: e, text: `.${e} (${n})` })));
	sel.value = counts.has(cur) ? cur : '';
}

function renderAll() { fillFormats(); renderFilms(); renderSeries(); renderChanges(); renderCleanup(); }

$('tabs').addEventListener('click', (e) => {
	const b = e.target.closest('button[data-tab]');
	if (!b) return;
	for (const x of $('tabs').children) x.classList.toggle('on', x === b);
	for (const t of document.querySelectorAll('.tab')) t.hidden = t.id !== 'tab-' + b.dataset.tab;
	if (b.dataset.tab === 'settings') renderSettings();
});
for (const id of ['f-q', 'f-quality', 'f-format', 'f-sort']) $(id).addEventListener('input', () => { filmLimit = 200; renderFilms(); });
$('f-more').addEventListener('click', () => { filmLimit += 400; renderFilms(); });
for (const id of ['s-q', 's-sort']) $(id).addEventListener('input', renderSeries);
$('add-root').addEventListener('click', () => $('roots').insertBefore(rootRow({ type: 'films' }), $('share-list')));
$('scan').addEventListener('click', async () => {
	try { await api('scan', { method: 'POST' }); toast('Analyse lancée'); refreshState(); } catch (e) { toast(e.message, true); }
});
$('settings').addEventListener('submit', async (e) => {
	e.preventDefault();
	const roots = [...document.querySelectorAll('.root-row')].map((r) => ({ type: r.querySelector('.r-type').value, path: r.querySelector('.r-path').value }));
	try {
		ST = await api('config', { method: 'POST', body: JSON.stringify({ roots, intervalDays: Number($('interval').value) }) });
		toast('Réglages enregistrés. Lance « Actualiser maintenant » pour réindexer.');
	} catch (err) { toast(err.message, true); }
});

refreshState().catch((e) => toast(e.message, true));
setInterval(() => refreshState().catch(() => {}), 5000);
