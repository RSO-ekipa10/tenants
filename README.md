# tenants

The tenant registry of **Chance**, where each organization (a *tenant*) runs its own private prediction markets.
This service keeps the organizations, invite codes, memberships and roles.

## Configuration

Settings come from environment variables; the service refuses to start with a clear message when a required one is
missing or invalid. In Kubernetes the non-secret ones come from the chart's ConfigMap and the secret ones from the
Secret `tenants-env`.

| Variable | Default | Secret | Meaning |
|---|---|---|---|
| `APP_ENV` | `production` | no | `local` allows in-memory replacements |
| `PORT` | `8080` | no | HTTP port |
| `LOG_LEVEL` | `info` | no | `fatal`, `error`, `warn`, `info`, `debug` or `trace` |

## Run locally

Node.js 24 is required.

```bash
npm ci
npm run build
APP_ENV=local npm start
```

## Tests

```bash
npm run lint                     # ESLint, including the layer rules below
npm run typecheck
npm test                         # unit and web tests; npm test -- --coverage for the coverage report
```

## Layout (Clean Architecture)

| Folder | Holds | May import |
|---|---|---|
| `src/domain` | Entities, rules and event builders, no I/O | nothing outside the domain |
| `src/usecases` | One class per use case, the ports (interfaces) | the domain |
| `src/adapters` | In-memory versions for tests | use cases and domain |
| `src/web` | Fastify routes, problem details | use cases and domain |
| `src/main.ts` | Composition root: configuration, adapters, use cases, server | everything |
| `helm` | Chart with dev and prod values and a `helm test` smoke test | |

The lint fails when an inner layer imports an outer one.

## Delivery

Pull requests run lint, type check, tests with coverage and chart checks; a push to `main` also builds the image once
and pushes it to Docker Hub. The steps live in the organization's shared workflow; see
[`.github/workflows/ci-cd.yml`](.github/workflows/ci-cd.yml). The Helm deploy to the prod namespace, with its smoke
test and automatic rollback, is switched off for now (`deploy: false`).
