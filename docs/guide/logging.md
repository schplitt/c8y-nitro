# Logging

`c8y-nitro` builds on [evlog](https://www.evlog.dev) for **structured, wide-event logging**. `c8y()` registers evlog for you: there is nothing to add to `nitro.config.ts`, and the service name on every event is your manifest name.

Use structured wide events everywhere: in routes, and also in Nitro plugins, tasks and background code. The global `log`, which is not tied to a request or a unit of work, is an escape hatch for the rare case where neither `useLogger` nor `createLogger` fits, such as a one-off startup notice. Anything that runs more than once must use wide events built with `useLogger` or `createLogger`.

## The Wide-Event Model

Every request produces **one** log event. You do not write log lines along the way; you add fields to that one event, and evlog emits it when the response is sent, with method, path, status, duration and any error already filled in.

```ts
import { defineEventHandler } from 'nitro/h3'
import { useLogger, useUser } from 'c8y-nitro/utils'

export default defineEventHandler(async (event) => {
  const log = useLogger(event)

  const user = await useUser(event)
  log.set({ action: 'process-order', user: { id: user.userName } })

  const order = await loadOrder(event)
  log.set({ order: { id: order.id, items: order.items.length } })

  return { success: true }
})
```

The emitted event then holds `action`, `user.id`, `order.id` and `order.items` next to the request data. Searching for every failed order of one user is a single query.

Rules for good fields:

- **Group related fields** under one key: `user: { id }`, `order: { id, total }`, `device: { id, type }`. `log.set()` merges plain objects recursively, so later calls add to the same group.
- **Pick fields by hand.** Log ids, counts, flags and states. Never pass a whole request body, a whole Cumulocity response, or a whole user object.
- **Never log credentials**: passwords, tokens, `Authorization` headers, tenant service user credentials, API keys.
- Add an `action` key that names what the request does, so events are easy to group.

## Do and Don't

| Don't                                                      | Do                                                                                                        |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `console.log(...)`, `console.error(...)`                   | `useLogger(event).set({ ... })` in a request, the `createLogger()` event of your unit of work outside one |
| `throw new Error('Not found')`                             | `throw createError({ status: 404, message, why, fix })` from `c8y-nitro/utils`                            |
| `createError` from `nitro/h3` or `h3`                      | `createError` from `c8y-nitro/utils`                                                                      |
| `log.set({ body: await readBody(event) })`                 | `log.set({ order: { id: body.id, items: body.items.length } })`                                           |
| `log.set({ user })` with the full user, or any credentials | `log.set({ user: { id: user.userName } })`                                                                |
| Raw upstream payloads in `message` or `why`                | Raw upstream payloads in `createError({ internal: { ... } })`                                             |
| Many `log.info()` lines that tell a story                  | One wide event with `log.set()` calls                                                                     |
| Global `log.info(...)` in a plugin, task or recurring job  | Fields on the wide event of the unit of work: one `createLogger()` per unit, `emit()` once at its end     |

## Request-Scoped Logging

### `useLogger(event)`

Returns the wide-event logger of the current request. It accepts **either** the `H3Event` of a handler **or** the `ServerRequest` returned by Nitro's `useRequest()`. With `experimental.asyncContext: true` you can reach the logger deep in the call stack without passing the event around:

```ts
import { useRequest } from 'nitro/context'
import { useLogger } from 'c8y-nitro/utils'

function deepHelper() {
  const log = useLogger(useRequest())
  log.set({ step: 'deep-helper' })
}
```

`useLogger` throws when no logger is attached to the request.

### Typed Fields

Pass a type to get autocomplete and catch typos. Fields are deeply partial, so you can still set them in several calls:

```ts
interface OrderFields {
  user: { id: string }
  order: { id: string, total: number }
}

const log = useLogger<OrderFields>(event)
log.set({ user: { id: 'u1' } }) // ok
log.set({ order: { total: 99 } }) // ok
log.set({ ordr: { id: '42' } }) // type error
```

### `getLogger(event)`

Same logger as `useLogger`, but returns `undefined` when no logger is attached to the event (for example when evlog is not registered), where `useLogger` throws:

```ts
import { getLogger } from 'c8y-nitro/utils'

const log = getLogger(event)
log?.set({ cache: { hit: true } })
```

::: warning
`getLogger` takes the **`H3Event`**, not the `ServerRequest` from `useRequest()`. It reads `event.req.context?.log`, so it still throws a `TypeError` if you pass something without `.req`, such as `useRequest()`. Use `useLogger(useRequest())` for that case.
:::

### Level Methods

The request logger also records messages **inside** the wide event. They do not create separate log lines:

| Method                        | Effect on the Wide Event                                                 |
| ----------------------------- | ------------------------------------------------------------------------ |
| `log.info(message, fields?)`  | Adds an info entry.                                                      |
| `log.warn(message, fields?)`  | Adds a warning entry and raises the event level to `warn`.               |
| `log.error(error, fields?)`   | Captures the error and its details. Raises the level to `error`.         |
| `log.fatal(message, fields?)` | Raises the level to `fatal`. Fatal events are always kept.               |
| `log.debug(message, fields?)` | Adds a debug entry. Never raises the level.                              |
| `log.trace(message, fields?)` | Adds a trace entry. Dropped unless `sampling.rates.trace` is configured. |
| `log.setLevel(level)`         | Sets the event level explicitly.                                         |

Prefer `log.set()` for data; use the level methods for things that happened along the way. You do not need `log.error()` for errors you throw: a thrown error is captured in the event automatically.

## Structured Errors

Always use `createError` from `c8y-nitro/utils` (re-exported from evlog). Never `throw new Error(...)` and never the `createError` from Nitro or h3. The evlog error is captured in the wide event **and** serialized into a structured JSON response, and `why` and `fix` tell the caller what went wrong and what to do.

```ts
import { defineEventHandler } from 'nitro/h3'
import { createError, useLogger } from 'c8y-nitro/utils'

export default defineEventHandler(async (event) => {
  const log = useLogger(event)
  log.set({ action: 'payment', user: { id: 'user_123' } })

  throw createError({
    code: 'PAYMENT_DECLINED',
    message: 'Payment failed',
    status: 402,
    why: 'Card declined by issuer (insufficient funds)',
    fix: 'Try a different payment method or contact your bank',
    link: 'https://<your-docs>/payments/declined',
  })
})
```

### What Is Sent to the Client vs Kept on the Server

**Everything except `internal` and `cause` is serialized into the HTTP response** and is therefore visible to the caller. `message` and `status` are top-level fields of the JSON body; `code`, `why`, `fix`, `link` and `data` sit under the body's `data` key. `internal` and `cause` stay in your logs.

| Field      | In HTTP Response? | Use It For                                                                 |
| ---------- | :---------------: | -------------------------------------------------------------------------- |
| `message`  |        Yes        | Short, safe summary of what went wrong.                                    |
| `status`   |        Yes        | HTTP status code (default `500`).                                          |
| `code`     |        Yes        | Stable, machine-readable id (e.g. `'PAYMENT_DECLINED'`) clients branch on. |
| `why`      |        Yes        | Human-readable cause. **Safe to expose**; no secrets here.                 |
| `fix`      |        Yes        | What the caller can do about it.                                           |
| `link`     |        Yes        | Docs URL with more detail.                                                 |
| `data`     |        Yes        | Extra payload for the client, merged into the response `data`.             |
| `cause`    |    No (logged)    | The original `Error` you caught.                                           |
| `internal` |    No (logged)    | **Backend-only** diagnostics: raw upstream payloads, ids, internal state.  |

### Do Not Leak Internal System Errors

The most common mistake is putting an upstream failure into `message` or `why`, which sends it straight to the caller. Put raw Cumulocity core responses, database errors and tenant internals into `internal`. They are logged for debugging but never reach the client.

```ts
try {
  await doUpstreamThing()
} catch (cause) {
  throw createError({
    status: 502,
    message: 'Upstream request failed', // safe and generic: this is what the caller sees
    why: 'Cumulocity core did not respond successfully',
    fix: 'Retry later',
    cause: cause as Error,
    internal: {
      // never exposed, only in the wide log event
      upstreamStatus: (cause as any)?.res?.status,
      upstreamBody: (cause as any)?.data,
    },
  })
}
```

> `@c8y/client` rejects with plain `{ res, data }` objects rather than `Error` instances on HTTP failures. Normalize those into a `createError` at your boundary and keep the raw `{ res, data }` in `internal`.

### `parseError` and `EvlogError`

`parseError(error)` reads any error (an `EvlogError`, an ofetch `FetchError` or its parsed body, an h3 error, any other `Error`) into `{ message, status, code?, why?, fix?, link?, data?, raw }`. Use it when you call another service and want its structured error fields:

```ts
import { parseError } from 'c8y-nitro/utils'

try {
  await callOtherService() // e.g. an ofetch call that rejects with a FetchError
} catch (error) {
  const { status, code, why } = parseError(error)
  log.set({ upstream: { status, code, why } })
}
```

`EvlogError` is the class `createError` returns. To check whether a caught value is one, use `EvlogError.isEvlogError(error)` rather than `instanceof`: when two copies of evlog are installed, `instanceof` silently returns `false`.

## Logging Outside a Request

### Plugins, Tasks and Background Work: `createLogger`

Tasks, scheduled jobs and other background code have no request event. For them, **you define the unit of work** (one job run, one batch, one sync of a tenant), create one logger for it with `createLogger()`, add fields as the work progresses, and call `emit()` once when the unit ends. Do not emit per message or per hook call: if a handler runs as part of a larger unit, add fields to that unit's logger, and if it runs inside a request, add them to the request's event:

```ts
import { createLogger } from 'c8y-nitro/utils'

export async function processSubscriptionRenewal(tenantId: string) {
  const log = createLogger({ action: 'subscription-renewal', tenant: { id: tenantId } })

  try {
    log.set({ subscription: { id: 'sub_123', plan: 'pro' } })
    log.set({ result: 'renewed' })
  } catch (error) {
    log.error(error as Error)
    throw error
  } finally {
    log.emit()
  }
}
```

::: warning `log.fork()` is not available
evlog's `log.fork(label, fn)` runs work in a child logger that outlives the response, but evlog only attaches it in some framework integrations. Its Nitro v3 integration, which `c8y-nitro` uses, does not, so `log.fork` is `undefined` on the request logger. Use `createLogger()` as shown above.
:::

### Escape Hatch: `log`

The global `log` is not tied to a request or a unit of work: each call stands alone. The object form `log.info({ ... })` emits its own standalone structured event; the tagged form `log.info('tag', 'message')` writes a plain tagged line. It is an escape hatch for the rare case where you cannot build a wide event with `useLogger` or `createLogger`, such as a one-off startup notice. Anything recurring must not use `log`: add fields to the request's event, or to the wide event of the unit of work you defined with `createLogger()`. If you do use `log`, use the object form:

```ts
import { log } from 'c8y-nitro/utils'

log.info({ action: 'startup', cache: { warmed: true, entries: 120 } })
```

The tagged form `log.info('tag', 'message')` is the last resort. Inside a request, never use `log`: add fields to the request's wide event instead.

Events from the global `log` skip the `evlog:enrich` and `evlog:drain` Nitro hooks. They have no `microservice` field and reach only the drains set in `evlog.config.ts` or in evlog plugins, not drains you attach with a Nitro hook.

## Configuration

To change evlog settings, create an `evlog.config.ts` in your project root. Import `defineEvlog` from `evlog`, which is a dependency of `c8y-nitro` (add it to your own `package.json` if your package manager does not hoist it):

```ts
// evlog.config.ts
import { defineEvlog } from 'evlog'
import { createTraceContextEnricher } from 'evlog/enrichers'

export default defineEvlog({
  sampling: {
    rates: { info: 25 }, // keep 25% of successful requests
    keep: [{ status: 400 }, { duration: 1000 }], // always keep errors and slow requests
  },
  redact: {
    paths: ['**.apiKey'],
  },
  enrich: createTraceContextEnricher(),
})
```

How it combines with what `c8y-nitro` sets:

- `c8y()` passes one option to evlog: `env.service` (your manifest name). It **replaces** `env.service` in `evlog.config.ts`.
- Liveness and readiness probe requests produce no wide event: `c8y-nitro` drops them itself. A probe request that records an error is still logged.
- `c8y()` does not set `exclude` (or `include`), so evlog uses the values from your file, as evlog documents. The other settings in the file apply too, including `drain`, `enrich` and `keep`, which run next to the `evlog:*` Nitro hooks.

Short notes on common settings:

- **Drains** send events to an external backend. Set `drain` in the file, for example `createOTLPDrain()` from `evlog/otlp`. Adapters for Axiom, Datadog, Sentry and others live under `evlog/*`.
- **Sampling**: `sampling.rates` drops a share of events per level; `sampling.keep` always keeps matching events (status, duration, path).
- **Redaction** is on by default when `NODE_ENV` is `production` and off otherwise. The built-in rules mask emails, card numbers, IBANs, IPv4 addresses, phone numbers, JWTs and bearer tokens, and the values of keys ending in `password`, `passwd`, `secret` or `token` (case-insensitive). The `apiKeys`, `privateKey` and `urlPassword` rules are opt-in via `redact.builtins`. A key such as `apiKey` is **not** masked by default: add it to `redact.paths`. Sensitive request headers (`authorization`, `cookie`, `x-api-key` and similar) are filtered out of the headers passed to enrichers and drains. Redaction is a safety net, not a reason to log secrets.

### Trace Context

`createTraceContextEnricher()` from `evlog/enrichers` (shown above) reads the W3C `traceparent` header and adds `traceContext`, `traceId` and `parentSpanId` to the event, so you can correlate logs with traces from other services.

### The `microservice` Field

`c8y-nitro` adds a `microservice` object to every request event:

```json
{
  "microservice": {
    "name": "my-service",
    "version": "1.0.0",
    "provider": { "name": "..." },
    "contextPath": "my-service"
  }
}
```

The values come from your manifest.

## AI Coding Agents

Copy this block into your project's `AGENTS.md` (or `CLAUDE.md`) so coding agents log correctly in your `c8y-nitro` service:

```md
<!-- c8y-nitro-logging:start -->
## Logging (c8y-nitro + evlog)

- evlog is already registered by `c8y()`. Do not run `evlog init` and do not add evlog to `nitro.config.ts`.
- Import logging helpers from `c8y-nitro/utils`: `useLogger`, `getLogger`, `createLogger`, `createError`, `log`, `parseError`.
- Log structured data. One wide event per request: `const log = useLogger(event)`, then `log.set({ ... })` with grouped fields such as `user: { id }`, `order: { id, total }`.
- Pick fields by hand. Never log whole request bodies, whole upstream responses, credentials, tokens or `Authorization` headers.
- Never use `console.log` or `console.error`.
- Never `throw new Error(...)` and never use `createError` from `nitro/h3` or `h3`. Use `createError` from `c8y-nitro/utils` with `message`, `status`, `why` and `fix`.
- Everything in `createError` except `internal` and `cause` is sent to the client (`message` and `status` top-level, the rest under `data`). Put raw upstream payloads and internal details in `internal`.
- `getLogger(event)` takes the H3Event. It returns `undefined` when no logger is attached, but throws a `TypeError` for `useRequest()`. Use `useLogger(useRequest())` with `experimental.asyncContext`.
- Structured wide events everywhere, also outside a request: in tasks, jobs and background work, define the unit of work (one job run, one batch), create one `createLogger({ action: '...', ... })` for it, `log.set(...)` as it progresses, and `log.emit()` once when it ends. Never emit per message or per hook call. `log.fork()` is not available in c8y-nitro.
- The global `log` is an escape hatch for rare one-off notices (e.g. a single startup line) where a structured event is not possible or not needed. Anything recurring MUST use structured events. If you use `log`, prefer `log.info({ action: '...', ... })` over `log.info('tag', 'message')`.
- Configure evlog in `evlog.config.ts` with `defineEvlog` from `evlog`. c8y-nitro sets `env.service` (it replaces the file's value) and drops probe requests itself; everything else in the file, including `exclude`, applies.
<!-- c8y-nitro-logging:end -->
```

evlog also publishes general agent skills. Install them with `npx skills add https://www.evlog.dev`, or run `npx evlog agents`, which writes evlog's conventions into `AGENTS.md` and installs the skills. Keep the block above next to them: it covers what is specific to `c8y-nitro`.

::: danger Do not run `evlog init`
`evlog init` registers the evlog framework integration in your project. `c8y()` already does that, so running it would register evlog a second time.
:::
