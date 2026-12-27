#!/usr/bin/env python3
"""Le Veilleur — collecteur de santé umbrelOS.

Lancé en root toutes les 5 minutes par un timer systemd (custom-hooks/pre-start).
Écrit status.json + history.jsonl dans le dossier de données de l'app « Le Veilleur »,
et envoie une notification Home Assistant quand un problème apparaît ou disparaît.
Python standard uniquement.
"""
import json, os, socket, subprocess, sys, time, threading, urllib.request, glob, re

UMBREL = '/home/umbrel/umbrel'
APP_DATA = f'{UMBREL}/app-data/bumper-le-veilleur/data'
STATE_DIR = '/home/umbrel/.veilleur'
HA_TOKEN_FILE = '/home/umbrel/.ha-token'
HA_URL = 'http://127.0.0.1:8123'
HA_NOTIFY = 'notify/mobile_app_pixel_9_pro'
BACKUP_OK_FILE = f'{UMBREL}/custom-hooks/backup-2jours.last-success'
BACKUP_LOG = f'{UMBREL}/custom-hooks/backup-2jours.log'
SMART_IMAGE = 'veilleur-smartctl:1'
HISTORY_DAYS = 7
OWNER = 1000

DEFAULTS = {
    'ignoredContainers': ['murmur_hermes_1'],
    'disk': {'warn': 85, 'crit': 95},
    'temp': {'warn': 85, 'crit': 95},
    'backupHours': {'warn': 80, 'crit': 120},
    'pcGeneral': '192.168.0.100',
    'router': '192.168.0.2',
    'notify': True,
}

def sh(cmd, timeout=30):
    try:
        r = subprocess.run(cmd, shell=isinstance(cmd, str), capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout.strip(), r.stderr.strip()
    except Exception as e:  # noqa: BLE001
        return 1, '', str(e)

def read(path, default=None):
    try:
        with open(path) as f:
            return f.read().strip()
    except Exception:  # noqa: BLE001
        return default

def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return default

def write_json(path, data, owner=OWNER):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(data, f, ensure_ascii=False)
    os.chmod(tmp, 0o644)
    try:
        os.chown(tmp, owner, owner)
    except Exception:  # noqa: BLE001
        pass
    os.replace(tmp, path)

def with_timeout(fn, seconds, default=None):
    out = {'v': default}
    def run():
        try:
            out['v'] = fn()
        except Exception:  # noqa: BLE001
            out['v'] = default
    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(seconds)
    return out['v']

def can_connect(host, port, timeout=3):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False

# ------------------------------------------------------------------ system

def cpu_percent():
    def snap():
        f = read('/proc/stat', '').split('\n')[0].split()[1:]
        v = list(map(int, f))
        idle = v[3] + (v[4] if len(v) > 4 else 0)
        return idle, sum(v)
    i1, t1 = snap()
    time.sleep(1)
    i2, t2 = snap()
    return round(100 * (1 - (i2 - i1) / max(1, t2 - t1)), 1)

def temps():
    out = []
    for h in glob.glob('/sys/class/hwmon/hwmon*'):
        name = read(f'{h}/name', '?')
        for inp in sorted(glob.glob(f'{h}/temp*_input')):
            v = read(inp)
            if not v or not v.lstrip('-').isdigit():
                continue
            c = int(v) / 1000
            if c <= 0 or c > 150:
                continue
            label = read(inp.replace('_input', '_label'), '') or name
            out.append({'sensor': name, 'label': label, 'c': round(c, 1)})
    return out

def system():
    mem = {}
    for line in read('/proc/meminfo', '').split('\n'):
        k, _, v = line.partition(':')
        if v.strip():
            mem[k] = int(v.split()[0]) * 1024
    load = read('/proc/loadavg', '0 0 0').split()[:3]
    pkg = load_json('/opt/umbreld/package.json', {})
    bat = None
    if os.path.isdir('/sys/class/power_supply/BAT0'):
        bat = {'capacity': int(read('/sys/class/power_supply/BAT0/capacity', '0') or 0),
               'status': read('/sys/class/power_supply/BAT0/status', '')}
    ac = None
    for p in glob.glob('/sys/class/power_supply/*/online'):
        if 'BAT' not in p:
            ac = read(p) == '1'
    t = temps()
    return {
        'hostname': socket.gethostname(),
        'os': pkg.get('versionName') or 'umbrelOS',
        'kernel': os.uname().release,
        'uptime': int(float(read('/proc/uptime', '0 0').split()[0])),
        'cores': os.cpu_count(),
        'cpu': cpu_percent(),
        'load': [float(x) for x in load],
        'mem': {'total': mem.get('MemTotal', 0), 'available': mem.get('MemAvailable', 0)},
        'swap': {'total': mem.get('SwapTotal', 0), 'free': mem.get('SwapFree', 0)},
        'temps': t,
        'tempMax': max([x['c'] for x in t if x['sensor'] in ('coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'acpitz')] or [x['c'] for x in t if x['sensor'] != 'BAT0'] or [0]),
        'battery': bat,
        'ac': ac,
    }

# ------------------------------------------------------------------ storage

def disks(state):
    out = {'volumes': [], 'smart': state.get('smart')}
    for label, path in (('Données Umbrel', UMBREL),):
        try:
            s = os.statvfs(path)
            total = s.f_blocks * s.f_frsize
            free = s.f_bavail * s.f_frsize
            out['volumes'].append({'label': label, 'path': path, 'total': total, 'free': free,
                                   'pct': round(100 * (total - free) / total, 1) if total else 0})
        except OSError:
            pass
    # SMART: once a day (one-shot privileged container, smartmontools on Alpine)
    smart = state.get('smart') or {}
    if time.time() - smart.get('at', 0) > 86400:
        rc, _, _ = sh(['docker', 'image', 'inspect', SMART_IMAGE], 20)
        if rc != 0:
            sh(f"printf 'FROM alpine:3.22\\nRUN apk add --no-cache smartmontools\\n' | docker build -q -t {SMART_IMAGE} -", 300)
        devs = []
        rc, lsblk, _ = sh(['lsblk', '-dnpo', 'NAME,TYPE,TRAN'], 10)
        for line in lsblk.split('\n'):
            f = line.split()
            if len(f) >= 2 and f[1] == 'disk' and not f[0].startswith(('/dev/zram', '/dev/loop')):
                devs.append(f[0])
        results = []
        for d in devs:
            rc, js, err = sh(['docker', 'run', '--rm', '--privileged', SMART_IMAGE, 'smartctl', '-j', '-a', d], 120)
            try:
                j = json.loads(js)
            except Exception:  # noqa: BLE001
                results.append({'device': d, 'error': (err or 'lecture SMART impossible')[:200]})
                continue
            attrs = {a['id']: a.get('raw', {}).get('value') for a in j.get('ata_smart_attributes', {}).get('table', [])}
            nv = j.get('nvme_smart_health_information_log', {})
            results.append({
                'device': d,
                'model': j.get('model_name') or j.get('model_family') or '?',
                'passed': j.get('smart_status', {}).get('passed'),
                'hours': j.get('power_on_time', {}).get('hours'),
                'temp': j.get('temperature', {}).get('current'),
                'reallocated': attrs.get(5), 'pending': attrs.get(197), 'uncorrectable': attrs.get(198),
                'wear': nv.get('percentage_used') if nv else (100 - attrs[231] if 231 in attrs and attrs[231] is not None and attrs[231] <= 100 else None),
                'mediaErrors': nv.get('media_errors') if nv else None,
            })
        smart = {'at': int(time.time()), 'disks': results}
        state['smart'] = smart
    out['smart'] = smart
    return out

# ------------------------------------------------------------------ docker / apps

def containers(cfg):
    fmt = '{{.Name}}|{{.State.Status}}|{{.State.ExitCode}}|{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.StartedAt}}|{{index .Config.Labels "com.docker.compose.project"}}'
    rc, ids, _ = sh(['docker', 'ps', '-aq'], 20)
    if rc != 0:
        return None
    rc, out, _ = sh(['docker', 'inspect', '--format', fmt] + ids.split(), 30)
    res = []
    for line in out.split('\n'):
        f = line.split('|')
        if len(f) < 7:
            continue
        name = f[0].lstrip('/')
        res.append({'name': name, 'state': f[1], 'exit': int(f[2] or 0), 'restarts': int(f[3] or 0),
                    'health': f[4] or None, 'started': f[5], 'app': f[6] or name.split('_')[0],
                    'ignored': name in cfg['ignoredContainers']})
    return sorted(res, key=lambda c: (c['app'], c['name']))

def installed_apps():
    txt = read(f'{UMBREL}/umbrel.yaml', '')
    m = re.search(r'^apps:\n((?:\s+- .+\n?)+)', txt, re.M)
    return [x.strip()[2:] for x in m.group(1).split('\n') if x.strip()] if m else []

# ------------------------------------------------------------------ tasks

def unit_info(unit):
    rc, out, _ = sh(['systemctl', 'show', unit, '-p', 'ActiveState,Result,ExecMainStatus,LastTriggerUSec,NextElapseUSecRealtime,Description'], 10)
    d = dict(l.split('=', 1) for l in out.split('\n') if '=' in l)
    return d

def tasks():
    rc, failed, _ = sh(['systemctl', '--failed', '--no-legend', '--plain'], 10)
    failed_units = [l.split()[0] for l in failed.split('\n') if l.strip()]
    timers = []
    for name, label in (('backup-2jours', 'Sauvegarde tous les 2 jours'), ('k2-alerte', 'Alerte promo K2 Pro'), ('veilleur', 'Le Veilleur (ce collecteur)')):
        t = unit_info(f'{name}.timer')
        s = unit_info(f'{name}.service')
        timers.append({'name': name, 'label': label, 'active': t.get('ActiveState') == 'active',
                       'last': t.get('LastTriggerUSec') or None, 'next': t.get('NextElapseUSecRealtime') or None,
                       'result': s.get('Result'), 'exit': s.get('ExecMainStatus')})
    ok = read(BACKUP_OK_FILE)
    log = (read(BACKUP_LOG, '') or '').split('\n')
    backup = {'lastSuccess': int(ok) if ok and ok.isdigit() else None, 'log': [l for l in log if l.strip()][-4:]}
    rc, oom, _ = sh("journalctl -k --since '-24h' --no-pager | grep -ci 'out of memory'", 20)
    return {'failed': failed_units, 'timers': timers, 'backup': backup, 'oom24h': int(oom or 0) if oom.isdigit() else 0}

# ------------------------------------------------------------------ network

def network(cfg):
    pc = cfg['pcGeneral']
    shares = []
    for line in (read('/proc/self/mountinfo', '') or '').split('\n'):
        f = line.split(' ')
        if len(f) < 10 or '-' not in f:
            continue
        mp = re.sub(r'\\(\d{3})', lambda m: chr(int(m.group(1), 8)), f[4])
        fstype = f[f.index('-') + 1]
        if fstype == 'cifs' and mp.startswith(f'{UMBREL}/network/'):
            ok = with_timeout(lambda mp=mp: os.statvfs(mp) is not None, 8, False)
            shares.append({'path': mp[len(UMBREL) + 9:], 'ok': bool(ok)})
    dns = with_timeout(lambda: socket.gethostbyname('github.com'), 5, None)
    return {
        'internet': can_connect('1.1.1.1', 443) or can_connect('8.8.8.8', 53),
        'dns': bool(dns),
        'router': can_connect(cfg['router'], 80),
        'pc': can_connect(pc, 445),
        'pcAddress': pc,
        'shares': shares,
    }

# ------------------------------------------------------------------ problems

def problems(cfg, st, prev_restarts):
    P = []
    def add(key, level, title, detail='', delay=10):
        P.append({'key': key, 'level': level, 'title': title, 'detail': detail, 'delay': delay})
    sysi = st['system']
    for v in st['disks']['volumes']:
        if v['pct'] >= cfg['disk']['crit']:
            add('disk:' + v['path'], 'crit', f"Disque presque plein ({v['pct']:.0f} %)", v['label'], 0)
        elif v['pct'] >= cfg['disk']['warn']:
            add('disk:' + v['path'], 'warn', f"Disque bien rempli ({v['pct']:.0f} %)", v['label'], 0)
    for d in (st['disks'].get('smart') or {}).get('disks', []):
        if d.get('passed') is False:
            add('smart:' + d['device'], 'crit', f"SMART en échec : {d.get('model')}", 'Le disque annonce une panne : sauvegarde et remplacement urgents', 0)
        for k, label in (('reallocated', 'secteurs réalloués'), ('pending', 'secteurs en attente'), ('uncorrectable', 'secteurs illisibles'), ('mediaErrors', 'erreurs de support')):
            if (d.get(k) or 0) > 0:
                add(f'smart:{d["device"]}:{k}', 'warn', f"{d.get('model')} : {d[k]} {label}", 'Signe d’usure du disque, à surveiller', 0)
        if d.get('wear') is not None and d['wear'] >= 90:
            add('smart:' + d['device'] + ':wear', 'warn', f"SSD usé à {d['wear']} %", d.get('model', ''), 0)
    if sysi['tempMax'] >= cfg['temp']['crit']:
        add('temp', 'crit', f"Processeur brûlant ({sysi['tempMax']:.0f} °C)", 'Vérifie la ventilation', 5)
    elif sysi['tempMax'] >= cfg['temp']['warn']:
        add('temp', 'warn', f"Processeur chaud ({sysi['tempMax']:.0f} °C)", '', 15)
    if sysi['mem']['total'] and sysi['mem']['available'] / sysi['mem']['total'] < 0.07:
        add('mem', 'warn', 'Mémoire presque saturée', f"{sysi['mem']['available'] // 2**20} Mo disponibles", 15)
    if sysi['load'][2] > (sysi['cores'] or 1) * 2:
        add('load', 'warn', f"Processeur surchargé (charge {sysi['load'][2]:.1f})", '', 30)
    if sysi['ac'] is False:
        bat = sysi['battery'] or {}
        add('power', 'crit', 'Coupure de courant ? Umbrel tourne sur batterie', f"Batterie à {bat.get('capacity', '?')} %", 0)
    if st['tasks']['oom24h']:
        add('oom', 'warn', f"Mémoire épuisée {st['tasks']['oom24h']} fois en 24 h", 'Linux a dû arrêter des processus', 0)
    for u in st['tasks']['failed']:
        add('unit:' + u, 'warn', f'Service système en échec : {u}', '', 10)
    for t in st['tasks']['timers']:
        if not t['active'] and t['name'] != 'veilleur':
            add('timer:' + t['name'], 'warn', f"Tâche planifiée arrêtée : {t['label']}", 'Elle ne se relancera pas toute seule', 10)
    b = st['tasks']['backup']
    if b['lastSuccess']:
        age = (time.time() - b['lastSuccess']) / 3600
        if age >= cfg['backupHours']['crit']:
            add('backup', 'crit', f"Aucune sauvegarde réussie depuis {age / 24:.0f} jours", (b['log'] or [''])[-1], 0)
        elif age >= cfg['backupHours']['warn']:
            add('backup', 'warn', f"Dernière sauvegarde réussie il y a {age:.0f} h", (b['log'] or [''])[-1], 0)
    if st['containers'] is None:
        add('docker', 'crit', 'Docker ne répond pas', 'Les applications sont peut-être toutes arrêtées', 5)
    else:
        for c in st['containers']:
            if c['ignored']:
                continue
            if c['state'] == 'restarting':
                add('ctr:' + c['name'], 'warn', f"{c['app']} redémarre en boucle", c['name'], 5)
            elif c['state'] == 'running' and c['health'] == 'unhealthy':
                add('ctr:' + c['name'], 'warn', f"{c['app']} est en mauvaise santé", c['name'], 15)
            elif c['state'] in ('exited', 'dead') and c['exit'] not in (0,):
                add('ctr:' + c['name'], 'warn', f"{c['app']} est arrêté sur une erreur (code {c['exit']})", c['name'], 10)
            before = prev_restarts.get(c['name'])
            if before is not None and c['restarts'] > before and c['state'] == 'running':
                add('restart:' + c['name'], 'warn', f"{c['app']} a planté puis redémarré", c['name'], 0)
    n = st['network']
    if not n['internet']:
        add('internet', 'crit', 'Pas d’accès à Internet', '', 10)
    elif not n['dns']:
        add('dns', 'warn', 'Résolution DNS en panne', '', 10)
    if not n['router']:
        add('router', 'warn', f"Routeur {cfg['router']} injoignable", '', 10)
    if not n['pc']:
        add('pc', 'warn', f"PC-GENERAL ({n['pcAddress']}) injoignable", 'Le Passeur et La Vidéothèque attendront qu’il revienne', 120)
    for s in n['shares']:
        if not s['ok']:
            add('share:' + s['path'], 'warn', f"Partage réseau bloqué : {s['path']}", '', 60)
    return P

# ------------------------------------------------------------------ notifications

def notify(title, message):
    token = read(HA_TOKEN_FILE)
    if not token:
        return False
    body = json.dumps({'title': title, 'message': message, 'data': {'tag': 'veilleur', 'group': 'veilleur'}}).encode()
    req = urllib.request.Request(f'{HA_URL}/api/services/{HA_NOTIFY}', data=body, method='POST',
                                 headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
    try:
        urllib.request.urlopen(req, timeout=10).read()
        return True
    except Exception as e:  # noqa: BLE001
        print('notification impossible:', e, file=sys.stderr)
        return False

def track(cfg, state, probs, now):
    known = state.get('problems', {})
    cur = {}
    to_send = []
    for p in probs:
        k = p['key']
        o = known.get(k, {})
        since = o.get('since', now)
        notified = o.get('notified', 0)
        rec = {**p, 'since': since, 'notified': notified}
        due = now - since >= p['delay'] * 60
        renotify = p['level'] == 'crit' and notified and now - notified > 86400
        if cfg.get('notify', True) and due and (not notified or renotify or (o.get('level') == 'warn' and p['level'] == 'crit')):
            to_send.append(rec)
            rec['notified'] = now
        cur[k] = rec
    resolved = [o for k, o in known.items() if k not in cur and o.get('notified')]
    if to_send:
        icon = '🔴' if any(p['level'] == 'crit' for p in to_send) else '🟠'
        notify(f"{icon} Umbrel : {to_send[0]['title']}" if len(to_send) == 1 else f"{icon} Umbrel : {len(to_send)} problèmes",
               '\n'.join(f"• {p['title']}" + (f" ({p['detail']})" if p['detail'] else '') for p in to_send))
    if resolved and cfg.get('notify', True):
        notify('✅ Umbrel : c’est réglé', '\n'.join(f"• {o['title']}" for o in resolved))
    state['problems'] = cur
    return list(cur.values())

# ------------------------------------------------------------------ main

def main():
    os.makedirs(STATE_DIR, exist_ok=True)
    out_dir = APP_DATA if os.path.isdir(APP_DATA) else STATE_DIR
    cfg = {**DEFAULTS, **load_json(f'{APP_DATA}/config.json', {})}
    state = load_json(f'{STATE_DIR}/state.json', {})
    now = int(time.time())
    st = {'at': now, 'collectorVersion': 1}
    st['system'] = system()
    st['disks'] = disks(state)
    st['containers'] = containers(cfg)
    st['apps'] = installed_apps()
    st['tasks'] = tasks()
    st['network'] = network(cfg)
    prev_restarts = state.get('restarts', {})
    probs = problems(cfg, st, prev_restarts)
    st['problems'] = track(cfg, state, probs, now)
    st['level'] = 'crit' if any(p['level'] == 'crit' for p in st['problems']) else 'warn' if st['problems'] else 'ok'
    st['config'] = cfg
    if st['containers'] is not None:
        state['restarts'] = {c['name']: c['restarts'] for c in st['containers']}
    write_json(f'{STATE_DIR}/state.json', state, owner=0)
    write_json(f'{out_dir}/status.json', st)
    # compact history sample
    s = st['system']
    sample = {'t': now, 'cpu': s['cpu'], 'load': s['load'][0], 'mem': round(100 * (1 - s['mem']['available'] / max(1, s['mem']['total'])), 1),
              'temp': s['tempMax'], 'disk': (st['disks']['volumes'] or [{}])[0].get('pct'), 'lvl': st['level']}
    hist = f'{out_dir}/history.jsonl'
    cutoff = now - HISTORY_DAYS * 86400
    lines = []
    try:
        with open(hist) as f:
            lines = [l for l in f if l.strip() and json.loads(l).get('t', 0) >= cutoff]
    except Exception:  # noqa: BLE001
        pass
    lines.append(json.dumps(sample) + '\n')
    tmp = hist + '.tmp'
    with open(tmp, 'w') as f:
        f.writelines(lines)
    os.chmod(tmp, 0o644)
    try:
        os.chown(tmp, OWNER, OWNER)
    except Exception:  # noqa: BLE001
        pass
    os.replace(tmp, hist)
    print(f"Le Veilleur : {st['level']}, {len(st['problems'])} problème(s)")

if __name__ == '__main__':
    main()
