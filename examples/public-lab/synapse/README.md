# Private Matrix federation for the SuperChat lab

Each application has its own [Synapse 1.167.1](https://pypi.org/project/matrix-synapse/1.167.1/) homeserver. Each Synapse process owns a SQLite room database and signing key. The application databases remain separate. A local Matrix application service can register and act as synthetic users in the `@sc_` namespace. It has no administrative role or callback URL. Keep the three application tokens on the trusted guest.

| Application | Independent Matrix server name | Private client port |
| --- | --- | --- |
| Hono | `hono.superchat.test:18441` | 18101 |
| Fastify | `fastify.superchat.test:18442` | 18102 |
| Meteor | `meteor.superchat.test:18443` | 18103 |

All names resolve to loopback. Explicit ports avoid external discovery. Each homeserver uses the other two as its only federation peers, verifies their TLS certificates against the lab CA and fetches their signing keys directly. Synapse handles signed requests, room authorization, state resolution, retry queues and event backfill. Only fictional data belongs in this environment. Keep federation, application-service and admin traffic off the public gateway.

## Reproduce the offline test

Run from the repository root with Node 24 and Docker. The first run downloads Debian, Python and Synapse dependencies. It uses dynamic client ports bound to host loopback and removes its container on exit.

```sh
npm ci
npm run build
bash examples/public-lab/synapse/local.sh --verify
```

The [exercise](verify.mjs) creates accounts on three real homeservers. It checks a local-only room, unauthorized federation requests and application-service privileges. It then stops the Meteor peer while Hono edits a message and Fastify reconfirms a reply. On restart, it compares membership, event IDs, timestamps, contents and SuperChat review status across all peers. It retries the transaction and replays duplicate, reversed history through the projection. This tests out-of-order **client history**, without deliberately reordering signed federation transactions.

For an interactive development cluster, pass a new absolute path in place of `--verify`. Set `MATRIX_HOMESERVERS` to that private file when starting the application. Remove the disposable container with the printed command and delete the credentials file when finished.

## Install on the established lab guest

On Debian 13 with the `superchat` service group, run `bash examples/public-lab/synapse/install.sh` as root from a verified release. It installs Synapse into a private Python environment and restarts the three `superchat-synapse@<engine>` services. The [readiness check](ready.py) verifies all application-service identities and TLS key endpoints. It does not change public routes. Re-run the installer before the one-year leaf certificates expire. It renews certificates with less than 30 days left.

Preserve `/var/lib/superchat-synapse` and `/etc/superchat-synapse.json` outside build artifacts. Stop all three writers before copying the databases. Back up signing keys, the private CA and application-service credentials separately and protect them as secrets. Restore matching keys and data before restarting. Never regenerate a missing signing identity for an existing installation. This lab uses one trust boundary for all three application hosts. It does not implement production secret rotation or a Synapse data purge when a demo link expires.

See [Synapse federation settings](https://element-hq.github.io/synapse/latest/usage/configuration/config_documentation.html#federation_domain_whitelist) and the [Matrix application-service specification](https://spec.matrix.org/v1.20/application-service-api/).
