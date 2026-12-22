# System Endpoints {#system-endpoints}

## GET /processes

Read the live dashboard process inventory. Uses the same admin-key/dashboard-cookie
authentication as `/status`. Collection is asynchronous, shared across concurrent
requests, and cached for three seconds. The dashboard polls every ten seconds
while the System page is visible.

The response contains `processes`, `containers`, `warnings`, and `numCpus`.
Processes are grouped as `gateway`, `agent`, `worker`, `container`, `safemode`,
`receiver`, or `orphan`. Agent/worker records include known session, model, task,
and harness metadata; safemode records include the saved name and interactive or
headless mode. `pid` is the host PID; `containerPid`, when observable, is the PID
inside the container. Container records include their Docker ID and state.

CPU is the process's lifetime average reported by `ps`; the UI normalizes it by
the host core count. Memory is RSS, summed once per distinct host PID, including
container processes. Shared pages can still contribute to more than one process's
RSS. Container totals are subtotals, not extra usage added to the overall total.
Unavailable container observations are labeled explicitly. Remote Docker and
Docker Desktop cannot supply this host's process accounting.

Raw process arguments and environment variables are not returned. Registered live
safemode owners and descendants are separate from gateway orphans. This is a
read-only inventory: displaying safemode does not authorize stopping it when the
gateway restarts.

## GET /health {#get-health}

Liveness check. No auth required. Intentionally minimal — it returns **only**
liveness so it is safe to expose to external probes even when the gateway is bound
to a non-loopback interface. Agent ids moved to `/status` (authenticated).

```bash
curl http://localhost:10850/health
```

```json
{ "status": "ok" }
```

---

## GET /status {#get-status}

Per-agent stats and heartbeat history. **Requires an _admin_ API key or a dashboard
session cookie when `gateway.api.keys` is configured**. With no keys, it is open only on a loopback bind; a non-loopback bind returns `503`. Returns 401
when keys are set and no valid admin credential is supplied (a valid non-admin key is
also rejected).

```bash
# API key
curl -H "X-Api-Key: $KEY" http://localhost:10850/status | jq
```

```json
{
  "agents": [
    {
      "id": "alfred",
      "isRunning": true,
      "messagesReceived": 12,
      "messagesSent": 48,
      "lastActivityAt": "2026-05-10T02:00:00.000Z",
      "heartbeat": {
        "tasks": ["morning-check"],
        "lastResults": [
          { "taskName": "morning-check", "suppressed": false, "rateLimited": false, "durationMs": 1200, "ts": 1746835200000 }
        ]
      },
      "sessions": [
        { "chatId": "<CHAT_ID>", "messageCount": 5, "lastActivity": "2026-05-10T01:50:00.000Z" }
      ]
    }
  ],
  "uptime": 3600,
  "startedAt": "2026-05-10T01:00:00.000Z"
}
```

---

## GET /ui {#get-ui}

This legacy path is not registered in the current gateway. Use [`GET /dashboard`](/api/overview#system), which requires an admin key or dashboard login when keys are configured. A keyless non-loopback deployment fails closed.

---

## GET /api/v1/commands {#get-apiv1commands}

List the slash commands available in the chat UI. No auth required. The list does not depend on an agent, so `/tasks` is described as needing orchestration mode; an agent's own `/help` lists it only when that agent is in orchestration mode.

```bash
curl http://localhost:10850/api/v1/commands | jq
```

```json
{
  "commands": [
    { "name": "/session",  "description": "Show current session info (name, selected model, measured context usage)" },
    { "name": "/sessions", "description": "List sessions" },
    { "name": "/help",     "description": "Show available commands" },
    { "name": "/clear",    "description": "Reset Claude Code context; keep chat history" },
    { "name": "/compact",  "description": "Compact Claude Code context; keep chat history" },
    { "name": "/stop",     "description": "Interrupt the in-flight turn" },
    { "name": "/restart",  "description": "Graceful session restart" },
    { "name": "/model",    "description": "Show the current AI model" }
  ]
}
```

---

## GET /api/v1/_meta/routes {#get-apiv1_metaroutes}

Returns the route manifest: every endpoint registered via `defineRoute` in the API
routers, each with its method, path, auth level, and (where exposed) its CLI
`noun`/`verb` mapping. `scripts/gen-cli.ts` reads this manifest offline to generate
the CLI's command table (`src/cli/commands.generated.ts`) and the [CLI command reference](../reference/cli.md); the endpoint
itself is for runtime verification (e.g. `claude-gateway doctor`), not for building
commands at request time. Requires a valid API key.

```bash
curl -H "Authorization: Bearer $KEY" http://localhost:10850/api/v1/_meta/routes | jq
```

```json
{
  "routes": [
    {
      "method": "GET",
      "path": "/v1/crons",
      "auth": "key",
      "summary": "List cron jobs accessible by this key",
      "cli": { "noun": "crons", "verb": "list", "args": [], "flags": [{ "name": "agent", "in": "query" }] }
    }
  ]
}
```

---

## GET /api/v1/capabilities {#capabilities}

Tells a client which optional features **this** gateway build supports, so the
client can show or hide functionality based on what the server can actually do —
instead of parsing version strings or probing endpoints and guessing from the error.

**Auth:** requires a valid API key (`X-Api-Key` / `Authorization: Bearer`), exactly
like the rest of `/api/v1`. It is *not* public like `/health`: the response includes
the gateway version, which `/health` deliberately withholds from unauthenticated
callers. The endpoint is **only mounted when `gateway.api.keys` is non-empty**, so a
keyless install does not expose it at all — a request there returns `404`, not open
access. (This is stricter than some other `/api` routers, which mount even with an
empty key set.)

```bash
curl -H "Authorization: Bearer $KEY" http://localhost:10850/api/v1/capabilities | jq
```

```json
{
  "version": "2.0.9",
  "capabilities": {
    "cross_channel_message": ["telegram", "discord", "line", "slack", "whatsapp", "whatsapp_cloud", "wechat"],
    "files": ["list", "create", "delete"],
    "git": ["status", "summary"],
    "sessions": ["cwd"],
    "processes": ["list", "start", "stop"],
    "knowledge": ["memory", "shared_kb"],
    "apps": ["stats", "logs"],
    "system": ["info"],
    "logs": ["gateway", "agent"],
    "usage": ["agent"],
    "memory_overview": ["activity", "pending", "etag"]
  },
  "filesRoot": "/home/user/projects"
}
```

### Response schema

| Field | Type | Meaning |
|-------|------|---------|
| `version` | `string` | The gateway's `package.json` version. **Informational only** — never gate a feature on it; use the capability keys. |
| `capabilities` | `object` | One entry per supported feature. A key that is **absent** means the feature is **not** supported. |
| `capabilities.cross_channel_message` | `string[]` | Channel identifiers for which a client may inject a message into a session that belongs to that channel via `POST /api/v1/agents/:agentId/chats/:chatId/sessions/:sessionId/messages`. The injected message is delivered into the session and echoed to the channel's conversation so its users see what was sent from elsewhere. A channel is listed only once that round-trip actually works for it. |
| `capabilities.files` | `string[]` | Operations of the [Files API](/api/files) this key can use right now. A key that is not an admin key gets every operation except `create` and `delete` (see below). |
| `capabilities.git` | `string[]` | Routes of the read-only [Git API](/api/git). |
| `capabilities.sessions` | `string[]` | `cwd` when a session may be bound to a folder under the files root (see below). |
| `capabilities.processes` | `string[]` | Routes of the processes API for folders under the files root (see below). |
| `capabilities.knowledge` | `string[]` | Note scopes of the [knowledge notes API](/api/workspace#knowledge-notes-api) (see below). Absent on gateways that predate it. |
| `capabilities.apps` | `string[]` | Read routes of the [Apps API](/api/apps) beyond the app list. Absent when the gateway serves no apps API. |
| `capabilities.system` | `string[]` | `info` when [`GET /api/v1/system`](#get-apiv1system) is usable by this key (admin keys only). |
| `capabilities.logs` | `string[]` | Sources of [`GET /api/v1/logs`](#get-apiv1logs) this key may read (admin keys only). |
| `capabilities.usage` | `string[]` | `agent` when the [token usage routes](#get-apiv1agentsagentidusage) are served. Every key gets it; the routes only answer for agents the key may access. |
| `capabilities.memory_overview` | `string[]` | Blocks of [`GET /api/v1/agents/:agentId/memory-overview`](#get-apiv1agentsagentidmemory-overview), plus `etag` when workspace files carry an ETag and honour `If-Match`. |
| `filesRoot` | `string` | Top level. The absolute files root, the same value [`GET /files`](/api/files#get-files) reports as `root`: its real path, or the configured path while the folder does not exist yet. Present only when the files API is usable, so a client can turn a session `cwd` into a folder under the root without listing it. Absent on gateways that predate it. |
| `filesUnavailable` | `"disabled"` | Top level. Present only when `files`, `git`, `sessions` and `processes` are empty because `gateway.files.enabled` is `false` or the root failed a safety check. Absent when the files API is usable. Treat any other value as "not available". |

### Capability keys

| Key | Value | Meaning |
|-----|-------|---------|
| `cross_channel_message` | `string[]` of channel ids | Cross-channel message injection is supported for sessions whose channel is in the array. Currently every channel the gateway supports: `["telegram", "discord", "line", "slack", "whatsapp", "whatsapp_cloud", "wechat"]` — the web→channel echo fires for all of them. |
| `files` | `string[]` of operations | The [Files API](/api/files) is served. Currently `["list", "create", "delete"]`. Check `includes("list")` before showing a listing (including `?include_hidden=true`), `includes("create")` before showing folder create ([`POST /files/mkdir`](/api/files#post-files-mkdir)), `includes("delete")` before showing [delete](/api/files#delete-files). The list is per key: a key that is not an admin key gets `["list"]`, because creating and deleting need an admin key. Empty when `gateway.files.enabled` is `false`, which the config loader also sets when the default root (`~/projects`) is or contains your home or config directory, or when the root holds `:`. Later releases may append values. |
| `git` | `string[]` of routes | The read-only [Git API](/api/git) is served. Currently `["status", "summary"]`, for [`GET /git/status`](/api/git#get-git-status) and [`GET /git/summary`](/api/git#get-git-summary). Empty when the files API is off. |
| `sessions` | `string[]` of operations | Currently `["cwd"]`: [session create](/api/sessions#post-apiv1agentsagentidsessions) accepts `cwd`, a folder under the files root, and runs the chat there. `cwd` is listed only when `gateway.orchestration` is on, because such a chat is started through [`POST /messages/accept`](/api/messages), which needs orchestration. Empty when the files API is off. |
| `processes` | `string[]` of operations | Admin keys receive `list`, `start`, and `stop` when the files API is available. See the [Processes API](/api/processes) for request and response details. `GET /api/v1/processes?path=<folder>` reports one folder; without `path` it returns `{ processes: [{ path, running, listeners }] }` for every folder with a listener under the root. Start takes `{ path, script, executable, port? }`: `path` is the working folder under the files root, `script` is relative to that folder, `executable` is `sh` or `bash`, and `PORT` is set. Without a port the gateway chooses a free unprivileged port. Stop takes `{ path }` and signals matching listeners after checking process identity. Other keys receive an empty array. |
| `knowledge` | `string[]` of scopes | Currently `["memory", "shared_kb"]`: the [knowledge notes API](/api/workspace#knowledge-notes-api) serves an agent's own `memory/*.md` notes under `/api/v1/agents/:agentId/memory` and the shared KB vault that agent uses under `/api/v1/agents/:agentId/shared-kb`. Independent of the files API. A particular agent still answers `404` with `code: "shared_kb_unavailable"` when it does not use the shared KB. |
| `apps` | `string[]` of routes | Currently `["stats", "logs"]`. `stats`: [`GET /apps/stats`](/api/apps#get-apiv1appsstats) and `GET /apps/:name/stats` (any key) report per-container stats, health and uptime. `logs`: [`GET /apps/:name/logs`](/api/apps#get-apiv1appsnamelogs) tails a container log (admin keys only; other keys do not get this value). The key is absent when the gateway runs without the apps API (no apps registry). Later releases may append values. |
| `system` | `string[]` of routes | Currently `["info"]`: [`GET /api/v1/system`](#get-apiv1system) reports the host OS, boot uptime and the gateway runtime. Admin keys only; every other key receives an empty array. |
| `logs` | `string[]` of sources | Currently `["gateway", "agent"]`: the `source` values [`GET /api/v1/logs`](#get-apiv1logs) accepts. Admin keys only; every other key, and a gateway without a log directory, receives an empty array. |
| `usage` | `string[]` of routes | Currently `["agent"]`: [`GET /api/v1/agents/:agentId/usage`](#get-apiv1agentsagentidusage) and `GET /api/v1/usage`. |
| `memory_overview` | `string[]` | Currently `["activity", "pending", "etag"]`. `activity` and `pending` are the blocks of [`GET /api/v1/agents/:agentId/memory-overview`](#get-apiv1agentsagentidmemory-overview). `etag`: [`GET /api/v1/agents/:agentId/files/:filename`](/api/overview#workspace-file-api) returns an `ETag` and `PUT` honours `If-Match` with `412` on a mismatch. Gateways without `etag` ignore `If-Match`, so do not rely on it there. |

Channel identifiers are the gateway's canonical channel names — the same strings a
session reports as its `channel` — drawn from `CHAT_CHANNELS` in
`src/history/types.ts`: `telegram`, `discord`, `line`, `slack`, `whatsapp`,
`whatsapp_cloud`, `wechat`. Nothing else will ever appear in a channel array; a
client should compare against these values verbatim.

### Capability value formats

Every capability value has **one of exactly three shapes**. Future capabilities must
use one of these; there is no fourth.

| Shape | Use it for | Client rule | Illustrative example |
|-------|-----------|-------------|----------------------|
| `boolean` | A simple on/off feature | `value === true` | `"session_cancel": true` |
| `string[]` | A feature supported for an enumerated set (channels, formats, providers) | `value.includes(x)` — an **empty array means supported by nothing** | `"cross_channel_message": ["telegram"]` |
| `object` | A feature with parameters or limits; the fields inside are themselves additive-only | key present ⇒ supported; read the fields you know, treat a **missing field as unknown** and behave conservatively | `"attachments": { "max_bytes": 20971520, "mime_types": ["image/png"] }` |

The examples other than `cross_channel_message`, `files`, `git` and `sessions` are **illustrative only**.
The gateway does not serve them today.

Rules that hold for every key, now and later:

- **Keys are `snake_case` nouns** naming the feature (`cross_channel_message`), not
  verbs or version tags.
- **A key is either absent (unsupported) or present with its declared shape.** The
  shape of a published key **never changes**. If a feature needs a different shape
  (say a boolean must become a per-channel list), a **new key** is introduced and the
  old one is kept or removed — it is never redefined.
- **Additive-only, never re-meant.** New keys (and, for `object` values, new fields)
  may be added at any time; an existing key never changes meaning. Removing a feature
  means removing its key, not flipping it to `false`/`[]`.
- **Never a bare number or string.** A limit or a mode belongs inside an `object`
  value (`{ "max_bytes": ... }`), so the key can grow more fields later without
  changing shape.
- **`version` is informational.** Clients feature-detect via capability keys and must
  not compare version strings — a fork, a backport, or a pre-release build can carry
  any version while supporting any subset of capabilities.

### Client guidance

1. **`404` means "no capabilities".** Gateways older than this endpoint return `404`
   for it (with Express's default HTML body, not JSON — don't parse it). Treat that as
   an empty `capabilities` object and hide every feature that depends on one. Do not
   treat it as an error. Send your API key on the probe: on those older gateways the
   `/api` auth middleware runs *before* route matching, so an **unauthenticated** probe
   gets `401`/`403` exactly as any other `/api/v1` route would — that is a credentials
   problem, not a capability signal.
2. **A missing key means unsupported.** Never assume a default for a key you don't see.
3. **Check the array, not the key, for `cross_channel_message`.** Before offering
   cross-channel injection for a conversation, verify that the conversation's channel
   identifier is *included* in `capabilities.cross_channel_message`. A gateway may list
   `telegram` but not `discord`; offering the feature on a Discord session would fail.
4. **Cache per gateway, refetch on reconnect.** The manifest only changes when the
   gateway is upgraded, so fetching once per session/connection is enough; refetch
   after a reconnect or a `version` change seen in `/status`.
5. **Type every key as optional** on the client. A minimal TypeScript shape:

```ts
type ChatChannel = 'telegram' | 'discord' | 'line' | 'slack' | 'whatsapp' | 'whatsapp_cloud' | 'wechat';

interface GatewayCapabilities {
  version: string; // informational — do not gate on it
  capabilities: {
    cross_channel_message?: ChatChannel[];
    files?: string[];
    git?: string[];
    sessions?: string[];
    // future keys are added here; every one stays optional
  };
}

// 404 → the gateway predates capability discovery: no capabilities.
async function fetchCapabilities(base: string, key: string): Promise<GatewayCapabilities['capabilities']> {
  const res = await fetch(`${base}/api/v1/capabilities`, { headers: { Authorization: `Bearer ${key}` } });
  if (res.status === 404) return {}; // older gateway: no capability discovery
  if (!res.ok) throw new Error(`capabilities: HTTP ${res.status}`); // 401/403 = bad key, not "unsupported"
  return ((await res.json()) as GatewayCapabilities).capabilities ?? {};
}

const caps = await fetchCapabilities(gatewayUrl, apiKey);
const canInject = caps.cross_channel_message?.includes(conversation.channel) === true;
```

---

## GET /api/v1/system {#get-apiv1system}

The host the gateway runs on: its OS, when it booted, and the gateway process
itself. Built for the GetPod `/control` page, which shows the pod's OS and uptime.

**Auth:** admin API key only (`401` without a key, `403` for a key that is not an
admin key). Advertised as `capabilities.system: ["info"]`.

```json
{
  "os": { "prettyName": "Ubuntu 24.04.1 LTS", "id": "ubuntu", "versionId": "24.04", "kernel": "6.8.0-49-generic", "arch": "x64" },
  "host": { "bootedAt": "2026-11-27T10:02:11.000Z", "uptimeSec": 1551000 },
  "gateway": { "version": "2.1.20", "startedAt": "2026-12-14T02:00:00.000Z", "uptimeSec": 111600, "serviceManager": "systemd" }
}
```

| Field | Source | Notes |
|-------|--------|-------|
| `os.prettyName`, `os.id`, `os.versionId` | `/etc/os-release` (then `/usr/lib/os-release`) | `null` when neither file exists (macOS, Windows). Cached for 60 s. |
| `os.kernel`, `os.arch` | `os.release()`, `process.arch` | |
| `host.bootedAt`, `host.uptimeSec` | `/proc/uptime` | `null` where `/proc/uptime` does not exist. |
| `gateway.version` | `package.json` | Same value as `/status` and `/api/v1/capabilities`. |
| `gateway.startedAt`, `gateway.uptimeSec` | the gateway process | |
| `gateway.serviceManager` | the supervisor recorded at boot | `systemd`, `pm2`, or `unknown` (started by hand). |

Any value that cannot be read is `null`; nothing is guessed.

---

## Local safemode controls

Safemode has no public HTTP endpoint. Its local CLI works independently of the
server; allowlisted host agents use `capabilities_list(scope="safemode")` to discover
explicitly assigned sessions, then `task_spawn` with `target_profile="gateway-managed"`.
The gateway tracks and reports results through the normal task lifecycle.
The private orchestration bridge checks membership, operator configuration and
execution authorization before access. See the [safemode guide](../guide/safemode.md)
for request IDs, asynchronous receipts, explicit takeover and result retrieval.

## GET /api/v1/logs {#get-apiv1logs}

A page of the gateway's own log (`gateway.log`) or one configured agent's log
(`<agentId>.log`), redacted. These are the JSON-lines files `gateway logs` reads on
the host. Built for the GetPod `/control` Gateway card.

**Auth:** admin API key only (`401` without a key, `403` for any other key).
Advertised as `capabilities.logs: ["gateway", "agent"]`.

| Query | Default | Meaning |
|-------|---------|---------|
| `source` | `gateway` | `gateway`, or `agent:<agentId>` for an agent configured on this gateway. Session logs are not exposed. |
| `tail` | `200` | Entries per page, at most `1000`. |
| `before` | — | The `nextBefore` of an earlier response: the next older page. |
| `since` | — | An RFC 3339 time (only entries at or after it), or the previous response's `nextSince` to follow. |
| `level` | — | Minimum level: `debug`, `info`, `warn` or `error`. Read from the record's own `level` field. |
| `q` | — | Case-insensitive substring of the message or data, at most 200 characters. Matched after redaction, so a masked secret cannot be searched for. |

```json
{
  "source": "agent:jackdory",
  "entries": [
    { "ts": "2026-12-15T08:59:58.123Z", "level": "warn", "message": "telegram poll retry", "data": { "attempt": 2 } }
  ],
  "nextBefore": "eyJpIjoxMjM0LCJvIjo1Njc4fQ",
  "nextSince": "eyJpIjoxMjM0LCJvIjo5OTAwfQ",
  "truncated": false,
  "redacted": true
}
```

- Entries are oldest first. A line that is not a log record comes back as `{ ts: null, level: null, message }`; a line over 64 KiB is replaced by a placeholder.
- **Redaction:** `message` and every string inside `data` pass the same rules as [container logs](/api/apps#get-apiv1appsnamelogs). A `data` field whose name is a credential (`token`, `apiKey`, `privateKey`, `secretKey`, `webhookUrl`, `*_SECRET`, `password`, `cookie`, `authorization`, upper-case `*_KEY`/`*_URL`, …, matched as words in any of camelCase, snake_case or kebab-case) is replaced whole by `«redacted»`, and values nested deeper than four levels are flattened to one redacted string.
- Multi-line credential header values inside one JSON record are redacted before filtering or truncation. Separate raw text records do not carry header context across pages.
- **Paging:** `nextBefore` is opaque. It names a position in a file by inode and creation time, so it stays valid when the log rotates (`x.log` → `x.log.1`); once that generation is deleted the next page is empty with `nextBefore: null`. `nextBefore` is `null` when the oldest kept entry has been returned.
- **Bounds:** at most 8 MiB is read per request and at most 256 KiB returned. When a bound stops the page early, `truncated` is `true` and `nextBefore` continues from where reading stopped.
- **Follow:** call again every 2–3 s with `since=<nextSince>`. `nextSince` is opaque: it names the end of the newest complete line when the response was made (by inode and a hash of the file's first bytes, so it survives rotation, is not fooled by a reused inode number, and does not depend on the filesystem reporting a creation time), and the next call returns exactly the entries written after it — none lost or repeated, even within one millisecond. If more than `tail` entries arrived since the last poll, the newest `tail` are returned and `truncated` is `true` (a gap); `truncated` is also `true` when the cursor's file was deleted by rotation before the poll. A line still being written is not returned until it is complete.
- **Rotation during a request** is detected (every generation is opened, then the names are checked again) and the read is retried on a fresh snapshot, so a page never mixes files or contains blank filler. After three attempts the route answers `503 logs_busy`.
- **Retention** follows `gateway.logs` (default 16 MiB × 3 rotated files per stream, files untouched for 14 days are deleted). Older entries are gone.
- `Cache-Control: no-store`; nothing is cached or written by this route.

| Status | Body `error` | When |
|--------|--------------|------|
| `200` | — | Also for an agent that has not logged anything yet (`entries: []`). |
| `400` | `invalid_source`, `invalid_tail`, `invalid_cursor`, `invalid_since`, `invalid_level`, `invalid_q` | Bad query. |
| `404` | `source_not_found` | `agent:<id>` names no configured agent. |
| `500` | `logs_failed` | A log file exists but could not be read (permissions, I/O error). A missing file is not an error. |
| `503` | `logs_busy` | The log rotated or was truncated during every read attempt; retry. |

## GET /api/v1/agents/:agentId/usage {#get-apiv1agentsagentidusage}

Token usage of one agent over a range, from its token ledger (the same data as the
dashboard's token charts). Built for the GetPod `/control` page.

**Auth:** any key that may access the agent (`401` without a key, `403` for a key
scoped to other agents, `404` for an unknown agent). Advertised as
`capabilities.usage: ["agent"]`.

| Query | Default | Meaning |
|-------|---------|---------|
| `range` | `7d` | `24h`, `7d`, `30d` or `90d`. Like the dashboard, ranges are calendar days that start at 00:00 in `gateway.timezone` (UTC by default) and include today, so `24h` means "today so far". |
| `bucket` | `hour` for `24h`, else `day` | `hour` (only with `24h`) or `day`. Day buckets follow the timezone, including 23- and 25-hour DST days. |

```json
{
  "agentId": "jackdory",
  "range": "7d",
  "bucket": "day",
  "from": "2026-12-09T00:00:00.000Z",
  "to": "2026-12-15T09:00:00.000Z",
  "totals": { "turns": 412, "sessions": 9, "inputTokens": 1200000, "outputTokens": 230000, "cacheReadTokens": 9800000, "cacheCreationTokens": 410000, "totalTokens": 11640000 },
  "byModel": [{ "model": "claude-opus-5-5", "turns": 380, "totalTokens": 11000000 }],
  "byRole": [{ "role": "agent", "turns": 300, "totalTokens": 9000000 }, { "role": "worker", "turns": 112, "totalTokens": 2640000 }],
  "series": [{ "t": "2026-12-14T00:00:00.000Z", "turns": 61, "totalTokens": 1650000 }],
  "cost": null,
  "source": "token_ledger"
}
```

- `turns` counts measured model turns; a turn whose usage was never recorded still counts as a turn but adds no tokens. `sessions` is the number of sessions with a turn in the range. `byModel` uses `unknown` when a turn recorded no model.
- `series` has one point per bucket from `from` to now (at most 90), zeros included. `t` is the bucket start.
- **`cost` is always `null`.** The gateway records token volume, not money. GetPod billing is the source of truth for spend.
- `source: "none"` with `totals: null` means the agent has no token ledger (orchestration has never run for it): unknown, not zero. A ledger with no turns in the range reports real zeros.
- Aggregated in the dashboard reader worker, never on the request thread, and cached for one minute per agent and range. History older than the ledger keeps is gone.
- `400 invalid_range` / `invalid_bucket` for bad query values; `503 usage_unavailable` when the reader is busy or failed.

### GET /api/v1/usage {#get-apiv1usage}

Totals and current activity for every agent the key may access, for an agents table.
Same auth rule per agent; agents the key cannot access are left out. `range` as above
(default `24h`).

```json
{
  "range": "24h",
  "from": "2026-12-15T00:00:00.000Z",
  "to": "2026-12-15T09:00:00.000Z",
  "agents": [
    { "agentId": "jackdory", "activity": "busy", "totals": { "turns": 61, "sessions": 3, "inputTokens": 1000, "outputTokens": 900, "cacheReadTokens": 1600000, "cacheCreationTokens": 40000, "totalTokens": 1641900 }, "source": "token_ledger" }
  ],
  "cost": null
}
```

`activity` is `busy` while one of the agent's sessions is processing a turn and
`idle` otherwise (including when no session is alive). It is a live reading, not
part of the cached totals.

## GET /api/v1/agents/:agentId/memory-overview {#get-apiv1agentsagentidmemory-overview}

What has happened to an agent's memory lately, and what work is still open. Built
for the GetPod Memory tab; read-only.

The path is `memory-overview` rather than `memory/overview` because
`/api/v1/agents/:agentId/memory/:noteId` is the knowledge note API, where
`overview` would be a note id.

**Auth:** any key that may access the agent (`401`, `403`, `404` as for the other
agent routes). Advertised as `capabilities.memory_overview`.

| Query | Default | Meaning |
|-------|---------|---------|
| `range` | `7d` | `24h`, `7d`, `30d`, `90d` or `all`, from 00:00 in `gateway.timezone`. Applies to `activity`. |
| `limit` | `20` | Activity runs per page, at most `100`. |
| `before` | — | The `activity.nextBefore` of an earlier response. |

```json
{
  "agentId": "jackdory",
  "range": "7d",
  "activity": {
    "runs": [
      { "id": "dream:jackdory:1765789200000", "agent": "jackdory", "kind": "memory_dream", "status": "completed", "startedAt": 1765789200000, "endedAt": 1765789200000, "summary": "…", "proposalCount": 3 }
    ],
    "nextBefore": null,
    "unavailable": []
  },
  "pending": {
    "tasks": [{ "taskId": "…", "sessionId": "…", "title": "…", "state": "running", "updatedAt": "2026-12-15T08:59:00.000Z" }],
    "questions": [{ "taskId": "…", "sessionId": "…", "questionId": "…", "prompt": "…", "askedAt": "2026-12-15T08:58:00.000Z" }],
    "truncated": false
  },
  "handoff": null
}
```

- `activity.runs` are the agent's memory dreams and session compactions, newest first: the same records as the dashboard's Memory activity view, summarised (`summary` at most 400 characters, proposal and item lists replaced by counts). `unavailable` names audit sources that could not be read. Activity is cached for 5 s per agent.
- `pending.tasks` are tasks not yet completed, failed or cancelled, newest first, at most 50 (`truncated: true` when there are more). `questions` are the questions those tasks are waiting on. An admin key sees every task of the agent; any other key sees only tasks of conversations its own principal owns.
- `pending` is `null` when the agent has no orchestration (unknown, not "nothing open").
- `handoff` is always `null` for now; it is reserved for an automatic session reset with a handoff summary.
- Summaries, outcomes, task titles and question text pass the secret redaction rules. Ids are left intact.
- Editing memory is not part of this route. Use the [workspace file API](/api/overview#workspace-file-api) for `MEMORY.md` with `If-Match` (see `etag` above) and the knowledge note API for `memory/*.md`.
- `400` `invalid_range` / `invalid_limit` / `invalid_cursor`; `503 memory_overview_unavailable` when the reader is busy or failed.
