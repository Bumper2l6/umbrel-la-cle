#!/usr/bin/env node
// La Clé: adds an entry from the command line, without the master password.
// The entry is sealed with the vault's public key and dropped in the inbox, and the server folds it in within 30 s.
//
// Usage (inside the container):
//   node /app/cli.js add --title "YggReborn" --username "moi" --password "..." --url "https://..." --notes "..." \
//        [--field "Passkey=abcd"]...
// Values can also be passed through environment variables (LACLE_PASSWORD, ...) so they don't show up in `ps`.

import * as V from './vault.js'

const DATA = process.env.DATA_DIR || '/data'
const [cmd, ...rest] = process.argv.slice(2)

function parseArgs(argv) {
	const out = {fields: []}
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i]
		if (!k.startsWith('--')) continue
		const v = argv[i + 1] ?? ''
		i++
		if (k === '--field') {
			const eq = v.indexOf('=')
			out.fields.push({label: eq > 0 ? v.slice(0, eq) : 'Champ', value: eq > 0 ? v.slice(eq + 1) : v, secret: true})
		} else out[k.slice(2)] = v
	}
	for (const k of ['title', 'username', 'password', 'url', 'notes']) {
		const env = process.env[`LACLE_${k.toUpperCase()}`]
		if (env && !out[k]) out[k] = env
	}
	return out
}

if (cmd !== 'add') {
	console.error('Usage: node cli.js add --title ... [--username ...] [--password ...] [--url ...] [--notes ...] [--field "Label=value"]')
	process.exit(2)
}

const vault = V.load(DATA)
if (!vault) {
	console.error("The vault isn't configured yet: open La Clé once to choose your master password.")
	process.exit(1)
}
const a = parseArgs(rest)
if (!a.title) {
	console.error('--title is required')
	process.exit(2)
}
V.writeToInbox(DATA, vault, {source: 'manual'}, {
	title: a.title,
	username: a.username || '',
	password: a.password || '',
	url: a.url || '',
	port: null,
	path: '',
	notes: a.notes || '',
	fields: a.fields,
})
console.log(`OK: "${a.title}" sealed and dropped in the inbox.`)
