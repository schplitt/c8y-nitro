import type { Logger as RealtimeLogger } from 'c8y-realtime'
import { log } from 'evlog'

// Internal logging helpers for c8y-nitro's own code (not exported from
// c8y-nitro/utils). Library code has no request or unit of work to attach to, so
// it logs with evlog's global `log` in object form.

const MAX_STRING_LENGTH = 200

function smallString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.slice(0, MAX_STRING_LENGTH) : undefined
}

/**
 * Turns any caught value into an `Error` that is safe to put in a log event.
 *
 * evlog serializes a nested object as it is, so a raw `@c8y/client` rejection
 * (`{ res, data }`) would log the whole response, including request headers such
 * as `Authorization`. Only allowlisted small strings are kept.
 *
 * - An `Error` is returned as is.
 * - An object with `res` or `data` becomes an `Error` with the upstream message,
 *   `status` from `res.status`, and `internal: { code, statusText }`.
 * - Anything else becomes `new Error(String(value))`.
 *
 * @param value - The caught value
 */
export function toLoggableError(value: unknown): Error {
  if (value instanceof Error) {
    return value
  }
  if (value && typeof value === 'object' && ('res' in value || 'data' in value)) {
    const { res, data } = value as { res?: unknown, data?: unknown }
    const response = (res && typeof res === 'object' ? res : {}) as Record<string, unknown>
    const body = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
    const status = typeof response.status === 'number' ? response.status : undefined
    const message = smallString(body.message) ?? smallString(body.error) ?? `HTTP ${status ?? 'error'}`
    const error = new Error(message) as Error & { status?: number, internal?: Record<string, string> }
    if (status !== undefined) {
      error.status = status
    }
    const internal: Record<string, string> = {}
    const code = smallString(body.error)
    const statusText = smallString(response.statusText)
    if (code) {
      internal.code = code
    }
    if (statusText) {
      internal.statusText = statusText
    }
    if (Object.keys(internal).length > 0) {
      error.internal = internal
    }
    return error
  }
  return new Error(String(value))
}

function toDetail(value: unknown): string | number | boolean | null | undefined {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  return String(value)
}

/**
 * Adapts c8y-realtime's `Logger` (`level(message, ...args)`) to evlog's global
 * `log` in object form. The library passes the error, if any, as the first extra
 * argument; other arguments go under `details` as primitives only, never as raw
 * objects.
 *
 * @param tenantId - Tenant of the pooled client, added to every event
 */
export function createRealtimeLogger(tenantId: string): RealtimeLogger {
  const forward = (level: 'info' | 'warn' | 'error') =>
    (message: string, ...args: unknown[]) => {
      const [first, ...rest] = args
      const error = first instanceof Error ? first : undefined
      const details = (error ? rest : args).map(toDetail)
      log[level]({
        action: 'realtime',
        tenant: { id: tenantId },
        message,
        ...(error && { error }),
        ...(details.length > 0 && { details }),
      })
    }
  return {
    // No-op on purpose: socket open/close and unhandled-notification chatter
    // must not become standalone (and drained) events.
    debug: () => {},
    info: forward('info'),
    warn: forward('warn'),
    error: forward('error'),
  }
}

/**
 * Logs a failed job run of a `c8yTasks()` registry. Only names and the error:
 * never the payload or context, which may carry tenant data.
 *
 * @param job - Job name
 * @param task - Task name
 * @param run - Whether the failed run was a scheduled tick or the `immediate` first run
 * @param error - What the run threw
 */
export function logJobFailure(job: string, task: string, run: 'scheduled' | 'immediate', error: unknown): void {
  const loggable = toLoggableError(error)
  log.error({
    action: 'task-job-failed',
    job: { name: job, run },
    task: { name: task },
    message: loggable.message,
    error: loggable,
  })
}
