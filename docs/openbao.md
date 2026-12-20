# Loading secrets from self-hosted OpenBao

The app reads one environment contract (`.env.schema`) regardless of where Varlock resolves values. By default, values come from the private `.env.local`. A machine can opt into OpenBao instead, using the pinned [Varlock Vault/OpenBao plugin](https://varlock.dev/plugins/hashicorp-vault/) (`@varlock/hashicorp-vault-plugin`, exact version in `package.json`/`bun.lock`).

OpenBao provisioning, private addresses and identity credentials belong to the homelab project and are deliberately absent here. This repository never provisions infrastructure. OpenBao replaced Infisical in December 2026.

## Scope

| Item        | Value                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| Mount       | `secret` (KV v2)                                                                                       |
| Path        | `wow-forever-guild-report/prod/runtime` (fixed in `.env.schema`)                                       |
| Keys        | `BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SPREADSHEET_ID` |
| Stays local | `DISCORD_MAP_FILE` and the mapping, roster config, exports                                             |

Each key is its own entry holding one `value` field. `GOOGLE_SERVICE_ACCOUNT_JSON` is the service-account key as compact one-line JSON. It takes precedence over `GOOGLE_SERVICE_ACCOUNT_FILE`, so no key file needs to exist on disk.

The app only reads. A read-only AppRole limited to this path is preferred. The current machine uses its existing homelab machine identity, which can reach more than this path.

## Opting in on a machine

The plugin is initialized in `.env.schema` but stays inactive while the bootstrap values are empty, so CI, `just demo` and offline exports never contact OpenBao. To opt in, set the bootstrap values in the private `.env.local` and switch each key to the resolver:

```dotenv
OPENBAO_URL=https://<trusted-tailnet-host>:<port>
OPENBAO_ROLE_ID=exec(`jq -r .role_id <private credential file>`)
OPENBAO_SECRET_ID=exec(`jq -r .secret_id <private credential file>`)

BLIZZARD_CLIENT_ID=vaultSecret("BLIZZARD_CLIENT_ID#value")
BLIZZARD_CLIENT_SECRET=vaultSecret("BLIZZARD_CLIENT_SECRET#value")
GOOGLE_SERVICE_ACCOUNT_JSON=vaultSecret("GOOGLE_SERVICE_ACCOUNT_JSON#value")
GOOGLE_SPREADSHEET_ID=vaultSecret("GOOGLE_SPREADSHEET_ID#value")
GOOGLE_SERVICE_ACCOUNT_FILE=
```

Reading the identity from its private file avoids a second copy and follows a rotation. `OPENBAO_*` items are `@internal`: Varlock uses them to authenticate but does not pass them to the app process. Keep `.env.local` at mode 0600.

Then run `just env-check` (values stay redacted) and `just refresh`. A resolver failure (network, TLS, a locked server, authentication, permission or a missing key) makes Varlock report the invalid item and stop before the app starts. There is deliberately no fallback to local values, so a broken secret path cannot silently use stale credentials.

## Requirements

- Use the instance's trusted HTTPS endpoint on the tailnet. Do not disable TLS verification or expose the instance publicly for this CLI.
- OpenBao is locked after its server restarts. The daily refresh fails until the owner unlocks it.
- Keep offline tests and the demo free of network-bound resolvers. Public CI must never depend on private homelab connectivity.
- Do not add a second secret resolver alongside the plugin.
