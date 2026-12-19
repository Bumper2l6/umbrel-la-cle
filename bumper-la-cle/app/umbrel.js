// La Clé: detects the apps installed on Umbrel and their credentials.
// Everything here is read-only: the app-data folders and the Umbrel seed are mounted :ro.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Minimal parser for the top-level scalar keys of an umbrel-app.yml (enough for what we read).
export function parseManifest(text) {
	const out = {}
	for (const line of text.split('\n')) {
		const m = line.match(/^([A-Za-z][A-Za-z0-9_]*):\s*(.*?)\s*$/)
		if (!m) continue
		let v = m[2]
		if (v === '' || v === '>-' || v === '|' || v === '>') continue
		if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
		else v = v.replace(/\s+#.*$/, '')
		if (v === 'true') v = true
		else if (v === 'false') v = false
		else if (/^\d+$/.test(v)) v = Number(v)
		out[m[1]] = v
	}
	return out
}

export function listInstalledApps(appDataDir, selfId) {
	let dirs = []
	try {
		dirs = fs.readdirSync(appDataDir, {withFileTypes: true}).filter((d) => d.isDirectory()).map((d) => d.name)
	} catch (err) {
		console.error('[umbrel] cannot read app-data:', err.message)
		return []
	}
	const apps = []
	for (const id of dirs) {
		if (id === selfId) continue
		const file = path.join(appDataDir, id, 'umbrel-app.yml')
		try {
			const m = parseManifest(fs.readFileSync(file, 'utf8'))
			apps.push({
				id,
				name: typeof m.name === 'string' ? m.name : id,
				port: typeof m.port === 'number' ? m.port : null,
				path: typeof m.path === 'string' ? m.path : '',
				icon: typeof m.icon === 'string' ? m.icon : `https://getumbrel.github.io/umbrel-apps-gallery/${id}/icon.svg`,
				defaultUsername: m.defaultUsername != null ? String(m.defaultUsername) : '',
				defaultPassword: m.defaultPassword != null ? String(m.defaultPassword) : '',
				deterministicPassword: m.deterministicPassword === true,
			})
		} catch {
			// folder without a manifest (an app being installed or removed): ignore it
		}
	}
	return apps.sort((a, b) => a.name.localeCompare(b.name, 'fr'))
}

// Same formula as umbreld (modules/apps/app.ts, deriveDeterministicPassword).
export function deterministicPassword(seedFile, appId) {
	const seed = fs.readFileSync(seedFile)
	return crypto.createHmac('sha256', seed).update(`app-${appId}-seed-APP_PASSWORD`).digest('hex')
}

// Look for API keys in the app's configuration files (depth-limited).
function findFiles(root, names, maxDepth = 5) {
	const found = []
	const walk = (dir, depth) => {
		if (depth > maxDepth || found.length > 20) return
		let items
		try {
			items = fs.readdirSync(dir, {withFileTypes: true})
		} catch {
			return
		}
		for (const it of items) {
			const full = path.join(dir, it.name)
			if (it.isDirectory()) {
				if (['node_modules', 'cache', 'Cache', 'logs', 'log', 'transcodes', 'metadata', 'MediaCover', 'Backups'].includes(it.name)) continue
				walk(full, depth + 1)
			} else if (names.includes(it.name)) found.push(full)
		}
	}
	walk(root, 0)
	return found
}

export function detectApiKeys(appDataDir, appId) {
	const root = path.join(appDataDir, appId, 'data')
	const keys = new Set()
	for (const file of findFiles(root, ['config.xml', 'settings.json'])) {
		try {
			const st = fs.statSync(file)
			if (st.size > 2 * 1024 * 1024) continue
			const text = fs.readFileSync(file, 'utf8')
			if (file.endsWith('config.xml')) {
				const m = text.match(/<ApiKey>([^<]{16,128})<\/ApiKey>/)
				if (m) keys.add(m[1].trim())
			} else {
				const json = JSON.parse(text)
				const k = json?.main?.apiKey
				if (typeof k === 'string' && k.length >= 16) keys.add(k)
			}
		} catch {
			// unreadable file: ignore it
		}
	}
	return [...keys]
}

// Builds the auto-detected entry for an app.
export function buildAutoPayload(app, {appDataDir, seedFile}) {
	let password = app.defaultPassword
	let passwordSource = app.defaultPassword ? 'par défaut' : ''
	if (app.deterministicPassword) {
		try {
			password = deterministicPassword(seedFile, app.id)
			passwordSource = 'généré par Umbrel'
		} catch (err) {
			console.error(`[umbrel] seed unreadable for ${app.id}:`, err.message)
		}
	}
	const fields = detectApiKeys(appDataDir, app.id).map((value, i, all) => ({label: all.length > 1 ? `Clé API ${i + 1}` : 'Clé API', value, secret: true}))
	const notes = []
	if (passwordSource) notes.push(`Mot de passe ${passwordSource}.`)
	if (!app.defaultUsername && !password) notes.push("Pas d'identifiant fourni par Umbrel : le compte se crée à la première ouverture de l'app. Modifie cette fiche pour l'enregistrer.")
	return {
		title: app.name,
		username: app.defaultUsername,
		password,
		port: app.port,
		path: app.path,
		url: '',
		notes: notes.join(' '),
		fields,
	}
}
