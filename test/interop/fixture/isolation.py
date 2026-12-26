"""Send test requests from a fourth, untrusted local signing identity."""
import json
from pathlib import Path
import sys
from urllib.parse import quote

import requests
from signedjson.key import generate_signing_key
from signedjson.sign import sign_json

if not Path('/.dockerenv').exists():
    sys.exit('Run this check only inside the disposable cluster.')
origin = 'outside.superchat.test:18444'
target = 'hono.superchat.test:18441'
room, event = map(lambda value: quote(value, safe=''), sys.argv[1:])
user = quote('@outside:' + origin, safe='')
key = generate_signing_key('probe')
session = requests.Session()
session.trust_env = False
session.verify = '/var/lib/superchat-synapse/ca.pem'
peers = json.loads(Path('/etc/superchat-synapse.json').read_text())
for peer in peers.values():
    headers = {'Authorization': 'Bearer ' + peer['asToken']}
    for path in ['/_synapse/admin/v2/users',
                 '/_matrix/client/v3/account/whoami?user_id=@outsider:' + peer['serverName']]:
        response = session.get(peer['baseUrl'] + path, headers=headers, timeout=5, allow_redirects=False)
        assert response.status_code == 403
print('Application services cannot use admin endpoints or impersonate users outside the namespace.')
for path in [f'make_join/{room}/{user}?ver=11', f'event/{event}']:
    uri = '/_matrix/federation/v1/' + path
    url = f'https://{target}{uri}'
    unsigned = session.get(url, timeout=5, allow_redirects=False)
    assert unsigned.status_code == 401
    request = {'method': 'GET', 'uri': uri, 'origin': origin, 'destination': target}
    signature = sign_json(request, origin, key)['signatures'][origin]['ed25519:probe']
    auth = f'X-Matrix origin="{origin}",destination="{target}",key="ed25519:probe",sig="{signature}"'
    denied = session.get(url, headers={'Authorization': auth}, timeout=5, allow_redirects=False)
    assert denied.status_code == 403 and denied.json()['errcode'] == 'M_FORBIDDEN'
print('Unsigned and unapproved federation requests cannot join or retrieve an event.')
