# Deploy the three native Matrix lab peers

The existing guest runs Hono and Fastify in one service and Meteor in another. Each application has a separate Ed25519 signing key and a private HTTPS listener. Only the lab gateway exposes public application routes. The root URLs retain the earlier SuperChat demo.

| Application | Native Matrix name          | Application storage |
| ----------- | --------------------------- | ------------------- |
| Hono        | `hono.native.test:19441`    | SQLite              |
| Fastify     | `fastify.native.test:19442` | MIE ChimeraDB       |
| Meteor      | `meteor.native.test:19443`  | MongoDB             |

All federation endpoints bind to loopback. Each peer trusts the other two endpoints by explicit address, pinned signing key and HTTPS certificate. The host service account can access the three identities. This is one administrative trust boundary for synthetic data. It does not test public DNS discovery or separation between untrusted operating system users.

## Release

Use the [public lab build instructions](../README.md#build-and-operate-the-preview) with a clean, pushed source revision and a new Linux x64 Meteor bundle. The publish script prints one command to run as root on the lab guest. That command fetches the revision-pinned pull script, verifies its SHA-256, downloads the GitHub prerelease and verifies the archive checksum and embedded revision. The guest needs no Git clone or build toolchain. It needs its existing service account, Node runtimes, OpenSSL 3, curl, npm, systemd, gateway, database services and database environment files.

From the extracted, verified release, `bash activate.sh deploy` performs the following operations.

1. Validate the established identity pins or provision them once on a new installation. Reuse the same signing keys across deployments.
2. Update the two application services. Verify three client listeners and check all six partner keys over HTTPS using the installed package.
3. Update the gateway and check its four loopback routes. Stop and disable the former lab Synapse units if installed.
4. Repeat the key checks and run the cross-server chat and reconfirmation exercise on the three application ports with Synapse stopped. If the cutover fails after switching releases, restore the former gateway, service definitions and previously active Synapse units.

Allow time for the applications to prepare sample rooms. A short Manager request timeout does not establish the deployment result. Check the guest log, current release and active services before retrying. The pull script refuses to overwrite an existing release.

## Operations

From the release directory, independently repeat the guest checks with

```sh
runuser -u superchat -- env MATRIX_NATIVE_CONFIG=/etc/superchat-native node examples/public-lab/deploy/ready.mjs
runuser -u superchat -- node examples/public-lab/parity-verify.mjs http://127.0.0.1:{4191,4192,4193}
systemctl is-active superchat-matrix superchat-matrix-meteor superchat-gateway
systemctl is-active superchat-synapse@{hono,fastify,meteor}.service
```

The final command should report three inactive services and a nonzero exit code. On a fresh installation those units may not exist. Repeat the public checks in the lab README after the guest test. Keep private key material, the bridge secret and room links out of receipts and deployment logs.

Hono uses SQLite write-ahead logging with full synchronization on the guest. Back it up using SQLite’s online backup API or a consistent stopped snapshot including the WAL. A copy of the main file alone can omit committed events.

After the first successful startup, the root-owned `/etc/superchat-native/identity-bound` marker requires existing database bindings. An upgrade verifies the pin receipt and refuses a missing or mismatched identity. Follow the [offline restore checks](../../../docs/federation-security.md#verify-a-restored-installation) before restarting after a restore.

Keep a secure backup of `/etc/superchat-native` and the pin receipt `/opt/superchat-matrix/native-pins.sha256` with the application databases. The loopback certificates expire after 365 days. Schedule coordinated renewal of the certificates and a restart of both application services before expiration. Preserve the signing keys and public pins. A damaged or missing configuration requires restoration from backup.

For an explicit rollback, run `bash activate.sh rollback` in the active release directory. The earlier release and its stores remain on disk. Check [format compatibility](#event-storage-upgrades) before switching. A rollback resumes the earlier room histories only for compatible workspaces. Native activity and events on an old Synapse invitation have separate server identities. To continue a previous scenario in the new lab, export it before cutover and import it into a new native workspace. The replay issues new links, event IDs and timestamps. It cannot preserve the original event signatures.

## Startup with existing workspaces

Each application checks for pending deliveries in two workspaces at a time. Idle workspaces skip the two destination workers. A failed read still starts recovery, and a second attempt after 31 seconds covers transactions leased by the previous process. New messages schedule delivery independently of the startup scan.

The Fastify preview uses a six-connection application pool. For the string IDs in its dedicated ChimeraDB collection, it uses a singleton `$in` filter and verifies the returned ID. This reduces JSON comparisons on ChimeraDB 0.1.0. It still scans the collection. The Fastify lab sequences inserts and updates on its shared collection because independent workspaces compete for ChimeraDB’s oplog clock. Reads can proceed in parallel. Writes keep their original version checks across processes. A lost acknowledgement is reported to the caller. On retry, the membership exercise looks up its single room through the creator’s authenticated client before attempting another creation. Per-event records increase the number of rows. Monitor restart time and establish a retention policy for expired workspaces.

## Event storage upgrades

New native workspaces use [per-event records](../../../docs/storage.md#per-event-storage). The synthetic loss exercise overlays all of these records for just one incoming transaction. Earlier workspaces keep their original format. Never migrate a live workspace in place. Back up all rows and all signing material before an upgrade. To retain access to new invitations when rolling back, use a release with the event adapter. A pre-adapter build can serve its original workspaces only. Keep new-format data intact for a compatible build. Do not run old and new writers together.
