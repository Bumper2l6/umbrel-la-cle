'use strict'
// La Clé: user interface (vanilla JS, no innerHTML on data, so no injection).

const root = document.getElementById('root')
let state = {entries: [], apps: [], query: '', idleMinutes: 15}
let idleTimer = null

// ---------- helpers ----------
function h(tag, attrs = {}, ...children) {
	const el = document.createElement(tag)
	for (const [k, v] of Object.entries(attrs || {})) {
		if (v == null || v === false) continue
		if (k === 'class') el.className = v
		else if (k === 'style') el.style.cssText = v // CSSOM: allowed by the CSP, unlike the style attribute
		else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
		else if (k === 'value') el.value = v
		else el.setAttribute(k, v === true ? '' : v)
	}
	for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)))
	return el
}

async function api(method, url, body) {
	const res = await fetch(url, {
		method,
		headers: {'x-la-cle': '1', ...(body ? {'Content-Type': 'application/json'} : {})},
		body: body ? JSON.stringify(body) : undefined,
		credentials: 'same-origin',
	})
	const data = await res.json().catch(() => ({}))
	if (res.status === 401 && data.locked) {
		showLogin('Session expirée, reconnecte-toi.')
		throw new Error('locked')
	}
	if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`)
	return data
}

function toast(msg) {
	const t = document.getElementById('toast')
	t.textContent = msg
	t.classList.add('show')
	clearTimeout(toast._t)
	toast._t = setTimeout(() => t.classList.remove('show'), 1800)
}

// The Clipboard API needs HTTPS: fall back to execCommand when Umbrel is served over plain http.
async function copy(text, label) {
	try {
		if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text)
		else {
			const ta = h('textarea', {style: 'position:fixed;top:-1000px;opacity:0'})
			ta.value = text
			document.body.append(ta)
			ta.select()
			document.execCommand('copy')
			ta.remove()
		}
		toast(`${label} copié`)
	} catch {
		toast('Copie impossible')
	}
}

function genPassword(len = 20) {
	const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_!@#%+='
	const out = []
	const buf = new Uint32Array(len)
	crypto.getRandomValues(buf)
	for (const n of buf) out.push(chars[n % chars.length])
	return out.join('')
}

function appUrl(d) {
	if (d.url) return d.url
	if (d.port) return `${location.protocol}//${location.hostname}:${d.port}${d.path || ''}`
	return ''
}

function resetIdle() {
	clearTimeout(idleTimer)
	idleTimer = setTimeout(async () => {
		await api('POST', '/api/logout').catch(() => {})
		showLogin('Coffre verrouillé après inactivité.')
	}, state.idleMinutes * 60_000)
}
for (const ev of ['click', 'keydown', 'mousemove', 'touchstart']) document.addEventListener(ev, () => idleTimer && resetIdle(), {passive: true})

// ---------- screens ----------
function authCard(title, sub, form) {
	return h('div', {class: 'auth'}, h('div', {class: 'auth-card'}, h('img', {class: 'logo', src: 'icon.svg', alt: ''}), h('h1', {}, title), h('p', {class: 'sub'}, sub), form))
}

function showSetup() {
	clearTimeout(idleTimer)
	idleTimer = null
	const err = h('div', {class: 'error'})
	const u = h('input', {autocomplete: 'username', required: true, minlength: 2})
	const p = h('input', {type: 'password', autocomplete: 'new-password', required: true, minlength: 10})
	const p2 = h('input', {type: 'password', autocomplete: 'new-password', required: true})
	const form = h('form', {
		onsubmit: async (e) => {
			e.preventDefault()
			err.textContent = ''
			if (p.value !== p2.value) return (err.textContent = 'Les deux mots de passe ne correspondent pas.')
			const btn = form.querySelector('button')
			btn.disabled = true
			btn.textContent = 'Création du coffre…'
			try {
				await api('POST', '/api/setup', {username: u.value, password: p.value})
				await showVault()
				toast('Coffre créé, apps détectées')
			} catch (x) {
				err.textContent = x.message
				btn.disabled = false
				btn.textContent = 'Créer mon coffre'
			}
		},
	},
		h('label', {}, 'Ton identifiant'), u,
		h('label', {}, 'Ton mot de passe maître'), p,
		h('div', {class: 'hint'}, '10 caractères minimum. Il ne peut pas être récupéré : sans lui, le coffre reste fermé pour toujours.'),
		h('label', {}, 'Confirme le mot de passe'), p2,
		h('button', {class: 'btn primary wide', type: 'submit'}, 'Créer mon coffre'),
		err,
	)
	root.replaceChildren(authCard('Bienvenue', 'Première ouverture : choisis tes identifiants.', form))
	u.focus()
}

function showLogin(message = '') {
	clearTimeout(idleTimer)
	idleTimer = null
	const err = h('div', {class: 'error'}, message)
	const u = h('input', {autocomplete: 'username', required: true})
	const p = h('input', {type: 'password', autocomplete: 'current-password', required: true})
	const form = h('form', {
		onsubmit: async (e) => {
			e.preventDefault()
			err.textContent = ''
			const btn = form.querySelector('button')
			btn.disabled = true
			btn.textContent = 'Déverrouillage…'
			try {
				await api('POST', '/api/login', {username: u.value, password: p.value})
				await showVault()
			} catch (x) {
				err.textContent = x.message
				btn.disabled = false
				btn.textContent = 'Déverrouiller'
				p.select()
			}
		},
	},
		h('label', {}, 'Identifiant'), u,
		h('label', {}, 'Mot de passe'), p,
		h('button', {class: 'btn primary wide', type: 'submit'}, 'Déverrouiller'),
		err,
	)
	root.replaceChildren(authCard('La Clé', 'Les accès de ton serveur Umbrel', form))
	u.focus()
}

async function showVault() {
	const data = await api('GET', '/api/entries')
	state.entries = data.entries
	state.apps = data.apps
	render()
	resetIdle()
}

function render() {
	const search = h('input', {class: 'search', type: 'search', placeholder: 'Rechercher…', value: state.query, oninput: (e) => { state.query = e.target.value; renderList(list) }})
	const top = h('header', {class: 'top'},
		h('img', {class: 'logo', src: 'icon.svg', alt: ''}),
		h('h1', {}, 'La Clé'),
		search,
		h('div', {class: 'spacer'}),
		h('button', {class: 'btn primary', onclick: () => editModal(null)}, '+ Ajouter'),
		h('button', {class: 'btn', title: 'Réglages', onclick: settingsModal}, '⚙'),
		h('button', {class: 'btn', title: 'Verrouiller', onclick: async () => { await api('POST', '/api/logout'); showLogin('Coffre verrouillé.') }}, '🔒'),
	)
	const list = h('main', {class: 'wrap'})
	renderList(list)
	root.replaceChildren(top, list)
}

function matches(e, q) {
	if (!q) return true
	const d = e.data
	return [d.title, d.username, d.url, d.notes, e.appId, ...(d.fields || []).map((f) => f.label)].join(' ').toLowerCase().includes(q.toLowerCase())
}

function renderList(container) {
	const items = state.entries.filter((e) => matches(e, state.query))
	const byTitle = (a, b) => a.data.title.localeCompare(b.data.title, 'fr')
	const apps = items.filter((e) => e.appId).sort(byTitle)
	const others = items.filter((e) => !e.appId).sort(byTitle)
	const nAuto = state.entries.filter((e) => e.source === 'auto').length
	container.replaceChildren(
		h('p', {class: 'summary'}, `${state.entries.length} accès enregistrés, dont ${nAuto} ajoutés automatiquement. ${state.apps.length} apps installées sur Umbrel.`),
		apps.length ? h('div', {class: 'section-title'}, 'Apps Umbrel') : null,
		apps.length ? h('div', {class: 'grid'}, apps.map(card)) : null,
		others.length ? h('div', {class: 'section-title'}, 'Autres accès') : null,
		others.length ? h('div', {class: 'grid'}, others.map(card)) : null,
		!items.length ? h('p', {class: 'empty'}, state.query ? 'Aucun résultat.' : 'Le coffre est vide.') : null,
	)
}

function iconFor(e) {
	const letter = h('div', {class: 'app-icon letter'}, (e.data.title || '?').trim().charAt(0).toUpperCase())
	const src = e.app?.icon
	if (!src) return letter
	const img = h('img', {class: 'app-icon', src, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer'})
	img.addEventListener('error', () => img.replaceWith(letter))
	return img
}

function secretRow(label, value, secret = true) {
	if (!value) return h('div', {class: 'row'}, h('span', {class: 'k'}, label), h('span', {class: 'v empty-v'}, 'non renseigné'), h('span'))
	const v = h('span', {class: 'v', title: secret ? '' : value}, secret ? '••••••••••' : value)
	let shown = !secret
	return h('div', {class: 'row'},
		h('span', {class: 'k', title: label}, label),
		v,
		h('span', {class: 'acts'},
			secret ? h('button', {class: 'btn icon', title: 'Afficher / masquer', onclick: (ev) => { shown = !shown; v.textContent = shown ? value : '••••••••••'; ev.currentTarget.textContent = shown ? '🙈' : '👁' }}, '👁') : null,
			h('button', {class: 'btn icon', title: 'Copier', onclick: () => copy(value, label)}, 'Copier'),
		),
	)
}

function card(e) {
	const d = e.data
	const url = appUrl(d)
	const gone = e.appId && e.app && !e.app.installed
	return h('article', {class: `card${gone ? ' gone' : ''}`},
		h('div', {class: 'card-head'},
			iconFor(e),
			h('div', {style: 'min-width:0'},
				h('div', {class: 'card-title', title: d.title}, d.title),
				h('div', {class: 'badges'},
					e.source === 'auto' ? h('span', {class: 'badge auto'}, 'auto') : h('span', {class: 'badge'}, 'manuel'),
					gone ? h('span', {class: 'badge gone'}, 'app désinstallée') : null,
				),
			),
		),
		secretRow('Identifiant', d.username, false),
		secretRow('Mot de passe', d.password, true),
		(d.fields || []).map((f) => secretRow(f.label, f.value, f.secret !== false)),
		d.notes ? h('div', {class: 'notes'}, d.notes) : null,
		h('div', {class: 'card-foot'},
			url ? h('a', {class: 'btn open', href: url, target: '_blank', rel: 'noopener noreferrer'}, 'Ouvrir ↗') : h('span', {class: 'open'}),
			e.appId && !gone ? h('button', {class: 'btn icon', title: "Relire les clés API et l'adresse de l'app", onclick: async () => { await api('POST', `/api/entries/${e.id}/refresh`); await showVault(); toast('Fiche actualisée') }}, '↻') : null,
			h('button', {class: 'btn icon', onclick: () => editModal(e)}, 'Modifier'),
			h('button', {class: 'btn icon danger', title: 'Supprimer', onclick: async () => {
				if (!confirm(`Supprimer « ${d.title} » du coffre ?`)) return
				await api('DELETE', `/api/entries/${e.id}`)
				await showVault()
				toast('Supprimé')
			}}, '🗑'),
		),
	)
}

// ---------- modals ----------
function modal(content) {
	const bg = h('div', {class: 'modal-bg', onclick: (ev) => { if (ev.target === bg) bg.remove() }}, h('div', {class: 'modal'}, content))
	const onKey = (ev) => { if (ev.key === 'Escape') { bg.remove(); document.removeEventListener('keydown', onKey) } }
	document.addEventListener('keydown', onKey)
	document.body.append(bg)
	return bg
}

function editModal(entry) {
	const d = entry ? structuredClone(entry.data) : {title: '', username: '', password: '', url: '', notes: '', fields: []}
	const err = h('div', {class: 'error'})
	const title = h('input', {value: d.title, required: true})
	const user = h('input', {value: d.username, autocomplete: 'off'})
	const pass = h('input', {value: d.password, type: 'password', autocomplete: 'new-password'})
	const url = h('input', {value: d.url, placeholder: d.port ? `Laisse vide : port ${d.port} du serveur` : 'https://…'})
	const notes = h('textarea', {}, d.notes || '')
	const fieldsBox = h('div')
	const fields = (d.fields || []).map((f) => ({...f}))
	const drawFields = () => fieldsBox.replaceChildren(...fields.map((f, i) => h('div', {class: 'field-row'},
		h('input', {value: f.label, placeholder: 'Nom (ex. Clé API)', oninput: (ev) => (f.label = ev.target.value)}),
		h('input', {value: f.value, placeholder: 'Valeur', oninput: (ev) => (f.value = ev.target.value)}),
		h('button', {class: 'btn icon danger', type: 'button', onclick: () => { fields.splice(i, 1); drawFields() }}, '✕'),
	)))
	drawFields()
	let bg
	const form = h('form', {
		onsubmit: async (ev) => {
			ev.preventDefault()
			const data = {...d, title: title.value, username: user.value, password: pass.value, url: url.value, notes: notes.value, fields: fields.filter((f) => f.label || f.value).map((f) => ({...f, secret: true}))}
			try {
				if (entry) await api('PUT', `/api/entries/${entry.id}`, {data})
				else await api('POST', '/api/entries', {data})
				bg.remove()
				await showVault()
				toast(entry ? 'Modifié' : 'Ajouté au coffre')
			} catch (x) {
				err.textContent = x.message
			}
		},
	},
		h('h2', {}, entry ? `Modifier « ${d.title} »` : 'Ajouter un accès'),
		h('label', {}, 'Nom'), title,
		h('label', {}, 'Identifiant'), user,
		h('label', {}, 'Mot de passe'),
		h('div', {class: 'inline'}, pass,
			h('button', {class: 'btn icon', type: 'button', title: 'Afficher', onclick: () => (pass.type = pass.type === 'password' ? 'text' : 'password')}, '👁'),
			h('button', {class: 'btn icon', type: 'button', title: 'Générer un mot de passe solide', onclick: () => { pass.value = genPassword(); pass.type = 'text' }}, 'Générer'),
		),
		h('label', {}, 'Adresse'), url,
		h('label', {}, 'Champs supplémentaires (clés API, passkeys…)'), fieldsBox,
		h('button', {class: 'btn icon', type: 'button', style: 'margin-top:8px', onclick: () => { fields.push({label: '', value: '', secret: true}); drawFields() }}, '+ Ajouter un champ'),
		h('label', {}, 'Notes'), notes,
		err,
		h('div', {class: 'actions'},
			h('button', {class: 'btn', type: 'button', onclick: () => bg.remove()}, 'Annuler'),
			h('button', {class: 'btn primary', type: 'submit'}, 'Enregistrer'),
		),
	)
	bg = modal(form)
	title.focus()
}

function settingsModal() {
	const err = h('div', {class: 'error'})
	const cu = h('input', {autocomplete: 'username'})
	const cp = h('input', {type: 'password', autocomplete: 'current-password'})
	const nu = h('input', {autocomplete: 'username'})
	const np = h('input', {type: 'password', autocomplete: 'new-password', minlength: 10})
	const np2 = h('input', {type: 'password', autocomplete: 'new-password'})
	let bg
	const form = h('form', {
		onsubmit: async (ev) => {
			ev.preventDefault()
			err.textContent = ''
			if (np.value !== np2.value) return (err.textContent = 'Les nouveaux mots de passe ne correspondent pas.')
			try {
				await api('POST', '/api/master', {currentUsername: cu.value, currentPassword: cp.value, newUsername: nu.value || cu.value, newPassword: np.value})
				bg.remove()
				toast('Identifiants du coffre modifiés')
			} catch (x) {
				err.textContent = x.message
			}
		},
	},
		h('h2', {}, 'Réglages'),
		h('p', {class: 'hint'}, "Le coffre ajoute tout seul les identifiants de chaque nouvelle app installée sur Umbrel, environ 3 minutes après l'installation."),
		h('button', {class: 'btn', type: 'button', onclick: async () => { await api('POST', '/api/scan'); bg.remove(); await showVault(); toast('Apps rescannées') }}, '↻ Rescanner les apps maintenant'),
		h('h2', {style: 'margin-top:24px'}, 'Changer mes identifiants'),
		h('label', {}, 'Identifiant actuel'), cu,
		h('label', {}, 'Mot de passe actuel'), cp,
		h('label', {}, 'Nouvel identifiant (laisse vide pour garder le même)'), nu,
		h('label', {}, 'Nouveau mot de passe'), np,
		h('label', {}, 'Confirme le nouveau mot de passe'), np2,
		err,
		h('div', {class: 'actions'},
			h('button', {class: 'btn', type: 'button', onclick: () => bg.remove()}, 'Fermer'),
			h('button', {class: 'btn primary', type: 'submit'}, 'Changer'),
		),
	)
	bg = modal(form)
}

// ---------- start ----------
;(async () => {
	try {
		const s = await api('GET', '/api/state')
		state.idleMinutes = s.idleMinutes || 15
		if (!s.setup) showSetup()
		else if (s.unlocked) await showVault()
		else showLogin()
	} catch (x) {
		if (x.message !== 'locked') root.replaceChildren(h('p', {class: 'boot'}, `Impossible de joindre le coffre : ${x.message}`))
	}
})()
