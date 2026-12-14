import type { HTTPEvent } from 'nitro/h3'
import type { ServerRequest } from 'nitro/types'
import { createError as _createError } from 'evlog'
import { useLogger as _useLogger } from 'evlog/nitro/v3'

export { createLogger } from 'evlog'

/**
 * Global logger that is not tied to a request or a unit of work: each call
 * stands alone. The object form `log.info({ ... })` emits its own standalone
 * structured event; the tagged form `log.info('tag', 'message')` writes a plain
 * tagged line.
 *
 * This is an **escape hatch** for the rare case where you cannot build a wide
 * event, such as a one-off startup notice. Prefer wide events everywhere:
 * `useLogger(event).set({ ... })` in a request; in tasks and background code,
 * define the unit of work (one job run, one batch) and build one
 * `createLogger({ ... })` event for it, emitted once when the unit ends.
 * Anything recurring must use those. If you use `log`, use the object form.
 *
 * @example
 * log.info({ action: 'startup', cache: { warmed: true } })
 *
 * @see https://www.evlog.dev
 */
export { log } from 'evlog'

/**
 * Returns the request logger attached to an `H3Event`. Returns `undefined`
 * when no logger is attached to the event (for example when evlog is not
 * registered), where `useLogger` throws.
 *
 * Takes the `H3Event`, **not** the `ServerRequest` from `useRequest()`: it
 * reads `event.req.context?.log`, so it still throws a `TypeError` if you pass
 * something without `.req`, such as the `ServerRequest` from `useRequest()`.
 * Use `useLogger(useRequest())` for that.
 *
 * @example
 * const log = getLogger(event)
 * log?.set({ cache: { hit: true } })
 */
export { getLogger } from 'evlog/nitro/v3'

/**
 * Reads any error (an `EvlogError`, an ofetch `FetchError` or its parsed body,
 * an h3 error, any other `Error`) into the flat shape
 * `{ message, status, code?, why?, fix?, link?, data?, raw }`. `internal` never
 * appears in the result.
 *
 * @example
 * try {
 *   await callOtherService() // e.g. an ofetch call that rejects with a FetchError
 * }
 * catch (error) {
 *   const { message, status, why } = parseError(error)
 * }
 */
export { parseError } from 'evlog'

/**
 * The error class `createError` returns. Check a caught value with
 * `EvlogError.isEvlogError(error)`, not `instanceof`: when two copies of evlog
 * are installed, `instanceof` silently returns `false`. Then read `status`,
 * `code`, `why`, `fix`, `link` and `internal` from it.
 *
 * @example
 * if (EvlogError.isEvlogError(error) && error.status === 404) { ... }
 */
export { EvlogError } from 'evlog'

/**
 * Types for typing helpers that take a logger or build error options.
 * `RequestLogger<T>` is the logger interface; `ErrorOptions` is the input of
 * `createError`; `EvlogErrorData` is the `data` payload of a serialized error.
 */
export type { ErrorOptions, EvlogErrorData, RequestLogger } from 'evlog'

/**
 * Returns the request-scoped wide-event logger for the current request.
 *
 * Accepts **either** an `H3Event` (as received by a route handler) **or** the
 * `ServerRequest` returned by Nitro's `useRequest()` — both carry the same
 * request context, so `useLogger(event)` and `useLogger(useRequest())` are
 * equivalent.
 *
 * evlog's own `useLogger` only accepts an `H3Event` and reads the logger from
 * `event.req.context.log`; `useRequest()` returns that `ServerRequest` directly
 * (no `.req`), which would throw. This wrapper normalizes both shapes to the
 * `{ req }` event evlog expects, restoring the accept-both behavior.
 *
 * @param eventOrRequest - The current `H3Event` or `ServerRequest` (`useRequest()`).
 * @param service - Optional service name to override the default.
 * @example
 * // In a route handler:
 * const log = useLogger(event)
 *
 * // Deeper in the call stack with experimental.asyncContext enabled:
 * import { useRequest } from 'nitro/context'
 * const log = useLogger(useRequest())
 */
export function useLogger<T extends object = Record<string, unknown>>(
  eventOrRequest: HTTPEvent | ServerRequest,
  service?: string,
) {
  // `useRequest()` returns the ServerRequest (== `event.req`), which has no
  // `.req` of its own. Wrap it so evlog's `event.req.context.log` lookup works.
  const event = 'req' in eventOrRequest ? eventOrRequest : { req: eventOrRequest }
  return _useLogger<T>(event as HTTPEvent, service)
}

/**
 * Create a structured error for a Cumulocity microservice. Always prefer this
 * over Nitro/h3's built-in `createError`: the returned error is captured in the
 * wide log event **and** serialized into the JSON response: `message` and
 * `status` are top-level fields of the body; `code`, `why`, `fix`, `link` and
 * `data` sit under the body's `data` key.
 *
 * ## What the caller sees vs what stays on the server
 *
 * Every field **except `internal` and `cause`** is sent to the client in the
 * HTTP response. `internal` and `cause` are stripped from the response and only
 * ever appear in your logs.
 *
 * | Field      | Sent to client? | Purpose                                                       |
 * | ---------- | :-------------: | ------------------------------------------------------------- |
 * | `message`  |       yes       | Short, safe summary of what went wrong.                       |
 * | `status`   |       yes       | HTTP status code (default `500`).                             |
 * | `code`     |       yes       | Stable machine-readable id (e.g. `'PAYMENT_DECLINED'`).       |
 * | `why`      |       yes       | Human-readable cause — safe to expose, no secrets.            |
 * | `fix`      |       yes       | What the caller can do about it.                              |
 * | `link`     |       yes       | Docs URL with more detail.                                    |
 * | `data`     |       yes       | Extra payload for the client, merged into response `data`.    |
 * | `cause`    |  no (logged)    | The original `Error` you caught.                              |
 * | `internal` |  no (logged)    | Backend-only diagnostics — never reaches the client.          |
 *
 * ## Do NOT leak internal system errors
 *
 * Put anything sensitive or diagnostic (raw Cumulocity core responses, DB
 * errors, tokens, tenant internals) in `internal`, **not** in `message`/`why`.
 * `internal` is logged for debugging but never serialized to the response.
 *
 * @example
 * // User-facing error — every field here is visible to the caller:
 * throw createError({
 *   code: 'PAYMENT_DECLINED',
 *   message: 'Payment failed',
 *   status: 402,
 *   why: 'Card declined by issuer',
 *   fix: 'Try a different payment method',
 *   link: 'https://<your-docs>/payments/declined',
 * })
 *
 * @example
 * // Wrapping an upstream failure — keep the raw payload server-side only:
 * catch (cause) {
 *   throw createError({
 *     status: 502,
 *     message: 'Upstream request failed', // safe, generic — what the caller sees
 *     cause: cause as Error,
 *     internal: { upstreamStatus: cause?.res?.status, upstreamBody: cause?.data },
 *   })
 * }
 *
 * @see https://www.evlog.dev
 */
export const createError = _createError
