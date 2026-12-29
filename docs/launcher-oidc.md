# Sign in to mxchat

Register a **public OpenID Connect client** with your identity provider. Enable the [authorization code flow with S256 PKCE](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.1) and the `openid profile` scopes. Set token endpoint authentication to `none`. The launcher does not take a client secret. Use an issuer whose discovery document, authorization endpoint, token endpoint and signing keys are available over trusted HTTPS.

1. Pick a fixed listener port. Register the exact callback on each origin you intend to serve. For example, register `http://127.0.0.1:3443/api/oidc/callback` for the local browser. For a LAN listener at `https://192.168.1.10:4433`, register `https://192.168.1.10:4433/api/oidc/callback` as well. Use a provider that permits the chosen origins and a certificate trusted by every visiting browser. Avoid wildcard callbacks.
2. Start the installed command with the exact issuer identifier from discovery and the public client ID. Replace both example values. If you already registered a client, keep its original ID when switching to mxchat. Use a fresh profile for a new identity configuration.

   ```sh
   mxchat --oidc https://identity.example/tenant --client-id mxchat --port 3443
   ```

3. Open the displayed URL and sign in. Use the same browser profile for the whole exchange. Visitors must also satisfy the room's invitation policy. Enabling OIDC alone opens no LAN listener and establishes no federation trust.

For [two independent installations](launcher-pairing.md), use the same `--oidc ISSUER --client-id ID` options in place of `--anon` on `mxchat invite` or `mxchat join`. Sign in locally before approving your terminal code. Both people still verify the pairing fingerprint.

## What a login proves

The launcher uses [openid-client](https://github.com/panva/openid-client) with [ID token signature checks](https://github.com/panva/openid-client/blob/main/docs/functions/enableNonRepudiationChecks.md) enabled. It checks the issuer, audience, expiry and nonce. A five-minute transaction binds the callback to its original browser cookie, state and origin. The one-time return to the chat page expires after one minute or at ID token expiry, whichever comes first. If the provider is unavailable or a sign-in times out, restart the sign-in from the room. The launcher never falls back to anonymous registration.

The local account derives from the verified [issuer and subject](https://openid.net/specs/openid-connect-core-1_0.html#ClaimStability). Name changes preserve that account. Matching names grant no access to another person's messages. A remote participant belongs to their own server and does not inherit the local provider's verification.

Provider tokens stay out of Matrix events and invitations. Matrix access and the local browser credential expire by the ID token deadline. Sign out locally to end this device's chat session. The provider's own browser session is separate. The launcher does not subscribe to provider logout or revocation events, so disabling the provider account alone can leave an existing chat session active until its deadline. Use short ID token lifetimes where prompt revocation matters.

## Verify without contacting a real provider

Run `npm run build` and `node --test test/launcher-oidc.test.mjs` after installing dependencies. The tests use a disposable HTTPS issuer for the launcher process and trust its certificate only in that process. Other cases supply synthetic responses to the same OIDC library.

For the phone-sized Chromium exercise, point `MIEWEB_UI_PATH` at the UI checkout with Playwright installed and `MATRIX_CHAT_BINARY` at the installed launcher. Run `node --test browser/verify-oidc.mjs`. Set `MATRIX_CHAT_EVIDENCE` to a local directory for screenshots. The test simulates the provider's authorization screen. The callback, cookie exchange, chat request and sign-out run through the browser.

For a deployment, also sign in through your actual provider from each registered browser origin, try a second account with the same display name, sign out and verify the old chat credential is rejected. Keep authorization codes, cookies, provider responses and invitation URLs out of screenshots and request logs.
