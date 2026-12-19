// La Clé: web server, sessions and automatic app detection.
// Node.js standard library only.

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

import * as V from './vault.js'
import * as U from './umbrel.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CFG = {
	port: Number(process.env.PORT || 3000),
	dataDir: process.env.DATA_DIR || '/data',
	appDataDir: process.env.UMBREL_APP_DATA || '/umbrel/app-data',
	seedFile: process.env.UMBREL_SEED || '/umbrel/seed/seed',
	selfId: process.env.SELF_APP_ID || 'bumper-la-cle',
	scanEveryMs: Number(process.env.SCAN_EVERY_MS || 30_000),
	graceMs: Number(process.env.NEW_APP_GRACE_MS || 3 * 60_000), // let a new app create its config files first
	idleMs: Number(process.env.SESSION_IDLE_MS || 15 * 60_000),
}
fs.mkdirSync(CFG.dataDir, {recursive: true, mode: 0o700})

// ---------- state ----------
let vault = V.load(CFG.dataDir)
let installed = []
const firstSeen = new Map() // appId -> timestamp of first detection
const sessions = new Map() // token -> {privateKey, lastSeen}
const throttle = {fails: 0, lockUntil: 0}

function persist() {
	V.save(CFG.dataDir, vault)
}

// ---------- automatic detection ----------
function scan({immediate = false} = {}) {
	installed = U.listInstalledApps(CFG.appDataDir, CFG.selfId)
	if (!vault) return
	let changed = false

	const done = V.drainInbox(CFG.dataDir, vault)
	if (done.length) changed = true

	const now = Date.now()
	const ids = new Set(installed.map((a) => a.id))
	// App uninstalled: forget it, so a reinstall gets detected again.
	for (const id of Object.keys(vault.seen)) {
		if (!ids.has(id)) {
			delete vault.seen[id]
			changed = true
		}
	}
	for (const app of installed) {
		if (vault.seen[app.id]) continue
		if (vault.entries.some((e) => e.appId === app.id)) {
			vault.seen[app.id] = {at: new Date().toISOString()}
			changed = true
			continue
		}
		if (!firstSeen.has(app.id)) firstSeen.set(app.id, now)
		if (!immediate && now - firstSeen.get(app.id) < CFG.graceMs) continue
		const payload = U.buildAutoPayload(app, CFG)
		V.newEntry(vault, {appId: app.id, source: 'auto'}, payload)
		vault.seen[app.id] = {at: new Date().toISOString()}
		firstSeen.delete(app.id)
		changed = true
		console.log(`[scan] added: ${app.name} (${app.id})`)
	}
	if (changed) persist()
	for (const f of done) fs.rmSync(f, {force: true})
}

// ---------- sessions ----------
function getSession(req) {
	const m = (req.headers.cookie || '').match(/(?:^|;\s*)lacle_sid=([a-f0-9]{64})/)
	if (!m) return null
	const s = sessions.get(m[1])
	if (!s) return null
	if (Date.now() - s.lastSeen > CFG.idleMs) {
		sessions.delete(m[1])
		return null
	}
	s.lastSeen = Date.now()
	return s
}

function startSession(res, privateKey) {
	const token = crypto.randomBytes(32).toString('hex')
	sessions.set(token, {privateKey, lastSeen: Date.now()})
	res.setHeader('Set-Cookie', `lacle_sid=${token}; Path=/; HttpOnly; SameSite=Strict`)
}

function endSession(req, res) {
	const m = (req.headers.cookie || '').match(/(?:^|;\s*)lacle_sid=([a-f0-9]{64})/)
	if (m) sessions.delete(m[1])
	res.setHeader('Set-Cookie', 'lacle_sid=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')
}

setInterval(() => {
	for (const [t, s] of sessions) if (Date.now() - s.lastSeen > CFG.idleMs) sessions.delete(t)
}, 60_000).unref()

// ---------- HTTP helpers ----------
const SECURITY_HEADERS = {
	'Content-Security-Policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Cache-Control': 'no-store',
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
	res.writeHead(status, {...SECURITY_HEADERS, 'Content-Type': type})
	res.end(type.startsWith('application/json') ? JSON.stringify(body) : body)
}

function readJson(req) {
	return new Promise((resolve, reject) => {
		let size = 0
		const chunks = []
		req.on('data', (c) => {
			size += c.length
			if (size > 256 * 1024) {
				reject(Object.assign(new Error('Requête trop volumineuse'), {status: 413}))
				req.destroy()
			} else chunks.push(c)
		})
		req.on('end', () => {
			try {
				resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
			} catch {
				reject(Object.assign(new Error('JSON invalide'), {status: 400}))
			}
		})
		req.on('error', reject)
	})
}

const str = (v, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '')

function cleanPayload(p = {}) {
	const fields = Array.isArray(p.fields) ? p.fields.slice(0, 30) : []
	return {
		title: str(p.title, 200).trim() || 'Sans titre',
		username: str(p.username, 500),
		password: str(p.password, 2000),
		url: str(p.url, 1000).trim(),
		port: Number.isInteger(p.port) ? p.port : null,
		path: str(p.path, 300),
		notes: str(p.notes, 10000),
		fields: fields.map((f) => ({label: str(f?.label, 100) || 'Champ', value: str(f?.value, 4000), secret: f?.secret !== false})),
	}
}

function appInfo(appId) {
	const a = installed.find((x) => x.id === appId)
	return a ? {installed: true, name: a.name, icon: a.icon, port: a.port, path: a.path} : {installed: false, icon: `https://getumbrel.github.io/umbrel-apps-gallery/${appId}/icon.svg`}
}

function serializeEntries(privateKey) {
	return vault.entries.map((e) => {
		let data
		try {
			data = V.open(privateKey, e.sealed)
		} catch {
			data = {title: '⚠ Entrée illisible', username: '', password: '', notes: '', fields: []}
		}
		return {id: e.id, appId: e.appId, source: e.source, createdAt: e.createdAt, updatedAt: e.updatedAt, data, app: e.appId ? appInfo(e.appId) : null}
	})
}

// ---------- routes ----------
const STATIC = {
	'/': ['index.html', 'text/html; charset=utf-8'],
	'/app.js': ['app.js', 'text/javascript; charset=utf-8'],
	'/style.css': ['style.css', 'text/css; charset=utf-8'],
	'/icon.svg': ['icon.svg', 'image/svg+xml'],
}

async function handleApi(req, res, url) {
	const method = req.method
	const route = url.pathname

	// CSRF protection: SameSite=Strict cookie plus a custom header, which a cross-origin form cannot send.
	if (method !== 'GET' && req.headers['x-la-cle'] !== '1') return send(res, 403, {error: 'Requête refusée'})

	if (route === '/api/state' && method === 'GET') {
		return send(res, 200, {setup: !!vault, unlocked: !!getSession(req), idleMinutes: CFG.idleMs / 60000})
	}

	if (route === '/api/setup' && method === 'POST') {
		if (vault) return send(res, 409, {error: 'Le coffre est déjà configuré'})
		const {username, password} = await readJson(req)
		if (str(username, 100).trim().length < 2) return send(res, 400, {error: "L'identifiant doit faire au moins 2 caractères"})
		if (str(password, 1000).length < 10) return send(res, 400, {error: 'Le mot de passe doit faire au moins 10 caractères'})
		vault = V.create(username.trim(), password)
		persist()
		const pk = V.unlock(vault, username.trim(), password)
		scan({immediate: true}) // apps already installed: add them right away
		startSession(res, pk)
		return send(res, 200, {ok: true})
	}

	if (route === '/api/login' && method === 'POST') {
		if (!vault) return send(res, 409, {error: "Le coffre n'est pas encore configuré"})
		const wait = throttle.lockUntil - Date.now()
		if (wait > 0) return send(res, 429, {error: `Trop d'essais. Réessaie dans ${Math.ceil(wait / 1000)} s.`})
		const {username, password} = await readJson(req)
		const pk = V.unlock(vault, str(username, 100).trim(), str(password, 1000))
		if (!pk) {
			throttle.fails++
			if (throttle.fails >= 5) throttle.lockUntil = Date.now() + Math.min(30_000 * 2 ** (throttle.fails - 5), 15 * 60_000)
			console.warn(`[auth] failed login (${throttle.fails})`)
			return send(res, 401, {error: 'Identifiant ou mot de passe incorrect'})
		}
		throttle.fails = 0
		throttle.lockUntil = 0
		startSession(res, pk)
		return send(res, 200, {ok: true})
	}

	if (route === '/api/logout' && method === 'POST') {
		endSession(req, res)
		return send(res, 200, {ok: true})
	}

	// ----- everything below requires an open session -----
	const session = getSession(req)
	if (!session) return send(res, 401, {error: 'Session expirée', locked: true})
	const pk = session.privateKey

	if (route === '/api/entries' && method === 'GET') {
		scan()
		return send(res, 200, {entries: serializeEntries(pk), apps: installed.map(({id, name, icon, port, path}) => ({id, name, icon, port, path}))})
	}

	if (route === '/api/entries' && method === 'POST') {
		const body = await readJson(req)
		const appId = typeof body.appId === 'string' && installed.some((a) => a.id === body.appId) ? body.appId : null
		const e = V.newEntry(vault, {appId, source: 'manual'}, cleanPayload(body.data))
		persist()
		return send(res, 201, {id: e.id})
	}

	const m = route.match(/^\/api\/entries\/([0-9a-f-]{36})(\/refresh)?$/)
	if (m) {
		const entry = vault.entries.find((e) => e.id === m[1])
		if (!entry) return send(res, 404, {error: 'Entrée introuvable'})

		if (m[2] && method === 'POST') {
			const app = installed.find((a) => a.id === entry.appId)
			if (!app) return send(res, 400, {error: "Cette app n'est plus installée"})
			const current = V.open(pk, entry.sealed)
			const fresh = U.buildAutoPayload(app, CFG)
			const merged = {
				...current,
				username: current.username || fresh.username,
				password: current.password || fresh.password,
				port: fresh.port,
				path: fresh.path,
				fields: [...(current.fields || []).filter((f) => !/^Clé API/.test(f.label)), ...fresh.fields],
			}
			entry.sealed = V.seal(vault.publicKey, cleanPayload(merged))
			entry.updatedAt = new Date().toISOString()
			persist()
			return send(res, 200, {ok: true})
		}
		if (!m[2] && method === 'PUT') {
			const body = await readJson(req)
			entry.sealed = V.seal(vault.publicKey, cleanPayload(body.data))
			entry.updatedAt = new Date().toISOString()
			persist()
			return send(res, 200, {ok: true})
		}
		if (!m[2] && method === 'DELETE') {
			vault.entries = vault.entries.filter((e) => e.id !== entry.id)
			persist()
			return send(res, 200, {ok: true})
		}
	}

	if (route === '/api/master' && method === 'POST') {
		const {currentPassword, currentUsername, newUsername, newPassword} = await readJson(req)
		if (!V.unlock(vault, str(currentUsername, 100).trim(), str(currentPassword, 1000))) return send(res, 401, {error: 'Identifiants actuels incorrects'})
		if (str(newUsername, 100).trim().length < 2) return send(res, 400, {error: "L'identifiant doit faire au moins 2 caractères"})
		if (str(newPassword, 1000).length < 10) return send(res, 400, {error: 'Le mot de passe doit faire au moins 10 caractères'})
		V.changeMaster(vault, pk, newUsername.trim(), newPassword)
		persist()
		// Close the other sessions
		for (const [t, s] of sessions) if (s !== session) sessions.delete(t)
		return send(res, 200, {ok: true})
	}

	if (route === '/api/scan' && method === 'POST') {
		scan({immediate: true})
		return send(res, 200, {ok: true})
	}

	return send(res, 404, {error: 'Introuvable'})
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, 'http://local')
	try {
		if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url)
		const s = STATIC[url.pathname]
		if (s && req.method === 'GET') {
			const body = fs.readFileSync(path.join(HERE, 'public', s[0]))
			res.writeHead(200, {...SECURITY_HEADERS, 'Content-Type': s[1], 'Cache-Control': 'no-cache'})
			return res.end(body)
		}
		send(res, 404, 'Introuvable', 'text/plain; charset=utf-8')
	} catch (err) {
		console.error('[http]', err)
		if (!res.headersSent) send(res, err.status || 500, {error: err.status ? err.message : 'Erreur interne'})
	}
})

scan()
setInterval(() => {
	try {
		scan()
	} catch (err) {
		console.error('[scan]', err)
	}
}, CFG.scanEveryMs).unref()

server.listen(CFG.port, () => console.log(`La Clé listening on :${CFG.port} (${installed.length} apps detected, vault ${vault ? 'configured' : 'not configured yet'})`))

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => server.close(() => process.exit(0)))
