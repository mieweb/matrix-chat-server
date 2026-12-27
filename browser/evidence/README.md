# SuperChat launcher verification

On December 27, 2026, the [launcher at `bf792a8`](https://github.com/mieweb/matrix-chat-server/tree/bf792a8cb627e90134764f99b8ed17098ff61f0b) was built with [SuperChat at `20bf36ed`](https://github.com/mieweb/ui/tree/20bf36ed22abf67d224ba0e071805d79fe25aa0e), Node 24.18.0 and OpenSSL 3 on macOS. The test sources and synthetic screenshots are in this review layer. The private tarball for this run had SHA-256 `41a1f39178a801a4939b661d367af965122466679105936aa8abbfdb4dc081c2`.

## Reproduce the checks

Build the UI distribution in the referenced UI checkout. Install its Playwright Chromium browser. From the root of the launcher checkout run the following with the actual absolute path.

```sh
export MIEWEB_UI_PATH=/absolute/path/to/ui
export SUPERCHAT_SAMPLES="$MIEWEB_UI_PATH/examples/superchat-lab/samples.mjs"
npm ci
npm run check
MATRIX_CHAT_EVIDENCE="$(mktemp -d)" sh browser/check.sh
sh test/with-document-dbs.sh
```

The [installer exercise](../check.sh) builds the private tarball and installs it outside both source repositories using a fresh empty npm cache and offline mode. The browser checks use the installed binary. The independent SDK and test drivers stay outside the distribution. Docker is required only for the last command to exercise the library's other database adapters.

| Check | Result |
| --- | --- |
| TypeScript and default suite | Passed with 171 tests and 9 database cases deferred to the next run |
| Database suite | 180 passed with SQLite, ChimeraDB and MongoDB, then 3 packed Fastify cases passed |
| Launcher acceptance | 17 passed, including 5 Chromium exercises |
| Restricted local run | Repeated the two-browser question, edit, bulk confirmation and restart with the installed host denied outbound connections beyond loopback and external page requests blocked. Verified the listener bound only to 127.0.0.1. |

## Inspect the evidence

| Scenario | What to verify |
| --- | --- |
| [Phone layout](review-phone.png) and [history](history.png) | Two people named Alex have distinct accounts. An edited question leaves two replies for the author to reconfirm inline or together. The original and the edit have separate timestamps. |
| [Guest join](guest-invitation.png) | The visitor sees the history warning before joining. The HTTPS browser test pins its disposable certificate. A used link fails for another visitor. |
| [Reconnected room](paired-review.png) and [history after reconfirmation](paired-history.png) | Two launcher processes each kept their own SQLite store. After a split, three replies required review. A later reply stayed current. Both histories contained the same eight application event IDs after single and bulk reconfirmation and again after restart. Neither private note entered the shared room. |
| [OIDC room](oidc-room.png) | A disposable HTTPS issuer served discovery, signing keys and token exchange. The authorization screen was simulated. A second subject joined over HTTPS with a valid room invitation. Logout prevented a pending sync from disclosing a later message. |
| [Matrix SDK](sdk-reconfirmed.png) | The independent Matrix JavaScript SDK received the browser author's reconfirmation with the matching reply and edit IDs. The host supplied a device session. This test makes no claim about automatic discovery or generic Matrix login. |

## Finish the review on two computers

- [ ] Follow the [guest instructions](../../docs/launcher.md#invite-a-browser-on-your-lan) with a real second browser on the LAN. Confirm the default loopback room is unreachable, check certificate trust, redeem once, stop the host and check that the browser can reconnect after restart.
- [ ] Use the [pairing script](../../docs/launcher-pairing.md) on two physical devices with no external network. Compare both fingerprints and event histories. Exercise a network break and confirm the address-change and removal procedures. The current automated evidence covers two independent installations over loopback.
- [ ] Repeat [sign-in and logout](../../docs/launcher-oidc.md) with an approved provider. Verify the callback registrations and session lifetime. A local logout cannot end a provider session.
- [ ] Review the [release decisions](https://github.com/mieweb/matrix-chat-server/issues/28) before redistribution. Keep the pilot limited to synthetic messages.
