'use strict';
// Le Veilleur — interface. DOM built with textContent only.

const $ = (id) => document.getElementById(id);
const SVGNS = 'http://www.w3.org/2000/svg';
let DATA = null;
let hours = 24;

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
function svg(tag, attrs, ...kids) {
	const n = document.createElementNS(SVGNS, tag);
	for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
	for (const c of kids) n.append(c);
	return n;
}

const gb = (b) => (b / 1e9).toFixed(b >= 1e11 ? 0 : 1).replace('.', ',') + ' Go';
const dur = (s) => { const d = Math.floor(s / 86400); const h = Math.floor(s % 86400 / 3600); return d ? `${d} j ${h} h` : `${h} h ${Math.floor(s % 3600 / 60)} min`; };
const ago = (t) => { const s = Date.now() / 1000 - t; return s < 90 ? 'à l\'instant' : s < 3600 ? `il y a ${Math.round(s / 60)} min` : s < 86400 ? `il y a ${Math.round(s / 3600)} h` : `il y a ${Math.round(s / 86400)} j`; };
const when = (s) => { if (!s || s === 'n/a') return '—'; const d = new Date(s.replace(/^\w{3} /, '').replace(' UTC', 'Z').replace(' ', 'T')); return isNaN(d) ? s : d.toLocaleString('fr-CA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };

function toast(msg, err) { const t = $('toast'); t.textContent = msg; t.className = 'toast' + (err ? ' err' : ''); t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 3500); }
async function api(path, opts = {}) {
	const r = await fetch('api/' + path, { ...opts, headers: { 'X-Veilleur': '1', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) } });
	const d = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(d.error || 'Erreur ' + r.status);
	return d;
}

const dot = (lvl) => el('span', { class: 'dot ' + lvl });
const row = (label, value, lvl) => el('div', { class: 'row' }, el('span', { class: 'k', text: label }), el('span', { class: 'v' + (lvl ? ' ' + lvl : '') }, value));
function meter(pct, warn, crit) {
	const lvl = pct >= crit ? 'crit' : pct >= warn ? 'warn' : 'ok';
	const fill = el('div', { class: lvl }); fill.style.width = Math.min(100, pct) + '%';
	return el('div', { class: 'meter' }, fill);
}
const card = (title, lvl, ...body) => el('div', { class: 'card' }, el('h3', null, dot(lvl), title), ...body);

function render() {
	const st = DATA.status;
	if (!st) {
		$('sub').textContent = 'En attente du collecteur…';
		$('verdict').replaceChildren(el('div', { class: 'big warn' }, el('strong', { text: 'Pas encore de données' }),
			el('p', { text: 'Le collecteur (veilleur.py) doit être installé dans custom-hooks et lancé par le timer « veilleur ». Il écrit ici toutes les 5 minutes.' })));
		return;
	}
	const stale = DATA.now - st.at > 15 * 60;
	const s = st.system;
	$('sub').textContent = `${s.hostname} · ${s.os} · allumé depuis ${dur(s.uptime)} · relevé ${ago(st.at)}`;
	$('notify').checked = DATA.config.notify !== false;

	// verdict
	const lvl = stale ? 'warn' : st.level;
	const title = stale ? 'Le collecteur ne répond plus' : lvl === 'ok' ? 'Tout va bien' : lvl === 'warn' ? 'À surveiller' : 'Problème';
	const probs = st.problems || [];
	$('verdict').replaceChildren(el('div', { class: 'big ' + lvl },
		el('strong', { text: title }),
		stale ? el('p', { text: `Dernier relevé ${ago(st.at)}. Vérifie le timer « veilleur » sur Umbrel.` }) : null,
		probs.length ? el('ul', null, ...probs.map((p) => el('li', null, dot(p.level), el('span', { text: p.title }), p.detail ? el('span', { class: 'muted', text: ' — ' + p.detail }) : null,
			el('span', { class: 'muted since', text: ` depuis ${ago(p.since).replace('il y a ', '')}` })))) : (!stale ? el('p', { text: 'Aucun problème détecté.' }) : null)));

	const pk = new Set(probs.map((p) => p.key.split(':')[0]));
	const L = (...keys) => (probs.some((p) => keys.includes(p.key.split(':')[0]) && p.level === 'crit') ? 'crit' : keys.some((k) => pk.has(k)) ? 'warn' : 'ok');

	// system
	const memPct = Math.round(100 * (1 - s.mem.available / s.mem.total));
	const swapPct = s.swap.total ? Math.round(100 * (1 - s.swap.free / s.swap.total)) : 0;
	const sys = card('Système', L('temp', 'mem', 'load', 'oom', 'power'),
		row('Processeur', `${s.cpu} % · charge ${s.load.map((x) => x.toFixed(2)).join(' / ')} (${s.cores} cœurs)`), meter(s.cpu, 80, 95),
		row('Mémoire', `${memPct} % · ${gb(s.mem.available)} libres sur ${gb(s.mem.total)}`), meter(memPct, 90, 96),
		row('Swap (zram)', `${swapPct} %`),
		row('Température', `${s.tempMax} °C`, s.tempMax >= 95 ? 'crit' : s.tempMax >= 85 ? 'warn' : ''),
		s.battery ? row('Alimentation', `${s.ac === false ? '⚠️ sur batterie' : 'secteur'} · batterie ${s.battery.capacity} % (${s.battery.status})`, s.ac === false ? 'crit' : '') : null);

	// storage
	const smart = st.disks.smart || {};
	const stor = card('Stockage', L('disk', 'smart'),
		...st.disks.volumes.flatMap((v) => [row(v.label, `${v.pct} % · ${gb(v.free)} libres sur ${gb(v.total)}`), meter(v.pct, 85, 95)]),
		...(smart.disks || []).map((d) => d.error ? row(d.device, d.error, 'warn') : el('div', { class: 'disk' },
			el('div', { class: 'row' }, el('span', { class: 'k', text: `${d.model}` }), el('span', { class: 'v ' + (d.passed === false ? 'crit' : (d.reallocated || d.pending || d.uncorrectable || d.mediaErrors) ? 'warn' : 'ok'), text: d.passed === false ? 'SMART : ÉCHEC' : 'SMART : OK' })),
			el('div', { class: 'small muted', text: [d.hours != null ? `${d.hours.toLocaleString('fr-CA')} h` : null, d.temp != null ? `${d.temp} °C` : null,
				d.reallocated != null ? `${d.reallocated} réalloués` : null, d.pending != null ? `${d.pending} en attente` : null, d.wear != null ? `usure ${d.wear} %` : null].filter(Boolean).join(' · ') }))),
		smart.at ? el('div', { class: 'small muted', text: `SMART relu ${ago(smart.at)} (une fois par jour)` }) : null);

	// tasks
	const t = st.tasks;
	const b = t.backup;
	const tasks = card('Sauvegardes et tâches', L('backup', 'timer', 'unit'),
		row('Dernière sauvegarde réussie', b.lastSuccess ? ago(b.lastSuccess) : 'inconnue', pk.has('backup') ? 'warn' : ''),
		...t.timers.map((x) => row(x.label, x.active ? `prochaine : ${when(x.next)}` : (x.name === 'veilleur' ? 'manuel' : 'arrêtée'), !x.active && x.name !== 'veilleur' ? 'warn' : x.result && x.result !== 'success' ? 'warn' : '')),
		t.failed.length ? row('Services en échec', t.failed.join(', '), 'warn') : row('Services système', 'aucun en échec'),
		b.log.length ? el('details', { class: 'log' }, el('summary', { text: 'Journal des sauvegardes' }), el('pre', { text: b.log.join('\n') })) : null);

	// network
	const n = st.network;
	const yes = (ok, txtOk, txtKo) => el('span', { class: ok ? 'ok' : 'warn', text: ok ? txtOk : txtKo });
	const net = card('Réseau', L('internet', 'dns', 'router', 'pc', 'share'),
		row('Internet', yes(n.internet, 'connecté', 'coupé')),
		row('DNS', yes(n.dns, 'OK', 'en panne')),
		row('Routeur D-Link', yes(n.router, 'joignable', 'injoignable')),
		row(`PC-GENERAL (${n.pcAddress})`, yes(n.pc, 'allumé', 'injoignable')),
		...n.shares.map((x) => row('Partage ' + x.path, yes(x.ok, 'monté', 'bloqué'))));

	$('cards').replaceChildren(sys, stor, tasks, net);

	// apps
	const ign = new Set(DATA.config.ignoredContainers || st.config.ignoredContainers || []);
	const byApp = new Map();
	for (const c of st.containers || []) (byApp.get(c.app) || byApp.set(c.app, []).get(c.app)).push(c);
	let running = 0;
	const tiles = [...byApp].map(([app, list]) => {
		const main = list.filter((c) => !(c.state === 'exited' && c.exit === 0));
		const bad = main.filter((c) => !ign.has(c.name) && (c.state !== 'running' || c.health === 'unhealthy'));
		const up = main.length && main.every((c) => c.state === 'running');
		if (up) running++;
		const lvl = bad.length ? 'warn' : up ? 'ok' : 'off';
		return el('div', { class: 'app ' + lvl },
			el('div', { class: 'app-head' }, dot(lvl), el('strong', { text: app })),
			...list.map((c) => el('div', { class: 'ctr' + (ign.has(c.name) ? ' ignored' : '') },
				el('span', { class: 'cn', text: c.name.replace(app + '_', '') }),
				el('span', { class: 'cs', text: c.state === 'running' ? (c.health ? c.health : 'en marche') : c.state === 'exited' ? (c.exit === 0 ? 'terminé (normal)' : `arrêté, code ${c.exit}`) : c.state }),
				c.restarts ? el('span', { class: 'cr', title: 'Redémarrages', text: `↻${c.restarts}` }) : null,
				(c.state !== 'running' && c.exit !== 0) || ign.has(c.name) ? el('button', { class: 'link', type: 'button', text: ign.has(c.name) ? 'surveiller' : 'ignorer', onclick: () => toggleIgnore(c.name) }) : null)));
	});
	$('apps').replaceChildren(...tiles);
	$('apps-sum').textContent = `${running} application${running > 1 ? 's' : ''} en marche sur ${byApp.size}`;
}

async function toggleIgnore(name) {
	const cur = new Set(DATA.config.ignoredContainers || DATA.status.config.ignoredContainers || []);
	cur.has(name) ? cur.delete(name) : cur.add(name);
	try { const r = await api('config', { method: 'POST', body: JSON.stringify({ ignoredContainers: [...cur] }) }); DATA.config = r.config; render(); toast('Enregistré : pris en compte au prochain relevé (5 min max)'); }
	catch (e) { toast(e.message, true); }
}

// ---------------------------------------------------------------- charts

function chart(title, rows, key, unit, max, warn) {
	const W = 560; const H = 120; const pad = 4;
	const pts = rows.filter((r) => typeof r[key] === 'number');
	const box = el('div', { class: 'chart' });
	const last = pts.length ? pts[pts.length - 1][key] : null;
	box.append(el('div', { class: 'chart-head' }, el('span', { text: title }), el('strong', { text: last == null ? '—' : `${last}${unit}` })));
	if (pts.length < 2) { box.append(el('div', { class: 'muted small', text: 'Pas encore assez de relevés.' })); return box; }
	const t0 = pts[0].t; const t1 = pts[pts.length - 1].t;
	const top = Math.max(max, ...pts.map((p) => p[key])) || 1;
	const x = (t) => pad + (W - 2 * pad) * (t - t0) / Math.max(1, t1 - t0);
	const y = (v) => H - pad - (H - 2 * pad) * v / top;
	const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)}`).join(' ');
	const area = `${d} L${x(t1).toFixed(1)},${H - pad} L${x(t0).toFixed(1)},${H - pad} Z`;
	const s = svg('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'spark' },
		svg('path', { d: area, class: 'area' }), svg('path', { d, class: 'line' }));
	if (warn && warn < top) s.append(svg('line', { x1: pad, x2: W - pad, y1: y(warn), y2: y(warn), class: 'warnline' }));
	box.append(s);
	const fmt = (t) => new Date(t * 1000).toLocaleString('fr-CA', hours > 24 ? { weekday: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' });
	box.append(el('div', { class: 'axis' }, el('span', { text: fmt(t0) }), el('span', { text: fmt(t1) })));
	return box;
}

async function loadHistory() {
	const rows = await api('history?hours=' + hours);
	$('charts').replaceChildren(
		chart('Processeur', rows, 'cpu', ' %', 100, 80),
		chart('Mémoire utilisée', rows, 'mem', ' %', 100, 90),
		chart('Température', rows, 'temp', ' °C', 100, 85),
		chart('Disque', rows, 'disk', ' %', 100, 85));
}

async function refresh() {
	try { DATA = await api('status'); render(); } catch (e) { $('sub').textContent = 'Erreur : ' + e.message; }
}

$('range').addEventListener('click', (e) => {
	const b = e.target.closest('button[data-h]'); if (!b) return;
	for (const x of $('range').children) x.classList.toggle('on', x === b);
	hours = Number(b.dataset.h); loadHistory().catch(() => {});
});
$('notify').addEventListener('change', async (e) => {
	try { const r = await api('config', { method: 'POST', body: JSON.stringify({ notify: e.target.checked }) }); DATA.config = r.config; toast(e.target.checked ? 'Notifications activées' : 'Notifications coupées'); }
	catch (err) { toast(err.message, true); }
});

refresh(); loadHistory().catch(() => {});
setInterval(refresh, 30000);
setInterval(() => loadHistory().catch(() => {}), 300000);
