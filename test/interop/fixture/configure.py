"""Create private Synapse peers without replacing any existing Matrix identities."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

ROOT = Path('/var/lib/superchat-synapse')
ENGINES = ['hono', 'fastify', 'meteor']
DOCKER = sys.argv[1:] == ['--docker-test'] and Path('/.dockerenv').exists()
NAMES = {engine: f'{engine}.superchat.test:{18441 + i}' for i, engine in enumerate(ENGINES)}
os.umask(0o077)
ROOT.mkdir(exist_ok=True)
ROOT.chmod(0o711)
os.chdir(ROOT)


def write(path, data):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, indent=2) + '\n')
    os.replace(tmp, path)


def openssl(*args):
    subprocess.run(['openssl', *map(str, args)], check=True, stderr=subprocess.DEVNULL)


def local_domain(domain):
    hosts = Path('/etc/hosts')
    entries = [line.split('#')[0].split() for line in hosts.read_text().splitlines()]
    found = {entry[0] for entry in entries if domain in entry[1:]}
    if not found:
        with hosts.open('a') as stream:
            stream.write(f'\n127.0.0.1 {domain} # SuperChat private Synapse\n')
    elif found != {'127.0.0.1'}:
        sys.exit(f'Expected a loopback mapping for {domain}')


ca = ROOT / 'ca.pem'
if not ca.exists():
    if any((ROOT / e).exists() for e in ENGINES):
        sys.exit('Missing private CA. Restore the lab backup.')
    openssl('req', '-new', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '3650',
            '-subj', '/CN=SuperChat isolated lab', '-addext', 'basicConstraints=critical,CA:true',
            '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
            '-keyout', 'ca.key', '-out', ca)
    ca.chmod(0o644)

rate = {'per_second': 20, 'burst_count': 100}
credentials = {}
for i, (engine, name) in enumerate(NAMES.items()):
    domain, port = name.split(':')
    local_domain(domain)
    user = 'sc-' + engine
    folder = ROOT / engine
    folder.mkdir(exist_ok=True)
    data = folder / 'data'
    data.mkdir(exist_ok=True)
    shutil.chown(data, user, user)
    client_port = 18101 + i
    key = folder / 'tls.key'
    cert = folder / 'tls.pem'
    signing = folder / 'signing.key'
    service = folder / 'appservice.yaml'
    if (data / 'homeserver.db').exists() and not (signing.exists() and service.exists()):
        sys.exit(f'Missing identity for {engine}. Restore signing and application service keys.')
    if not cert.exists() or subprocess.call(
        ['openssl', 'x509', '-in', cert, '-checkend', '2592000', '-noout'],
        stdout=subprocess.DEVNULL,
    ):
        openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + domain,
                '-addext', 'subjectAltName=DNS:' + domain,
                '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment',
                '-addext', 'extendedKeyUsage=serverAuth', '-keyout', key, '-out', folder / 'tls.csr')
        openssl('x509', '-req', '-in', folder / 'tls.csr', '-copy_extensions', 'copy',
                '-CA', ca, '-CAkey', 'ca.key', '-CAcreateserial', '-days', '365', '-out', cert)

    if service.exists():
        registration = json.loads(service.read_text())
    else:
        registration = {
            'id': 'superchat-' + engine, 'sender_localpart': 'sc_lab',
            'url': None, 'rate_limited': False, 'as_token': secrets.token_urlsafe(48),
            'hs_token': secrets.token_urlsafe(48),
            'namespaces': {'users': [{'exclusive': True, 'regex': '^@sc_.*'}],
                           'aliases': [], 'rooms': []},
        }
        write(service, registration)
    config = {
        'server_name': name, 'report_stats': False, 'enable_registration': False,
        'allow_guest_access': False, 'enable_media_repo': False, 'url_preview_enabled': False,
        'presence': {'enabled': False}, 'trusted_key_servers': [],
        'federation_domain_whitelist': [p for p in NAMES.values() if p != name],
        'federation_verify_certificates': True, 'federation_custom_ca_list': [str(ca)],
        'ip_range_blacklist': ['0.0.0.0/0', '::/0'], 'ip_range_whitelist': ['127.0.0.1/32'],
        'tls_certificate_path': str(cert), 'tls_private_key_path': str(key),
        'signing_key_path': str(signing),
        'pid_file': str(data / 'synapse.pid'), 'media_store_path': str(data / 'media'),
        'database': {'name': 'sqlite3', 'args': {'database': str(data / 'homeserver.db')}},
        'app_service_config_files': [str(service)],
        'listeners': [
            {'port': client_port, 'bind_addresses': ['0.0.0.0' if DOCKER else '127.0.0.1'],
             'type': 'http', 'tls': False, 'resources': [{'names': ['client']}]},
            {'port': int(port), 'bind_addresses': ['127.0.0.1'], 'type': 'http',
             'tls': True, 'resources': [{'names': ['federation', 'keys']}]},
        ],
        'rc_invites': {'per_room': rate, 'per_user': rate, 'per_issuer': rate},
        'rc_joins': {'local': rate, 'remote': rate}, 'rc_joins_per_room': rate,
        'rc_message': rate, 'rc_room_creation': rate, 'rc_registration': rate,
        'rc_federation': {'window_size': 1000, 'sleep_limit': 100, 'sleep_delay': 100,
                          'reject_limit': 150, 'concurrent': 12},
        'federation': {'destination_min_retry_interval': '2s',
                       'destination_max_retry_interval': '30s', 'client_timeout': '10s'},
    }
    write(folder / 'homeserver.yaml', config)
    if not signing.exists():
        subprocess.run([sys.executable, '-m', 'synapse.app.homeserver', '-c',
                        'homeserver.yaml', '--generate-missing-configs'], cwd=folder, check=True)
    for file in [folder, key, cert, service, signing, folder / 'homeserver.yaml']:
        shutil.chown(file, 'root', user)
        file.chmod(0o750 if file == folder else 0o640)
    credentials[engine] = {
        'serverName': name, 'baseUrl': f'http://127.0.0.1:{client_port}',
        'asToken': registration['as_token'],
    }

target = Path('/etc/superchat-synapse.json')
write(target, credentials)
shutil.chown(target, 'root', 'superchat')
target.chmod(0o640)
