# Private API facade

This service exposes its own API and forwards supported requests to the configured
provider. It does not store data or require a database.

## Run

```powershell
$env:UPSTREAM_API_BASE_URL = "https://agents.ichancy.com"
$env:CANADA_PROXY_URL = "https://USERNAME:PASSWORD@YOUR-APP.fly.dev:443"
$env:HOST = "0.0.0.0"
node server.js
```

On Render, add these values as environment variables. Render supplies
`PORT` automatically; do not set it manually. `UPSTREAM_API_BASE_URL` is the
provider's base URL; the service appends `/global/api/UserApi/` and the mapped
provider operation to it. When `UPSTREAM_API_BASE_URL` is unset, the in-memory
mock API is used instead.
Set `CANADA_PROXY_URL` to route provider API requests through the separate
Canada proxy described below. It takes precedence over the legacy
`UPSTREAM_PROXY_URL` setting. Both accept HTTP or HTTPS proxy URLs; SOCKS5 URLs
are not supported.

## Canada egress proxy

The `canada-proxy/` directory contains a separately deployable Fly.io TCP proxy.
It requires explicit `PROXY_USER` and `PROXY_PASS` secrets, accepts TLS on port
443, and only allows HTTPS CONNECT requests to `agents.ichancy.com` and
`api.ipify.org`. There are no built-in credentials or unrestricted destinations.

1. In PowerShell, go to the proxy app directory and sign in to Fly:

   ```powershell
   Set-Location .\canada-proxy
   fly auth login
   ```

2. Replace the placeholder `app` value in `fly.toml` with a globally unique Fly
   app name. Confirm that `primary_region = "yyz"` is available for your Fly
   organization, then create the app and deploy:

   ```powershell
   fly launch --no-deploy
   fly secrets set PROXY_USER="choose-a-user" PROXY_PASS="choose-a-long-random-secret"
   fly deploy
   ```

   Enter your own secrets in the terminal; never commit them or paste them into
   chat. `yyz` is Toronto, but Fly lists it for relocation to Ashburn during
   2027; confirm the actual deployment region with `fly status` and `FLY_REGION`
   logs before relying on its location.

3. In Render, set `CANADA_PROXY_URL` to
   `https://USER:URL_ENCODED_PASSWORD@YOUR-APP.fly.dev:443`. URL-encode special
   characters in both credentials. Keep `UPSTREAM_API_BASE_URL` set to the
   provider URL. `CANADA_PROXY_URL` takes precedence over the old
   `UPSTREAM_PROXY_URL`.

4. To verify the egress IP through the same dispatcher used by provider calls,
   temporarily set `CANADA_PROXY_VERIFY_EGRESS=true` in Render and redeploy.
   The logs should show `Outbound proxy egress IP: ...`; compare that IP with
   the expected region. The proxy permits the IP-check host for this purpose.
   Remove the verification variable afterward if you do not need the check on
   every restart.

Fly and Render may charge for running services. Check current plan and region
availability before deployment.

## Private endpoints

All endpoints accept `POST` requests with JSON bodies. Except for sign-in and
token refresh, send the provider access token in the `Authorization: Bearer ...`
header. Request bodies for player operations and token refresh are passed
through to the corresponding provider operation. The sign-in endpoint also
forwards the caller's `username` and `password` without storing them. Use HTTPS
and avoid logging or exposing those credentials.

| Private endpoint | Provider operation |
| --- | --- |
| `/api/auth/sign-in` | `signIn` |
| `/api/auth/refresh` | `refreshToken` |
| `/api/players` | `registerPlayer` |
| `/api/players/search` | `getPlayersForCurrentAgent` |
| `/api/players/balance` | `getPlayerBalanceById` |
| `/api/players/deposit` | `depositToPlayer` |
| `/api/players/withdraw` | `withdrawFromPlayer` |

Provider response status and body are returned to the caller. A connection
failure returns `502`; an upstream timeout returns `504`.
At startup, logs show the upstream host and the configured proxy origin, plus
whether proxy credentials are present; credential values are never logged.
Failed upstream requests log the destination, proxy origin, and sanitized
network error details. Upstream HTTP error responses log their status,
content type, and request ID while the original response is passed through.
These startup messages report configuration only; an actual API request is
needed to verify that the proxy can connect.

Run backend tests with `npm.cmd test` on Windows. The separate proxy service
has its own suite: `npm.cmd --prefix canada-proxy test`.
