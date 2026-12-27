# La Clé: password vault for Umbrel

<img src="bumper-la-cle/app/public/icon.svg" width="96" align="right" alt="La Clé logo">

A community app store for [umbrelOS](https://umbrel.com) containing **La Clé**, a vault that gathers the
credentials, passwords and API keys of every app installed on your Umbrel.

## Features

- **Master login**: on first launch you choose your username and password, which are then required every time you open the app.
- **Automatic detection**: each new app installed on Umbrel is added to the vault about 3 minutes after installation, with:
  - its default credentials (`defaultUsername` / `defaultPassword`);
  - the password Umbrel generated for it (`deterministicPassword`);
  - the API keys found in its configuration (`config.xml` for the *arr apps, `settings.json` for Seerr).
- **Your own entries**: add or edit any entry (trackers, SSH, passwords you changed), with a strong password generator.
- **Auto-lock** after 15 minutes of inactivity, and protection against brute-force attempts.

## Security

| Item | Mechanism |
|---|---|
| Entries | Sealed with the vault's **X25519** public key (ephemeral ECDH + HKDF-SHA256 + **AES-256-GCM**) |
| Private key | Encrypted with AES-256-GCM, under a key derived from the master password with **scrypt** (N=2¹⁷) |
| Auto-add | Uses only the public key: the app can *add* entries without ever being able to *read* them while the vault is locked |
| Umbrel access | Umbrel folders are mounted **read-only** |
| Web | Strict CSP, `HttpOnly` + `SameSite=Strict` cookie, CSRF header, no `innerHTML` on data |

Without the master password, `vault.json` is unreadable. **There is no recovery procedure**: if you lose
your master password, you lose the vault.

No external dependencies: Node.js 22 standard library only.

## Installation

In Umbrel: **App Store → ⋯ (top right) → Community App Stores**, add
`https://github.com/Bumper2l6/umbrel-la-cle`, then install **La Clé**.

## Adding an entry from the command line

```sh
sudo docker exec -e LACLE_PASSWORD='...' bumper-la-cle_web_1 \
  node cli.js add --title "My tracker" --username me --url https://example.org --field "Passkey=abcd"
```
The entry is sealed with the public key and shows up in the vault within 30 seconds.

---

# Le Passeur: copy files to a PC on the network

<img src="bumper-le-passeur/app/public/icon.svg" width="96" align="right" alt="Le Passeur logo">

**Le Passeur**, the second app in this store, copies files from your Umbrel storage to another computer, for
example the PC running Plex.

- **Two panes**: tick files or folders in Umbrel's storage on the left, and pick the destination folder on the PC on the right (you can also create a folder there).
- **Background queue**: progress, speed, time remaining, cancel, and history.
- **Safe copies**:
  - Umbrel storage is mounted **read-only**.
  - Each file is written under a temporary name, its size is checked, then it is renamed, so Plex never sees a half-copied file.
  - Before starting, the app checks there is enough free space.
  - It refuses to write to a share that is not mounted.
- **Retry**: restarting a transfer skips the files that were already copied.

### Prerequisites

1. On the PC (Windows), **share** the folder where the files should go (Properties → Sharing). The network must be set to *Private*.
2. In Umbrel, open **Files → Network → Add share**, and enter the PC's address, the share name and your Windows credentials.

Le Passeur uses that share as umbrelOS mounts it, under `~/umbrel/network/<ip>/<share>`. **It stores no password.**

---

# La Vidéothèque: index of the films and series on a PC

<img src="bumper-videotheque/app/public/icon.svg" width="96" align="right" alt="La Vidéothèque logo">

**La Vidéothèque** keeps an inventory of the films and series stored on another computer, read through the network
shares umbrelOS mounts (Files → Network).

- **Films**: title, year, quality (4K/1080p/720p/SD), codec and language (MULTI, VFF, VFQ…) parsed from the file names; search, filters, sorting.
- **Series**: episodes grouped by show and season, with missing and duplicate episodes.
- **Weekly refresh** (adjustable), compared with the previous scan: the *Changements* tab lists what appeared or disappeared.
- **Ménage**: duplicate films, biggest files, low-definition films.
- **Safe**: shares are mounted **read-only**. If the PC is off, the previous index is kept and a new attempt is made every hour; a share that suddenly looks empty cancels the scan instead of wiping the index.

---

# Le Veilleur: umbrelOS health dashboard

<img src="bumper-le-veilleur/app/public/icon.svg" width="96" align="right" alt="Le Veilleur logo">

**Le Veilleur** says in one line whether your Umbrel is fine: system (CPU, memory, temperature, mains/battery), storage
(free space, SMART), every app container, backups and custom timers, network (Internet, DNS, router, PC, shares),
with a 7-day history. Problems that last trigger a Home Assistant phone notification, and a second one when they clear.

It comes in two parts:

1. the **app** (this store) only displays data and stores two settings; it has no access to Docker or the disks;
2. the **collector** `bumper-le-veilleur/collector/veilleur.py` runs **on the host as root** every 5 minutes and writes
   `status.json` / `history.jsonl` into the app's data folder. Install it once:

```sh
sudo cp bumper-le-veilleur/collector/veilleur.py ~/umbrel/custom-hooks/veilleur.py
# in ~/umbrel/custom-hooks/pre-start (before any final "exit 0"):
systemd-run --unit=veilleur --on-calendar="*:0/5" --timer-property=Persistent=false /usr/bin/python3 /home/umbrel/umbrel/custom-hooks/veilleur.py
```

SMART is read once a day through a one-shot privileged container (`veilleur-smartctl`, Alpine + smartmontools, built
locally on first run). Notifications use a Home Assistant long-lived token in `/home/umbrel/.ha-token`.
