# Daily usage collector (`server.mjs`, `stats.mjs` and `../core/usage-protocol.ts`)

The collector accepts the desktop app's opt-in daily counters. It uses Node's built-in SQLite and the same field decoder as the client. See [the consent flow and exact fields](../docs/TELEMETRY.md).

## Run locally

Run from this directory with Node 24. Set `STATS_TOKEN` in the process environment to a private operator token before starting the server. If it is unset, the summary stays closed. The desktop client never receives this token.

```sh
mkdir -p data
DB_FILE="$PWD/data/usage-v2.sqlite" node server.mjs
```

The default listener is `127.0.0.1:8790`. `HOST` and `PORT` override it. The default database is `usage-v2.sqlite` in the working directory. Use a new file for this protocol. No legacy client IDs, events, models or extension lists are imported or deleted.

Docker Compose uses the repository root as its build context and copies only the server and the shared decoder. Give the container's `node` user (UID 1000) write access to the dedicated `data/` directory. Supply `STATS_TOKEN` through your deployment's secret management. Run `docker compose up -d --build` from this directory. The host port binds to loopback.

## Client and operator access

Use one of `tina-self-evolution`, `tina-learning` or `tina-personal` for `<slug>`. Routes under `/v3/<slug>` share a server and keep separate counts. Existing `/v2` clients and statistics belong to the original Tina Self Evolution distribution.

For local use, launch the desktop with `TINA_TELEMETRY_ORIGIN=http://127.0.0.1:8790` and enable usage sharing in General settings. For remote clients, use a dedicated HTTPS origin with `POST /v3/<slug>/report` behind a reverse proxy. Keep `GET /v3/<slug>/stats` private. Turn off body logging and review access-log retention. Set a per-client request limit at the proxy. The collector limits each direct peer to 600 requests per minute and ignores forwarded IP headers.

- `POST /v3/<slug>/report` accepts up to 32 KiB of `application/json`. A successful transaction returns `204`. Invalid fields, dates and counts reject the whole batch. An install's cumulative counters for the same date merge by maximum, so replayed or reordered batches never double-count.
- `GET /v3/<slug>/stats` requires `Authorization: Bearer <STATS_TOKEN>`. It returns `totals` and `days` with all counters and the number of distinct reporting IDs. No ID, hash or address is included in the response.

```sh
curl --fail -H "Authorization: Bearer $STATS_TOKEN" http://127.0.0.1:8790/v3/tina-self-evolution/stats
```

The database holds a SHA-256 digest of each random installation ID and its UTC daily counters. Rows older than 30 UTC dates are removed on startup, hourly and before reading a summary. Manage backup retention separately. A consenting client may reset its identifier, and the public reporting route accepts unauthenticated submissions. These numbers describe reported use. They cannot establish a license count or support billing.
