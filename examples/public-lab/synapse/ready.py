"""Check client identity and privately trusted federation TLS without logging credentials."""
import json
from pathlib import Path
import time

import requests

session = requests.Session()
session.trust_env = False
for peer, config in json.loads(Path('/etc/superchat-synapse.json').read_text()).items():
    name = config['serverName']
    for attempt in range(60):
        try:
            who = session.get(
                config['baseUrl'] + '/_matrix/client/v3/account/whoami',
                headers={'Authorization': 'Bearer ' + config['asToken']},
                timeout=3, allow_redirects=False,
            )
            keys = session.get(
                f'https://{name}/_matrix/key/v2/server', timeout=3,
                verify='/var/lib/superchat-synapse/ca.pem', allow_redirects=False,
            )
            if (who.json().get('user_id') == f'@sc_lab:{name}' and
                    keys.json().get('server_name') == name):
                print(peer, 'client identity and federation TLS verified')
                break
        except requests.RequestException:
            pass
        time.sleep(1)
    else:
        raise SystemExit(peer + ' did not become ready')
