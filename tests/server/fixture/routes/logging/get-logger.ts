import { defineHandler } from 'nitro/h3'
import { EvlogError, getLogger, log, parseError, useLogger } from 'c8y-nitro/utils'

// getLogger(event) must return the same request logger as useLogger(event),
// and the plain re-exports must be usable from c8y-nitro/utils.
export default defineHandler((event) => {
  const logger = getLogger(event)

  logger?.set({ action: 'test-get-logger', user: { id: 'user_321' } })

  log.info({ action: 'test-global-log' })

  return {
    sameLogger: logger !== undefined && logger === useLogger(event),
    parsed: parseError(new EvlogError({ message: 'boom', status: 418 })).status,
  }
})
