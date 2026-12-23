# Private API facade

This service exposes its own API and forwards supported requests to the configured
provider. It does not store data or require a database.

## Run

```powershell
$env:UPSTREAM_API_BASE_URL = "https://agents.ichancy.com"
$env:UPSTREAM_PROXY_URL = "http://USERNAME:PASSWORD@PROXY_HOST:PROXY_PORT"
$env:HOST = "0.0.0.0"
node server.js
```

On Render, add these values as environment variables. Render supplies
`PORT` automatically; do not set it manually. `UPSTREAM_API_BASE_URL` is the
provider's base URL; the service appends `/global/api/UserApi/` and the mapped
provider operation to it. When `UPSTREAM_API_BASE_URL` is unset, the in-memory
mock API is used instead.
`UPSTREAM_PROXY_URL` is optional and routes provider requests through an HTTP
or HTTPS proxy. Encode special characters in the proxy username and password
as URL-encoded values, and set them only as environment variables (for example
in Render settings), never in source control. SOCKS5 URLs are not supported.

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

Run tests with `npm.cmd test` on Windows.
