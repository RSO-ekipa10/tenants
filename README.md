# tenants

The tenant registry of **Chance**, where each organization (a *tenant*) runs its own private prediction markets.
This service keeps the organizations, invite codes, memberships and roles, announces every change as an event, and
makes the identity provider (Keycloak) follow its memberships, so the tokens carry the right organization and role.

## API

The contract is [`contracts/openapi.yaml`](contracts/openapi.yaml) (OpenAPI 3.1); the tests check every route and
answer against it. Every endpoint except the health probes needs a bearer JWT of the identity provider (Keycloak).

| Method and path | Who | What |
|---|---|---|
| `POST /v1/tenants` | any valid token with `email_verified` | Create a tenant and become its tenant admin at once (no organization needed in the token); then sign in again for it |
| `GET /v1/tenants` | platform admin | List the tenants, oldest first, with a cursor, each with its creator, status and member count; `status=active` or `suspended` narrows it |
| `POST /v1/tenants/{id}/suspend`, `POST /v1/tenants/{id}/reactivate` | platform admin | Suspend a tenant with a reason, or make it active again; repeating either changes nothing |
| `GET /v1/me` | any valid token | My membership in the token's organization and its `tenantStatus` (a token without one shows the only membership, if there is exactly one); `tokenNeedsRefresh` tells the web UI to renew the token after a change, `identityPending` that the identity provider has not caught up with it yet |
| `GET /v1/me/organizations` | any valid token | The organizations I belong to with my role and their status in each, oldest membership first, in pages; the web app picks the one to sign in to (scope `chance-organization:<alias>`, the alias is the tenant id) |
| `POST /v1/tenants/{id}/invites` | tenant admin of `{id}` | Create an invite code (role, uses, lifetime) |
| `GET /v1/tenants/{id}/invites` | tenant admin of `{id}` | List the invites that still let somebody in, oldest first, with a cursor: id, role, uses left, expiry, who made it and when, never the code |
| `DELETE /v1/tenants/{id}/invites/{inviteId}` | tenant admin of `{id}` | Revoke an invite; its code is of no use from then on. `204` also when it is gone already |
| `GET /v1/tenants/{id}/members` | tenant admin of `{id}` | List the members (ids and roles) in the order they joined, with a cursor; `role` narrows it (the web app asks `role=tenant-admin&limit=2` to know whether the caller is the only admin) |
| `PUT /v1/tenants/{id}/members/{userId}/role` | tenant admin of `{id}` | Change a member's role; the last tenant admin keeps the role |
| `POST /v1/invites/accept` | any valid token | Join the invite's tenant with the code in the body, also as a member of other tenants (one membership per user and tenant, each with its own role); accepting again as a member gives the same membership back |
| `POST /v1/share-joins` | any valid token | Join the organization of a shared market with the link's token (in the body): markets says what the link allows, tenants adds a `trader` membership; a member gets the membership back, a link for members only or for other addresses answers 403, and so does one of an organization that does not use share links yet; an unknown one 404, markets or the service token for it out of reach 503 |
| `GET /health/startup`, `/health/ready`, `/health/live` | Kubernetes | Probes; ready pings the store only and answers `503 shutting_down` from the start of a shutdown |

The tenant always comes from the token, never from the request: a path `{id}` that is not the token's tenant is
answered `404`, so nobody learns whether another tenant exists. Roles follow token contract v2: `platform-admin` is a
realm role, and the tenant role is the token's organization group `/tenant-admin` or `/trader`. Errors are RFC 9457
problem details (`application/problem+json`) with a stable `code`.

Status codes worth knowing:

- `401` with `WWW-Authenticate: Bearer`: no token, a malformed header, or a token that is wrong (signature, issuer,
  audience, expiry) or names more than one organization.
- `400` before anything reaches the database: a cursor that the service did not write (a key that is no tenant id or
  user id, a time that is not exactly a time it writes), a tenant name with a control character or half of a surrogate
  pair, a user id in the path that is empty, longer than 255 characters or holds a control character. A URL that does
  not decode is a `400` and a path parameter far over that length a `414`, both as problem details.
- `503 identity_provider_unavailable` with `Retry-After: 5`: the token's signing key is not at hand and the identity
  provider's keys cannot be fetched (down, too slow, or answering something that is no key set). The token may be fine:
  try again rather than signing in again. Keys fetched within the last hour go on checking the tokens they fit, so an
  outage shows only after that, on a replica that never had the keys, or for a token with a new key id. Once the keys
  can be fetched, a key id they lack is a `401`. A share join answers the same when Keycloak gives no service token for
  markets, so markets was not asked at all.
- `503 market_service_unavailable` with `Retry-After: 5` on a share join: markets gave no usable answer. Each attempt has
  `MARKETS_TIMEOUT_MS` (3 s by default) and none starts later than `OUTGOING_BUDGET_MS` (6 s), so the answer takes about
  9 s at most while markets stays silent. It comes at once when the circuit to markets is open or too many share joins
  are asking it already. The service token for markets comes from the cache or from Keycloak before each attempt, under
  `KEYCLOAK_TIMEOUT_MS` and a circuit of Keycloak's own, so a slow or failing Keycloak never counts toward markets'
  timeout or circuit (it can add its own 3 s to the wait). See "Outgoing calls".
- `503 database_unavailable` with `Retry-After: 5`: no connection within 3 s (the database is down, starting or its pool
  is full), or a statement over `DATABASE_STATEMENT_TIMEOUT_MS`. PostgreSQL ends such a statement itself; when it says
  nothing at all (it hangs, or the network is gone), the service gives up a second later and closes the connection. A
  connection lost during a change leaves open whether it was made, so read before you repeat it. One of two
  changes that wait for each other gets this answer too: PostgreSQL ends it, and nothing of it was made.
- `503 overloaded` with `Retry-After: 2`: `MAX_REQUESTS_IN_FLIGHT` requests are in progress, or the event loop lags more
  than `MAX_EVENT_LOOP_DELAY_MS`. The request is refused before its token is checked, so nothing happened. The probes are
  never refused: a service restarted for being busy only gets busier (`src/web/load-shedding.ts`).
- `429 tenant_busy` with `Retry-After: 2`: `MAX_REQUESTS_IN_FLIGHT_PER_TENANT` requests of the token's organization are in
  progress. Half of the places stay free for the others, so one busy organization cannot shut them out. Requests without
  an organization in the token count only towards the limit above.
- `403 share_links_not_enabled` on a share join: the flag `share-links` is off for the market's organization. It is the
  last question before the join, so a link that would not let the caller in anyway says why instead. Who is a member
  already gets the membership back whatever the flag says.
- `410 invite_expired` or `410 invite_used_up` when accepting an invite: the code was right but is of no use any more, so
  ask for a new one. 30 days after its expiry an invite is deleted, a revoked one at once, and its code answers
  `404 invite_not_found` like one that never existed, also to a member who accepts again.
- `409 last_admin`: the role change would leave the tenant without a tenant admin. Role changes of one tenant lock its
  row and run one after the other, so two admins who demote each other at once cannot both succeed.
- `429 invite_creation_busy` with `Retry-After`: the organization has made `INVITES_PER_HOUR_MAX` invites in the last hour
  (100), revoked ones not counted. Without a limit an admin could make so many admin invites that a demotion, which deletes
  them, would run into the time limit of the database and fail every time. Now at most 72,000 can be open, an hour's worth
  for each hour of the 30 days an invite may last.
- `429 role_change_busy` with `Retry-After`: the organization has used up its `ROLE_CHANGES_PER_DAY_MAX` role changes of
  the last 24 hours (100). Each is an event of about 830 bytes that the broker keeps for 30 days and the audit log for good.
  A limit per hour would not do: 100 an hour in the three organizations of one user fill the stream of all organizations in
  three weeks, 100 a day take 2 % of it. They are counted by their events in the outbox, in the transaction of the change;
  setting the role a member already has counts for nothing. Only making somebody an admin is refused. Taking the role away
  always works, or one admin could use the day up and could not be removed.
- `403 forbidden` on a tenant's admin endpoints (invites, member list, role change) also when the token still says
  `tenant-admin` but the membership no longer does: the old token of a demoted admin cannot undo the demotion. Nor can a
  code they made earlier: the demotion also revokes their admin invites that still had uses left.
- `413 payload_too_large` for a body over 16 KiB, `415 unsupported_media_type` for a body in a media type the service
  does not read (it reads JSON).
- `403 email_not_verified`, `409 tenant_limit_reached` (with `limit`), `429 tenant_creation_busy` and
  `503 tenant_creation_paused` (both with `Retry-After`), `409 slug_taken`: the limits on creating tenants, below.

### Suspended tenants

The platform admin suspends a tenant that misbehaves instead of deleting it: a suspension can be undone and keeps the
ledger and the audit trail. A suspended tenant can be read but not changed: tenants answers `403 tenant_suspended` to
creating an invite, accepting one, a share join and a role change. Its admins can still revoke an invite, whose code would
work again after a reactivation. markets and trading learn it from `TenantSuspended` and refuse their own changes;
withdrawals stay possible so members can take their credits out. Its organization in the identity provider stays
enabled, so the members' tokens keep naming it. Each status change counts up `statusVersion`, so a consumer that
receives an older event after a newer one ignores it.

### Limits on creating tenants

Every tenant costs each service a database schema and the identity provider an organization, so creating one is open
to any signed-in user but limited in layers, the cheapest refusal first and nothing written on any refusal:

1. The token's `email_verified` must be `true`: every tenant takes a real mailbox.
2. `TENANT_CREATION=closed` pauses creation altogether (`503`, `Retry-After: 300`), e.g. during a wave of spam.
3. At most `TENANT_CREATIONS_PER_HOUR_MAX` tenants in the last hour across the platform (`429`, `Retry-After` until
   one of them is an hour old).
4. At most `TENANTS_PER_USER_MAX` tenants created by one user, suspended ones included (`409`).
5. Reserved slugs (`admin`, `api`, `www`, `chance`, ...) are answered like a taken slug.

Both counts are repeated inside the creating transaction, under one advisory lock for the whole platform: creations run
one after the other there, so requests that come together, at any instance, pass no more often than the limits allow.

Created tenants and every one of these refusals are counted (`tenants_created_total` and
`tenant_creation_refused_total` by reason, see "Metrics"), so a wave of new tenants or of attempts can be seen.

The gateway adds a rate limit per client address on `POST /v1/tenants`. On its own it is coarse (a NAT or a faculty
network shares one address, and every gateway replica counts by itself), which is why the service keeps its own
limits.

### Two locks between tenants

Memberships and invites of all tenants share two tables, so a query that forgets its tenant would show everybody's. Two
things have to fail before that happens:

1. The queries name the tenant, which comes from the checked token, the invite or the share link.
2. PostgreSQL checks it again with row-level security (`migrations/006_row_level_security.sql`). Each statement on the
   two tables runs in a transaction that says whose rows it is about: one tenant's, one user's own, one invite code's,
   or the platform's (counting members, deleting old codes). Without that it finds nothing and may write nothing.
   Outside a larger transaction this costs a read three more short round trips.

The policies hold the owner of the tables as well, but never a superuser or a role with `BYPASSRLS`, so the service's
role must be neither; it logs a warning at start if it is one (with the `compose.yaml` here it is). A later migration
that changes rows of these tables has to set `app.tenant_id` too, or it changes none.

## Events

The contract is [`contracts/asyncapi.yaml`](contracts/asyncapi.yaml) (AsyncAPI 3.0); what a consumer has to know is in
[`contracts/README.md`](contracts/README.md).

| Event | Written when |
|---|---|
| `si.chance.tenants.TenantCreated.v1` | a user creates a tenant |
| `si.chance.tenants.MemberJoined.v1` | a user creates a tenant (`via` `created`), accepts an invite or joins through a share link (`via` says which; `marketId` names the shared market) |
| `si.chance.tenants.MemberRoleChanged.v1` | a tenant admin changes a member's role |
| `si.chance.tenants.TenantSuspended.v1`, `si.chance.tenants.TenantReactivated.v1` | the platform admin suspends or reactivates a tenant (`statusVersion` counts the changes; `reason` with a suspension) |

Each event is a CloudEvent 1.0 on NATS JetStream, in the stream `TENANTS` under `chance.tenants.<Event>.<tenantId>`.
The use case writes it to the `outbox` table in the transaction of the change itself, and a relay inside the service
publishes the table's rows in order and marks them (transactional outbox). A change therefore never lands without its
event, and no event goes out for a change that was rolled back. With several replicas (a rolling update runs two) only
one relay publishes at a time: its claim holds a PostgreSQL advisory lock until its transaction ends, and the claims of
the others come back empty meanwhile, so a tenant's events keep their order. The service starts without the broker;
until NATS answers, the events wait in the table. A publish waits at most 3 s for the connection and 5 s for the
acknowledgement, less than the time after which PostgreSQL ends a transaction without a statement (twice
`DATABASE_STATEMENT_TIMEOUT_MS`, at least 10 s). If it does end one, the batch is rolled back and goes out again under the same ids.

`STREAM_MAX_AGE_DAYS` (30 days by default) is how long the stream keeps a message and also how long the table keeps a
published row; older rows are deleted, at most once an hour, and invites that expired more than 30 days ago with them. Every service of
the platform sets the same value, so one that is deployed later still finds the older events, `TenantCreated` above all.

The broker has one store for the streams of all services. `STREAM_MAX_MIB` (128 MiB, room for over 100 000 events) is
reserved in it for `TENANTS`, and is also all that this stream can take: a flood of events here never stops another
service from publishing. A full stream refuses new events rather than dropping old ones that a consumer may not have read
yet. They wait in the table and go out once the max age has made room or the value is raised. An existing stream takes a
changed value of either setting the next time the service connects.

After every failed publish the service looks after the stream before it tries again. A broker that lost its disk therefore
gets the stream back without a restart of the service, and the events that waited go out. Those published before are gone
from the broker, though; whoever had not read them yet has missed them.

## Identity provider

The database decides who belongs where; Keycloak follows it (ADR-054). No request writes to Keycloak: creating a tenant,
accepting an invite and changing a role write, in the transaction of the change, an item to the queue table
`identity_sync` (`tenant/<id>` or `member/<userId>`, one row per key). A worker inside the service claims the due
items and makes Keycloak match the rows as they are by then:

- `tenant/<id>`: the tenant's organization exists, enabled, with the groups `tenant-admin` and `trader` and the
  tenant's status in the attribute `status`.
- `member/<userId>`: for each membership, the user is in that organization and in exactly the group of the role.

The organization stays enabled while its tenant is suspended (ADR-066). Keycloak 26.8.2 puts only enabled
organizations into the `organization` claim (`OrganizationMembershipMapper`, `isEligibleForClaim`), and every tenant
API needs the tenant in the token, so a disabled organization would lock its members out of reads and withdrawals too.
The services refuse a suspended tenant's changes from `TenantSuspended` on; the attribute `status` marks it on the
sign-in page. An organization that an earlier version disabled is enabled again on its next sync. Updating an existing
organization reads its whole representation first, because the admin API's `PUT` replaces it.

The organization's name and alias are the tenant id (the alias is what the token's `organization` claim carries); the
tenant's name is its description. The attributes `displayName` (the tenant's name) and `status` (`active` or
`suspended`) are for the sign-in page's organization picker, which does not see the description. The worker talks to
Keycloak's admin API as the realm's `tenants` service account, under the policy of "Outgoing calls".

Every call is idempotent, so running an item twice does no harm. A Keycloak outage therefore never fails a
change: the items wait and are tried again, sooner while Keycloak is unavailable (1 s, doubling up to 5 min) and
every 5 min, logged as an error with the status, when it refuses (a missing permission does not fix itself). Once a day
such a line has `needsPerson: true`. So does the one about an organization that somebody renamed in Keycloak, whose name
and alias have to stay the tenant's id: it is looked up by its name. A user's other organizations do not wait for one that
fails. A member whose account was deleted in Keycloak is no such case: nothing can be written
for them, so the item is finished with a warning.
`GET /v1/me` answers `identityPending: true` while the user's item is queued; until then a new token may lack the
membership.

Once a day everything goes into the queue, whether it changed or not: every tenant with a member and every user with a
membership. A tenant without members has left: its organization was deleted by hand and must not come back, neither by
this check nor by one that was queued before. So
what somebody changed in Keycloak by hand, or what a restore of its database took back, is put right although nothing
changed here. One instance queues them (the table `identity_checks` holds the time of the last such day), each due at some
moment of the next six hours. A check only reads as long as Keycloak is right. It waits behind every change, does not count as
`identityPending`, and one that Keycloak refuses is logged for a person and left to the next day. It never removes a
membership that only Keycloak has. After a restore of Keycloak's database, two statements check everything at once; the
second one goes as soon as the log says "Queued the daily check", a minute or two after the first:

```sql
UPDATE shared.identity_checks SET queued_at = '-infinity';
UPDATE shared.identity_sync SET due_at = now() WHERE routine;
```

The claim leases an item for two minutes, so with several replicas only one works on a key, and the items of an
instance that died come back when the lease ends. A change that arrives while its key is being worked on gets a new
version: finishing the old run does not remove it, so it is done next. Each claim also gets a new fencing token
(`lease_token`), and an item is finished or failed only with the token of its last claim, so an instance that was too
slow for its lease can neither remove the item nor end the lease of the one that took it over. It queues the key once
more instead: its last calls may have put what it read minutes ago over the newer role in Keycloak. A trigger issues the
token (`migrations/008_identity_sync_fencing.sql`), so the claims of an earlier version get one too while an update runs
both; what that version itself ends late is not checked until its last instance is gone.

A version from before the daily check takes its rows for changes that wait, and tells everybody for hours that the
organization is still being set up. After a rollback to one:

```sql
DELETE FROM shared.identity_sync WHERE routine;
```

## Outgoing calls

The calls to Keycloak and to markets run under one policy per side (`src/adapters/http/resilience.ts`, cockatiel), from
the outside in:

1. **Concurrency limit:** `OUTGOING_CONCURRENCY` calls at the same time (10). One more is refused at once and answered
   as "unavailable": a slow side takes these ten at most, never every request.
2. **Retry:** up to `OUTGOING_ATTEMPTS` (3) for what may pass soon: a network error, a timeout, `429` and `5xx`. The
   pauses grow from `OUTGOING_RETRY_INITIAL_MS` to `OUTGOING_RETRY_MAX_MS` with jitter and are never shorter than the
   answer's `Retry-After`. No attempt starts later than `OUTGOING_BUDGET_MS` after the call began, so a side that stays
   silent gets two attempts of 3 s and only fast failures get all three. Any other refusal is a result and is never
   repeated.
3. **Circuit breaker:** it opens when more than half of the last 20 attempts failed (from the fifth on), so also for a
   side that fails now and then, not only in a row. For `OUTGOING_CIRCUIT_OPEN_MS` (10 s) every call then fails at once;
   after that two trial calls have to pass.
4. **Timeout per attempt:** `KEYCLOAK_TIMEOUT_MS` or `MARKETS_TIMEOUT_MS`; it ends the request itself.

Every one of these calls may be repeated: the question to markets changes nothing, and each write to Keycloak first
reads what is there. The gateway never repeats a request, so attempts do not multiply.

## Configuration

Settings come from environment variables, in Kubernetes from the chart's ConfigMap; the service refuses to start with a
message naming every one that is missing or invalid.

The settings marked secret come from files (ADR-064): with `SECRETS_DIR` set, every file in that directory is a setting,
its name the variable and its content the value, without a line break at the end. A file wins over a variable of the
same name, and without `SECRETS_DIR` everything comes from the environment, as in a local run and in the tests. A
directory or a file that cannot be read stops the start. [`src/secret-files.ts`](src/secret-files.ts) does this and is
the same in every Node service of the platform.

In Kubernetes these files are the Secret `tenants-env`, which the chart mounts read-only at `/run/secrets/app`, open to
root and the service's group only. So no secret is in the environment of the process, where child processes and
anything that prints the environment would get it. The workflow `cluster` of
[`deployments`](https://github.com/RSO-ekipa10/deployments) makes the Secret from the organization secret `TENANTS_ENV`.
Kubernetes brings a changed value into the files of a running Pod, but the service reads them only at start: the same
workflow restarts the Deployment when a value has changed, and whoever changes the Secret by hand restarts it with
`kubectl rollout restart deployment/tenants -n prod`.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `SECRETS_DIR` | none | no | The directory with the secret settings as files, one per key; the chart sets it to where it mounts the Secret |
| `APP_ENV` | `production` | no | `local` allows in-memory replacements for the database, NATS and the identity provider |
| `PORT` | `8080` | no | HTTP port |
| `METRICS_PORT` | `9464` | no | Port of the listener that serves `GET /metrics` (1 to 65535); never the same as `PORT` (see "Metrics") |
| `LOG_LEVEL` | `info` | no | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. Set here it stays; the chart leaves it to `runtime.json`, which can change it at any time |
| `SERVICE_VERSION` | `unknown` | no | The running version, in every log line (`version`), in the metric `service_info` and in the traces. The image sets it itself, from its build argument `VERSION` (the commit) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | no | Where the traces go, e.g. `http://tempo:4318`: the base address of a receiver of OTLP over HTTP. Without it none are sent (see "Traces") |
| `DATABASE_URL` | required | yes | `postgres://` connection string of the service's own database; without it (local only) the data stays in memory |
| `DATABASE_POOL_MAX` | `5` | no | Connections in the pool (1 to 50) |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `5000` | no | The longest one statement may take, waits for a row lock included (100 to 60000); migrations have none, but wait no longer than 2 s for a table in use, and the start tries again |
| `MAX_REQUESTS_IN_FLIGHT` | `100` | no | Requests in progress at the same time; one more is refused (1 to 10000) |
| `MAX_REQUESTS_IN_FLIGHT_PER_TENANT` | half of `MAX_REQUESTS_IN_FLIGHT` | no | How many of those may belong to one organization; one more is answered 429 (1 to `MAX_REQUESTS_IN_FLIGHT`) |
| `MAX_EVENT_LOOP_DELAY_MS` | `500` | no | The mean event-loop delay of the last second above which every request but a probe is refused (20 to 10000) |
| `NATS_URL` | required | no | `nats://` or `tls://` address of the NATS server; without it (local only) the events are only logged |
| `TENANTS_PER_USER_MAX` | `3` | no | Tenants one user may create, whatever their status (1 to 100) |
| `TENANT_CREATIONS_PER_HOUR_MAX` | `20` | no | Tenants created across the platform in the last hour (1 to 10000) |
| `TENANT_CREATION` | `open` | no | `closed` pauses creating tenants |
| `INVITES_PER_HOUR_MAX` | `100` | no | Invites of one organization in the last hour (1 to 10000) |
| `ROLE_CHANGES_PER_DAY_MAX` | `100` | no | Role changes of one organization in the last 24 hours (1 to 10000) |
| `RUNTIME_CONFIG_DIR` | none | no | The mounted directory of `runtime.json` (the log level) and `flags.json` (see "Feature flags"); the chart sets it. Without it the level stays that of the start and every flag keeps its default |
| `RUNTIME_CONFIG_POLL_MS` | `10000` | no | How often the files are read besides the watch (1000 to 3600000) |
| `OUTBOX_POLL_MS` | `300` | no | How long the relay waits before it looks at an empty outbox again (50 to 60000) |
| `STREAM_MAX_AGE_DAYS` | `30` | no | Max age of the `TENANTS` stream and how long the outbox keeps a published row (1 to 365 days); the same in every service |
| `STREAM_MAX_MIB` | `128` | no | The room of the `TENANTS` stream in the broker's store, in MiB (1 to 1024). The broker reserves it, so the streams of all services have to fit into the store together |
| `IDENTITY_SYNC_POLL_MS` | `500` | no | How long the identity-sync worker waits before it looks at a queue with nothing due again (50 to 60000) |
| `KEYCLOAK_URL` | required | no | Keycloak, without a path (in the cluster `http://identity:8080`); without it (local only) the identity provider is a fake in memory |
| `KEYCLOAK_REALM` | required with `KEYCLOAK_URL` | no | The realm of the organizations (`chance`) |
| `KEYCLOAK_CLIENT_ID` | required with `KEYCLOAK_URL` | no | The confidential client whose service account manages the organizations (`tenants`) |
| `KEYCLOAK_CLIENT_SECRET` | required with `KEYCLOAK_URL` | yes | Its client secret |
| `KEYCLOAK_TIMEOUT_MS` | `3000` | no | How long one attempt of a call to Keycloak may take: an admin API call of the identity sync, or the request for the service token that a share join needs for markets (100 to 60000) |
| `MARKETS_BASE_URL` | required | no | markets, asked about share links (in the cluster `http://markets:8080`); without it (local only) every share join answers 503 |
| `MARKETS_ADMISSION_CLIENT_ID` | required with `KEYCLOAK_URL` and `MARKETS_BASE_URL` | no | The client of the calls to markets (`tenants-markets`); never the admin client above, whose token the Admin API accepts |
| `MARKETS_ADMISSION_CLIENT_SECRET` | required with `KEYCLOAK_URL` and `MARKETS_BASE_URL` | yes | Its client secret (identity's `TENANTS_MARKETS_CLIENT_SECRET`) |
| `MARKETS_TIMEOUT_MS` | `3000` | no | How long one question to markets may take, from sending it to its answer; the service token comes before it, under `KEYCLOAK_TIMEOUT_MS` (100 to 60000) |
| `OUTGOING_CONCURRENCY` | `10` | no | Calls to Keycloak, and as many to markets, at the same time (1 to 1000); this and the next five: see "Outgoing calls" |
| `OUTGOING_ATTEMPTS` | `3` | no | Attempts per call, the first one included (1 to 10) |
| `OUTGOING_RETRY_INITIAL_MS`, `OUTGOING_RETRY_MAX_MS` | `250`, `2000` | no | The first and the longest pause between attempts (1 to 10000, 1 to 60000) |
| `OUTGOING_BUDGET_MS` | `6000` | no | How long after its start a call may begin another attempt (0 to 60000) |
| `OUTGOING_CIRCUIT_OPEN_MS` | `10000` | no | How long an open circuit refuses every call (100 to 600000) |
| `AUTH_JWKS_URL` | required | no | JWKS of the identity provider, for the token signatures |
| `AUTH_ISSUER` | required | no | Expected `iss` of the tokens |
| `AUTH_AUDIENCE` | required | no | Expected `aud` of the tokens |
| `AUTH_ROLES_CLAIM` | `realm_access.roles` | no | Claim path of the realm roles; only `platform-admin` counts from there |
| `AUTH_TENANT_CLAIM` | `organization` | no | Claim of the organization, whose alias is the tenant id; the token holds one, and its group `/tenant-admin` or `/trader` in `organization.<alias>.groups` is the tenant role |
| `SHUTDOWN_DELAY_MS` | `5000` (`0` when `APP_ENV=local`) | no | How long the service keeps serving after SIGTERM, with readiness at `503`, before it closes (0 to 15000; see "Shutdown") |

With `APP_ENV=local` the three `AUTH_` settings default to a Keycloak on `http://localhost:8081` (realm `chance`,
audience `chance`); tokens are verified there too.

**Changing the log level** needs no restart in the cluster. `LOG_LEVEL` is a runtime key there (ADR-037): the chart
renders its value `runtime` into `runtime.json` of a ConfigMap of its own, and the service follows the mounted file
([`src/adapters/config/log-level-file.ts`](src/adapters/config/log-level-file.ts)). One line among the settings of tenants in
`apps/values.yaml` of [`deployments`](https://github.com/RSO-ekipa10/deployments) does it, about a minute after Argo CD has
seen it: `"runtime.LOG_LEVEL": debug`. A level that does not exist is refused by the chart, and in a file made by hand it
changes nothing and gets a warning.

## Feature flags

| Flag | Kind | Off means | Default | Gone by |
|---|---|---|---|---|
| `share-links` | release | A share link brings nobody new into the organization: `403` `share_links_not_enabled`. Members stay, and get their membership back as before | off | 2027-03-31 |

The use case asks one port, "is this on for this user in this organization?", with the organization of the link and the user
of the verified token. Behind it is [OpenFeature](https://openfeature.dev) with a file in
[flagd's format](https://flagd.dev/reference/flag-definitions/), read and decided inside the process (ADR-073), so a share
join still waits for nobody but markets.

**Switching it on.** In the cluster that is one line for tenants in `apps/values.yaml` of
[`deployments`](https://github.com/RSO-ekipa10/deployments), through a pull request:

```yaml
  tenants:
    flags:
      share-links: { onFor: [0193f1c2-7a4e-7c3b-9d51-2f6a8b0c4e11] }   # these organizations only
```

The next organization goes into the same list, `share-links: on` is for all, and without the line it is off for all. The chart
renders its value `flags` into a ConfigMap of its own, so no Pod restarts:

- **When it counts:** Kubernetes brings the change into the Pod within about a minute; the service reads the file at once, or
  after `RUNTIME_CONFIG_POLL_MS` when the watch misses it. One log line says what the flag was and what it is now (`A feature
  flag changed`).
- **When the file is broken, missing or lacks the flag,** the last valid one stays, with one line in the log. A service that
  starts without a valid file takes the default above.
- **What the chart refuses:** a flag, variant, rule or id it does not know, a flag without a `kind` and an `owner`, and a
  release flag without the day it `expires`. Without quotes, YAML reads `off` as `false`, which is refused as well.
  `state: DISABLED` is flagd's word for "the default in the code", so it is not taken either.

**When it goes.** Once share links are on for all organizations and nobody wants them back, the question leaves
`src/usecases/share-join.ts`, and with it the flag and the `403`. After the day in the table every pull request in `deployments`
fails its check. The chart takes no flag it does not know, so the order is: `defaultVariant: "on"` here, then the line out of
`deployments`, and only then the flag out of this repository.

**A new flag** is a line in `src/usecases/flags.ts`, the question in its use case, and its definition in `helm/values.yaml`,
`helm/values.schema.json` and `local-runtime/flags.json`; `tests/chart-flags.test.ts` holds them together.

## Logs

JSON lines on standard output, those of a request with its correlation, tenant and user ids. Whoever reads an invite
code can join its tenant, so a request is logged without its query string and without codes: `/v1/invites/:code/accept`,
and `:hidden` for any other part of a path that has 16 or more characters and is no UUID, since a mistyped address holds
the code as well (`src/logger.ts`). A proxy in front writes its own access log: a code is safe from that one only in the
body.

`needsPerson: true` stands in the error line of a change that the identity provider refuses (a role missing at this service's
client, say): it is tried again every five minutes, but until somebody repairs the cause the member's tokens stay as they are.

## Metrics

The service counts and times its requests: rate, errors and duration of the HTTP API in the Prometheus text format.
The names, the labels and the port are the same in every Node service of the platform, so one dashboard reads them
all; they come from one module, [`src/adapters/metrics/metrics.ts`](src/adapters/metrics/metrics.ts) (prom-client 15).

| Series | Type | Labels |
|---|---|---|
| `http_requests_total` | counter | `method`, `route`, `status_code`, `tenant` |
| `http_request_duration_seconds` | histogram, prom-client's default buckets (5 ms to 10 s) | `method`, `route`, `status_code`; no `tenant`, since each combination is 14 series and anybody can create a tenant |
| `db_pool_connections` | gauge | `state`: `total` (all the pool holds, at most `DATABASE_POOL_MAX`) or `idle` (not in use) |
| `db_pool_waiting_clients` | gauge | none |
| `service_info` | gauge, always 1 | `version`: the commit that runs, or `unknown` |
| `tenants_created_total` | counter | none |
| `tenant_creation_refused_total` | counter | `reason`: `email_not_verified`, `tenant_creation_paused`, `tenant_creation_busy`, `tenant_limit_reached` or `slug_taken` |
| `outbox_oldest_event_age_seconds` | gauge | none |
| `process_*`, `nodejs_*` | prom-client's default process metrics | |

- **Where.** `GET /metrics` on `METRICS_PORT` (9464), a listener of its own that answers `404` to every other path.
  The API port never serves `/metrics`, so the gateway cannot route to it. The listener starts with the service and
  closes with it. Every service has the same default, so two of them started on one machine need different ports.
- **`route`** is the route's template (`/v1/tenants/:id/members`), or `unmatched` for a path no route matches and for
  the `400` and `414` that Fastify answers before it looks for a route (a URL that does not decode, a path parameter
  that is too long; counted with a duration of 0). An id or a raw URL never becomes a label value, so the number of
  series stays bounded.
- **`tenant`** is the tenant of the token the service verified, or `none`: no token, a token that was turned down, or
  one that names no organization. It is never read from a header or the body.
- **Errors** are the `status_code` values from 400 up. The duration runs from the arrival of the request to the end
  of its answer, the token check included.
- **`499`** is a request whose connection closed before its answer was complete: a closed browser, or the gateway that
  gave up after its 30 s. Its duration ends there, so the slowest requests are in the histogram too. Its span has no
  status but the error `aborted`.
- **Not counted** is the bare `503` that Fastify sends to a request which still arrives over an open connection while the
  service closes; only the traces have it.
- **The database pool** is read at every scrape, so the three series show it as it is at that moment. Waiting clients
  above 0 mean that requests queue for a connection: the pool is the bottleneck, too small or its connections held
  too long. Without a database (`APP_ENV=local` and no `DATABASE_URL`) the series are absent.
- **The outbox age** says whether the events get out. It is 0 or below a second as a rule; while it grows, the other
  services hear nothing of new organizations, members and roles. The database is asked at every scrape, so the age
  also grows while the relay hangs, and the series is missing while the database does not answer.
- **Created tenants and refusals** are this service's own two counters, counted by `POST /v1/tenants` once the use
  case has answered; the `reason` is the code of the refusal (see "Limits on creating tenants"). A request without a
  token or with a body the schema turns away is in neither. Every reason is there from the start with 0, so a rate
  over it is defined before the first refusal.
- **In the chart** the port is the value `metrics.port`: rendered as `METRICS_PORT`, as the container port `metrics`
  and into the Pod annotations `prometheus.io/scrape: "true"`, `prometheus.io/port` and `prometheus.io/path: /metrics`,
  where Prometheus finds its target. The Service does not expose it, and rendering fails when it equals
  `service.port`. With `networkPolicy.enabled`, only the namespace `networkPolicy.metrics.namespace` (`monitoring`)
  reaches the port.

## Traces

A trace shows one request on its way through the services and where its time went. The service takes part with
OpenTelemetry (ADR-072); the folder [`src/adapters/tracing`](src/adapters/tracing/tracing.ts) is the same in every Node
service of the platform.

| Span | Made for | Attributes besides the status |
|---|---|---|
| `PUT /v1/tenants/:id/members/:userId/role` | each request, from its arrival to the end of its answer; one that Fastify refuses before it looks for a route (a URL that does not decode, a path parameter that is too long, a request while the service closes) is named `POST` alone | `http.request.method`, `http.route`, `http.response.status_code`, `tenant.id` (of the checked token) |
| `POST markets` | each attempt of a call to Keycloak or markets | `http.request.method`, `server.address`, `server.port`, `http.response.status_code` |
| `INSERT shared.outbox`, `SELECT set_config`, `COMMIT` | each statement: what it does and to which table, or which function it calls | `db.system.name`, `db.operation.name`, `db.collection.name` |
| `publish si.chance.tenants.TenantCreated.v1` | each attempt to publish an event, in the trace of the request that wrote it | `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name` (the subject), `messaging.message.id` (the event's) |
| `pool.connect` | the wait for a connection of the pool before a transaction; long ones mean that the pool is the bottleneck | `db.system.name` |
| `identity-sync tenant`, `identity-sync member` | each item of the identity sync, a trace of its own | none |

- **Where they go.** To `OTEL_EXPORTER_OTLP_ENDPOINT` with OTLP over HTTP, in batches every 2 s and beside the requests.
  Without it nothing is sent and the SDK is not loaded, but the trace of a caller (the W3C header `traceparent`) still
  goes on to Keycloak and markets, so the service leaves no hole between two others.
- **Through the outbox.** The table keeps the `traceparent` of the request that wrote the event (column `traceparent`), and
  the relay publishes the event in that trace, whenever it gets to it. The message has a `traceparent` of its own as a
  header beside `Nats-Msg-Id`, never in the event, so a consumer can go on with the trace and none has to. An event
  written without a trace, or by a version before the column, goes out without the header.
- **From the log to the trace.** Every log line of a request has `trace_id` and `span_id`; the logger adds them, not the
  code that logs. So has a line written while an item of the identity sync is worked on.
- **All are kept**, unless the caller's `traceparent` says that its trace is not (the sampled flag).
- **A store that is slow or gone** costs no request anything: at most 2048 spans wait, a batch is given up after 5 s and
  the shutdown waits 2 s for the last one. The log has one line when it starts and one when it is over, with the number of
  spans in the batches that were lost.
- **What is left out.** A failed span has the code or the class of the error (`error.type`), never its message: PostgreSQL
  repeats the value it could not read. No span has a statement or its values, a URL, a header, a user id or anything else a
  caller wrote: the paths hold invite codes and user ids. The ready-made instrumentations record most of these by
  themselves, and the one for `pg` needs a loader hook in an ES module, which is why the few hooks here are the service's
  own.
- **No span** for the probes, for `/metrics` and for the polls of the background loops.
- **In the chart** the address is the value `tracing.endpoint`, empty by default and rendered as
  `OTEL_EXPORTER_OTLP_ENDPOINT` when it is not. With it, the NetworkPolicy opens the way to its port in the namespace
  `networkPolicy.egress.tracesNamespace` (`monitoring`); the store may need a rule that lets this namespace in.

## Shutdown

On SIGTERM (Kubernetes) or SIGINT the service stops in two parts, so a rolling update fails no request that was already
on its way:

1. **Drain.** From the signal on, `GET /health/ready` answers `503 shutting_down`. For `SHUTDOWN_DELAY_MS` (5 s by
   default) the service keeps serving and its loops keep running: the time Kubernetes needs to take the Pod out of the
   Service's endpoints.
2. **Close.** It stops taking connections and finishes the requests in flight, closes the metrics listener, then stops
   the outbox relay and the identity-sync worker (each finishes the batch or item it is on), closes NATS and the
   database pool, sends the last traces, and exits with `0`. A step that fails, or closing that takes more than 10 s after the delay, exits
   with `1`.

A second signal changes nothing. The chart's `terminationGracePeriodSeconds: 30` leaves room for the longest delay
(15 s) plus the 10 s of closing before Kubernetes kills the process.

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start
```

That keeps everything in memory, only logs the events and keeps the organizations in a fake identity provider. With the
PostgreSQL 18 and the NATS of `compose.yaml` the data survives a restart and the events reach the stream; the migrations in
`migrations/` run at start:

```bash
docker compose up -d
APP_ENV=local DATABASE_URL=postgres://tenants:tenants@localhost:5432/tenants NATS_URL=nats://localhost:4222 \
  RUNTIME_CONFIG_DIR=local-runtime npm start
```

The feature flags of this run are in `local-runtime/flags.json`, where share links are on for everybody. The file can be edited
while the service runs. Without `RUNTIME_CONFIG_DIR` they are off, as in the first example.

## Tests

```bash
npm run lint                     # ESLint, including the layer rules below
npm run typecheck
npm test                         # unit, web, contract and chart tests; npm test -- --coverage for the coverage report
npm run test:integration         # PostgreSQL 18 and NATS in Testcontainers (needs Docker): migrations, constraints, races, the identity-sync queue, the traces
```

The pipeline runs the integration tests on every pull request too, except for the next one.

`npm run test:integration` also holds a test of the Keycloak adapter against a real Keycloak with the realm of the
`identity` repository. It is skipped unless that Keycloak runs (`docker compose up -d --build` in `identity/`) and
`KEYCLOAK_TEST_URL` (e.g. `http://localhost:8081`), `KEYCLOAK_TEST_CLIENT_SECRET` (the `tenants` client's secret),
`KEYCLOAK_TEST_ADMIN_USERNAME` and `KEYCLOAK_TEST_ADMIN_PASSWORD` (the bootstrap admin, which makes a test user) are
set; `identity/compose.yaml` has the local values. It removes what it created, and fails when it cannot.

`tests/outages.test.ts` starts the service itself (`src/main.ts`) while the identity provider, markets, the database or the
store for the traces hang, fail or are gone: small servers on local ports, so it needs no Docker. It is the test that notices a limit nobody
switched on or a setting that never arrives.

The web tests sign real tokens with a key pair made at start and run the whole application with `app.inject`, so the
token checks are the production ones; only the JWKS download is left out. The contract tests fail when a route is
registered that `contracts/openapi.yaml` does not list (or the other way round), when an answer does not match the
schema the contract gives it, or when an event that the use cases write does not match `contracts/asyncapi.yaml`.

Two things that no test runs are checked by their text. `tests/web/metrics-wiring.test.ts` reads the metrics lines of
`src/main.ts`, which is outside the coverage. `tests/chart.test.ts` reads the chart's files for the metrics port, the
address of the traces and the mounted Secret: the chart lints and renders without the scrape annotations, the port name,
the NetworkPolicy rule or the variable, and nothing else would notice that Prometheus has stopped scraping, that the
traces go nowhere or that the secrets are back in the environment.

## Layout (Clean Architecture)

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | Entities, rules and event builders, no I/O | nothing outside the domain |
| `src/usecases` | One class per use case, the ports (interfaces); `ReconcileIdentity` runs in the worker, never in a request | the domain |
| `src/adapters` | The PostgreSQL and in-memory stores, the migration runner, NATS, the outbox relay, the identity-sync worker, Keycloak and an in-memory identity provider, the markets client, the watcher of a mounted file with the log level and the feature flags in such files, the metrics and the tracing module, the clock and the id generator | use cases and domain |
| `src/web` | Fastify routes, problem details | use cases and domain |
| `migrations` | Versioned SQL files, applied once each at start; an applied file is never edited | |
| `src/main.ts` | Composition root: configuration, adapters, use cases, server | everything |
| `src/config.ts`, `src/secret-files.ts` | The settings: read and checked once at start | the defaults that adapters define |
| `src/shutdown.ts` | The shutdown: drain, delay, the closing steps in order, the hard limit; its steps come in from `main.ts`, so it is tested with fake timers | the logger port |
| `helm` | Chart with dev and prod values and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage and chart checks; a push to `main` also builds the image once
and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). A push to `main` also releases the version: the pipeline writes the commit and the image digest into the repository
[`deployments`](https://github.com/RSO-ekipa10/deployments), from where Argo CD brings them into the namespace `prod`, runs
the smoke test and has a failed version taken back. The image is pinned by digest (`image.digest`): the Pods run
exactly the image that was built and tested, whatever happens to the tag.

An update begins with a canary (`templates/canary.yaml`, ADR-075; `deployments` turns it on): one Pod of the new version gets a
share of the real requests for a minute. A judge beside the service repeats the smoke test and counts the answers with 5xx.
Only then does the Deployment get the version; when the canary fails, it stays as it was. A Pod whose smoke test fails from
the start gets no request at all, since the Service sends them only to Pods whose containers are all ready.

In `prod` a NetworkPolicy closes the Pods in both directions. In come the gateway, Prometheus and the smoke test; out go
calls to PostgreSQL, NATS, `identity` and `markets`, traces, and questions to the cluster's DNS. Everything else is shut, the
internet and the metadata address of the node included, so whoever took over a Pod could not call out. A service that
tenants is to call from now on needs its line in `networkPolicy.egress.apps`.

`AUTH_ISSUER` in `helm/values-prod.yaml` is empty on purpose: the pipeline fills in `https://<public host>/realms/chance`
from the organization variable `PUBLIC_HOST`, the one public host name all services share. A version without it stops
at start with "AUTH_ISSUER is required", so the old Pods go on serving and the version is taken back, instead of
answering every token with 401.

## Notes for the next services

Traps this service ran into, each handled in the file named. They hold for any service built the same way.

- **Fastify's Ajv coerces types.** The query strings need that (`coerceTypes: "array"`), but a body field `"5"` would pass as
  the number 5 and the slug `false` as a text, so the bodies have a validator without it (`src/web/validators.ts`).
- **The format `uuid` of ajv-formats takes `urn:uuid:<id>` too**, PostgreSQL does not: a 500 that anybody could cause. The
  format is defined anew in the same file.
- **pg returns `bigint` and `count(*)` as strings**: the queue versions and the admin count go through `Number(...)`
  (`src/adapters/postgres/postgres-store.ts`).
- **The in-memory store swaps a transaction's draft in at commit**, so every method that writes outside a transaction
  (the queue's claim, complete and fail) runs on the same promise chain as the transactions, or the commit overwrites
  its write (`src/adapters/memory/memory-store.ts`).
- **`INSERT ... ON CONFLICT DO UPDATE` evaluates column defaults for the row it does not insert**: `EXCLUDED.version`
  holds a fresh `nextval`, so the update reuses it instead of drawing a second number. Versions are only compared for
  equality; tests compare them, never expect consecutive numbers.
- **A lease needs a column of its own** (`lease_until`): in the due time, the next enqueue of the key would reset it and
  a second worker could start on the same key (`migrations/002_identity_sync.sql`).
- **`SELECT ... FOR UPDATE` on a parent row also blocks inserts of its children**, through their foreign key's share
  lock: a join waits while a role change of that tenant holds the tenant row. `FOR NO KEY UPDATE` would not block it.
- **jose's remote key set** throws `JWKSTimeout`, `JWKSInvalid`, its bare `JOSEError` (a status other than 200, a body
  that is no JSON) and fetch's `TypeError` when it cannot get the keys: a 503. `JWKSNoMatchingKey` is the token's
  fault: a 401. Only the key resolver is wrapped, since the same classes also come from the token checks
  (`src/web/auth.ts`).
- **Keycloak's organization group calls are not idempotent**: joining a group the user is in answers 409, leaving one
  the user is not in answers 400. The adapter reads the member's groups first and changes only what differs
  (`src/adapters/keycloak/keycloak-identity-provider.ts`).
- **cockatiel's open circuit throws `BrokenCircuitError` and its bulkhead `BulkheadRejectedError`**, which no network
  check matches: they are classified as unavailable on their own. A refused cached token is retried without counting
  against the breaker. While half-open, the breaker takes an error it does not handle for a success, so a bulkhead
  inside it could close the circuit; it goes outside.
- **`new Date("2026-02-30T00:00:00.000Z")` is a valid date in V8** (March 2): a cursor time counts only when
  `toISOString()` gives back the same text (`src/usecases/support.ts`).
- **Fastify answers a path parameter over `maxParamLength` (default 100) with a bare 414** before the schema and the
  error handler run; the limit is set above what a valid id can be encoded to (`src/web/app.ts`). Its other early
  errors reach `frameworkErrors`, not the error handler (`src/web/problems.ts`).
- **Fastify logs the raw URL of every request**, the ones no route matches too, and at `LOG_LEVEL=trace` the bytes of a
  request that Node cannot parse (`err.rawPacket`): an own `req` and `err` serializer decide what stays
  (`src/logger.ts`).
- **`/\p{Cs}/u` matches half of a surrogate pair only**: JSON can carry `"\ud800"` alone, which PostgreSQL refuses or
  turns into a replacement character; `/\p{Cc}/u` finds NUL, which a `text` column cannot hold at all.
- **Signal listeners with `process.once`**: after the first signal a second one finds no listener and Node ends the
  process at once, in the middle of the shutdown. `src/shutdown.ts` registers them with `on` and ignores repeats.
