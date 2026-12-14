import { defineHandler } from 'nitro/h3'
import { getLogger } from 'evlog/nitro/v3'
import { c8yManifest } from 'c8y-nitro/runtime'

// Ignore one trailing slash (except for the root path '/').
function normalizePath(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

const probePaths = new Set(
  [c8yManifest.livenessProbe?.httpGet?.path, c8yManifest.readinessProbe?.httpGet?.path]
    .filter((path): path is string => Boolean(path))
    .map(normalizePath),
)

// Drops the wide event of liveness and readiness probe requests. evlog attaches
// the request logger in its `request` hook (before any middleware) and emits after
// the response, so discarding here is in time. A probe request that records an
// error is still logged (`discard()` keeps events with errors).
//
// Workaround: c8y-nitro cannot add probe paths to evlog's `exclude` without
// replacing the user's `exclude` from evlog.config.ts. Delete this middleware once
// evlog supports extending the user's config: https://github.com/evloghq/evlog/issues/1371
export default defineHandler((event) => {
  if (probePaths.has(normalizePath(event.url.pathname))) {
    getLogger(event)?.discard()
  }
})
