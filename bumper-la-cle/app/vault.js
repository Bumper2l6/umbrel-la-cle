// La Clé: storage and encryption for the vault.
//
// Encryption model:
//  - Each vault has an X25519 key pair.
//  - The private key is encrypted with AES-256-GCM, under a key derived from
//    the master password with scrypt.
//  - Every entry is sealed with the public key: ephemeral ECDH, HKDF, then
//    AES-256-GCM.
// So entries can be added without the master password (the watcher that
// detects new apps, the CLI), but reading them requires it.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SCRYPT = {N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024}
const HKDF_INFO = Buffer.from('la-cle/v1/entry')

const b64 = (buf) => Buffer.from(buf).toString('base64')
const unb64 = (s) => Buffer.from(s, 'base64')

export function vaultPath(dataDir) {
	return path.join(dataDir, 'vault.json')
}

export function load(dataDir) {
	try {
		return JSON.parse(fs.readFileSync(vaultPath(dataDir), 'utf8'))
	} catch (err) {
		if (err.code === 'ENOENT') return null
		throw err
	}
}

// Atomic write, keeping the previous version as a backup.
export function save(dataDir, vault) {
	const file = vaultPath(dataDir)
	const tmp = `${file}.tmp-${process.pid}`
	fs.writeFileSync(tmp, JSON.stringify(vault, null, 1), {mode: 0o600})
	if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`)
	fs.renameSync(tmp, file)
}

function deriveKey(password, salt, params = SCRYPT) {
	return crypto.scryptSync(password.normalize('NFKC'), salt, 32, params)
}

function aesEncrypt(key, plaintext, aad) {
	const iv = crypto.randomBytes(12)
	const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
	if (aad) cipher.setAAD(aad)
	const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
	return {iv: b64(iv), ct: b64(ct), tag: b64(cipher.getAuthTag())}
}

function aesDecrypt(key, box, aad) {
	const decipher = crypto.createDecipheriv('aes-256-gcm', key, unb64(box.iv))
	if (aad) decipher.setAAD(aad)
	decipher.setAuthTag(unb64(box.tag))
	return Buffer.concat([decipher.update(unb64(box.ct)), decipher.final()])
}

function wrapPrivateKey(privateKey, username, password) {
	const salt = crypto.randomBytes(16)
	const key = deriveKey(password, salt)
	const der = privateKey.export({type: 'pkcs8', format: 'der'})
	return {
		kdf: {name: 'scrypt', salt: b64(salt), N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p},
		// The username is bound as AAD: a wrong username fails just like a wrong password.
		box: aesEncrypt(key, der, Buffer.from(username.normalize('NFKC'))),
	}
}

export function create(username, password) {
	const {publicKey, privateKey} = crypto.generateKeyPairSync('x25519')
	return {
		version: 1,
		createdAt: new Date().toISOString(),
		publicKey: b64(publicKey.export({type: 'spki', format: 'der'})),
		master: wrapPrivateKey(privateKey, username, password),
		entries: [],
		seen: {},
	}
}

// Returns the private key (KeyObject), or null if the credentials are wrong.
export function unlock(vault, username, password) {
	const {kdf, box} = vault.master
	try {
		const key = deriveKey(password, unb64(kdf.salt), {N: kdf.N, r: kdf.r, p: kdf.p, maxmem: SCRYPT.maxmem})
		const der = aesDecrypt(key, box, Buffer.from(username.normalize('NFKC')))
		return crypto.createPrivateKey({key: der, format: 'der', type: 'pkcs8'})
	} catch {
		return null
	}
}

export function changeMaster(vault, privateKey, newUsername, newPassword) {
	vault.master = wrapPrivateKey(privateKey, newUsername, newPassword)
}

export function seal(publicKeyB64, payload) {
	const publicKey = crypto.createPublicKey({key: unb64(publicKeyB64), format: 'der', type: 'spki'})
	const eph = crypto.generateKeyPairSync('x25519')
	const epk = eph.publicKey.export({type: 'spki', format: 'der'})
	const shared = crypto.diffieHellman({privateKey: eph.privateKey, publicKey})
	const key = Buffer.from(crypto.hkdfSync('sha256', shared, epk, HKDF_INFO, 32))
	return {epk: b64(epk), ...aesEncrypt(key, Buffer.from(JSON.stringify(payload)))}
}

export function open(privateKey, sealed) {
	const epk = unb64(sealed.epk)
	const publicKey = crypto.createPublicKey({key: epk, format: 'der', type: 'spki'})
	const shared = crypto.diffieHellman({privateKey, publicKey})
	const key = Buffer.from(crypto.hkdfSync('sha256', shared, epk, HKDF_INFO, 32))
	return JSON.parse(aesDecrypt(key, sealed).toString('utf8'))
}

export function newEntry(vault, {appId = null, source = 'manual'}, payload) {
	const now = new Date().toISOString()
	const entry = {id: crypto.randomUUID(), appId, source, createdAt: now, updatedAt: now, sealed: seal(vault.publicKey, payload)}
	vault.entries.push(entry)
	return entry
}

// Inbox: other processes (the CLI) drop sealed entries in /data/inbox, and the server folds them in.
export function inboxDir(dataDir) {
	return path.join(dataDir, 'inbox')
}

export function writeToInbox(dataDir, vault, meta, payload) {
	const dir = inboxDir(dataDir)
	fs.mkdirSync(dir, {recursive: true, mode: 0o700})
	const item = {appId: meta.appId ?? null, source: meta.source ?? 'manual', createdAt: new Date().toISOString(), sealed: seal(vault.publicKey, payload)}
	const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`
	fs.writeFileSync(path.join(dir, `${name}.tmp`), JSON.stringify(item), {mode: 0o600})
	fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name))
}

export function drainInbox(dataDir, vault) {
	const dir = inboxDir(dataDir)
	let files
	try {
		files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
	} catch {
		return []
	}
	const done = []
	for (const f of files) {
		const full = path.join(dir, f)
		try {
			const item = JSON.parse(fs.readFileSync(full, 'utf8'))
			const now = new Date().toISOString()
			vault.entries.push({id: crypto.randomUUID(), appId: item.appId, source: item.source, createdAt: item.createdAt ?? now, updatedAt: now, sealed: item.sealed})
			done.push(full)
		} catch (err) {
			console.error(`[inbox] unreadable file ${f}:`, err.message)
		}
	}
	return done // the caller deletes them after saving
}
