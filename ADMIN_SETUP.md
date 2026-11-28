# Admin panel setup

The admin panel is available at `/admin` and is intentionally not linked in
public navigation. Configure these server-only variables in Vercel:

| Variable | Purpose |
|---|---|
| `ADMIN_WALLET_ADDRESS` | EVM address registered as the Orderly broker admin |
| `ADMIN_SESSION_SECRET` | Random secret with at least 32 bytes |
| `TURSO_DATABASE_URL` | Turso database URL beginning with `libsql://` |
| `TURSO_AUTH_TOKEN` | Turso database authentication token |

The same Turso URL and token must be configured on the Railway worker. Do not
prefix these variables with `VITE_`.

## Fresh Turso storage

FrostDex creates its required Turso tables automatically on first use. Existing
Upstash test data is intentionally not migrated; new bot configurations and
state will be created in Turso.

In Vercel, add variables under **Project Settings → Environment Variables**.
Use Production for the live site and redeploy after saving variables. The panel
requires HTTPS because its session cookie is Secure.

Connect the registered EVM wallet on the site to open `/admin`, then approve
the clearly labelled sign-in message. This is a message signature only: no
transaction, private key, or seed phrase is requested. Page settings are stored
in Turso and apply to navigation and direct FrostDex routes. If page settings
cannot be loaded, public routes remain available using default enabled flags.

Generate the admin session secret locally, for example with
`openssl rand -base64 48`. Do not send secrets or wallet credentials in chat.
