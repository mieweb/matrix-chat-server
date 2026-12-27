# Native federation network policy

Only the host can configure a Matrix partner. Use the partner's exact Matrix server name, its independently verified signing key ID and public key, and a single approved HTTPS origin. Protect the configuration with the same controls as your application's routing policy. Keep room names, user IDs and request data out of this configuration.

## Upgrade a private peer

Add `address` to each private peer before starting the new version. A private IP in `baseUrl` alone or a custom CA alone no longer grants access. The [public lab](../examples/public-lab/native/config.mjs) explicitly pins each peer to `127.0.0.1` and checks its certificate and signing key.

```ts
const peer = {
  serverName: 'partner.example.test',
  keyId: 'ed25519:partner',
  publicKey: trustedPartnerKey,
  baseUrl: 'https://matrix.partner.example.test:8448',
  address: '10.14.0.7',
  ca: partnerCA,
}
```

This setting connects directly to one IP without DNS. The certificate must cover `matrix.partner.example.test`, and the signed destination remains `partner.example.test`. If the URL itself has an IP literal, it must match the pin and the certificate must cover that IP. Use an individual IPv4 address or an IPv6 address without brackets or zone ID in `address`. CIDR blocks and wildcard exceptions are unsupported.

## What a connection can reach

- An omitted `baseUrl` uses `https://<serverName>`. Use a lowercase canonical HTTPS origin with an optional port. No credentials, paths beyond the root, queries or fragments are allowed. There is no automatic discovery, SRV lookup, delegation or redirect following.
- Without an address pin, the socket resolves the configured host for each request. Every returned address must pass the public unicast checks. An empty result or any restricted address fails the entire lookup. The socket connects using the checked answers, avoiding a second unchecked resolution. Key fetches and signed requests both enforce this policy.
- Only explicit pins can reach loopback, RFC 1918 IPv4 and IPv6 unique-local addresses. Single-label names and local DNS suffixes also require a pin. Private routes must be approved by the host operator.
- The transport rejects link-local, shared, documentation, multicast, IPv4-mapped IPv6 and other special addresses even when pinned. The public IPv6 profile uses `2000::/3` with further exclusions. Review [the exact ranges](../src/federation/network-policy.ts) against the IANA [IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry/) and [IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry/) registries and [Azure's platform address](https://learn.microsoft.com/en-us/azure/virtual-network/what-is-ip-address-168-63-129-16) when updating deployments.
- TLS certificate and host verification are mandatory with TLS 1.2 or later. An explicitly supplied PEM CA replaces the default trust set for this connection. The client checks the partner's signed key document against its independently provisioned pin before sending a signed request.

Apply an outbound firewall policy for the actual peer addresses and ports. Network-specific translation, routing and infrastructure services can make otherwise public IPs sensitive. Use explicit pins when DNS changes must require review. Keep the host's DNS resolver and CA store under administrative control.

Run `npm run build && node --test test/federation-network-policy.test.mjs` to verify restricted addresses, changing and mixed DNS answers, certificate and name validation, explicit loopback access and refusal to follow redirects. The tests use synthetic DNS answers and a local HTTPS listener.
