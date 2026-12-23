# Contracts of the tenants service

These files come first; the code follows them, and the tests fail as soon as the two disagree. Every request and answer
shows an example, errors with the exact text of the service; the tests hold the examples against the schemas.

| File | Describes |
|---|---|
| `openapi.yaml` | OpenAPI 3.1: the HTTP endpoints, the bearer JWT, errors as `application/problem+json`, cursor pages |
| `asyncapi.yaml` | AsyncAPI 3.0: the events TenantCreated, MemberJoined, MemberRoleChanged, TenantSuspended and TenantReactivated |

## Consuming the events

- **Stream and subjects.** NATS JetStream, stream `TENANTS` with the subjects `chance.tenants.>`. Each event goes to
  `chance.tenants.<Event>.<tenantId>`, so a consumer picks one event for all tenants
  (`chance.tenants.MemberJoined.*`) or everything of one tenant (`chance.tenants.*.<tenantId>`).
- **Format.** The message body is a complete CloudEvent 1.0 in structured JSON: `specversion`, `id`, `source`,
  `type`, `subject`, `time`, `datacontenttype` and `data`, plus the extensions `tenantid`, `correlationid` and
  `causationid`.
- **At least once.** The same event can arrive twice. Its `id` (a UUIDv7, also in the header `Nats-Msg-Id`) is the
  key: record it in the transaction of your own change and skip an id you have seen.
- **Order.** One tenant's events come in the order they were written. Nothing is promised across tenants.
- **How long.** The stream keeps an event 30 days (`STREAM_MAX_AGE_DAYS`, the same value in every service). A
  consumer that connects for the first time reads from the start of the stream; events older than that are gone.
- **Tenant.** Read it from `tenantid`.
- **Change.** New fields are optional, so ignore the ones you do not know. A breaking change gets a new type
  (`...TenantCreated.v2`), published beside the old one until the consumers have moved.
- **Types.** `si.chance.tenants.TenantCreated.v1`, `si.chance.tenants.MemberJoined.v1`,
  `si.chance.tenants.MemberRoleChanged.v1`, `si.chance.tenants.TenantSuspended.v1`,
  `si.chance.tenants.TenantReactivated.v1`.
- **Personal data.** None: users appear by their id, never by name or e-mail.
