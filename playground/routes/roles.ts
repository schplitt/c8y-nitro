import { defineEventHandler } from 'nitro/h3'
import { c8yRoles, c8yManifest } from 'c8y-nitro/runtime'
import { useLogger } from 'c8y-nitro/utils'

export default defineEventHandler((event) => {
  useLogger(event).set({ action: 'list-roles', roles: { count: Object.keys(c8yRoles).length } })
  return {
    roles: c8yRoles,
    manifest: c8yManifest,
  }
})
