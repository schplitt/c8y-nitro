import { Client } from '@c8y/client'
import type { ICredentials } from '@c8y/client'
import type { TenantCredentials } from '../types/credentials'
import { defineCachedFunction } from 'nitro/cache'
import type { H3Event } from 'nitro/h3'
import { createError } from './logging'
import type { ServerRequest } from 'nitro/types'
import process from 'node:process'
import { getCurrentUserTenantId } from './internal/tenant'
import { credsEqual } from './internal/common'
import { useRuntimeConfig } from 'nitro/runtime-config'
import { useNitroHooks } from 'nitro/app'
import { useTestingHooks } from './internal/testing'

let prevCredentials: TenantCredentials | null = null
let closeWired = false

// Tests: a new service instance starts without the previous credentials, also
// when late background work wired the close hook to the closed app.
useTestingHooks()?.instanceState?.add(() => {
  prevCredentials = null
  closeWired = false
})

/**
 * Forgets the previous credentials when the app closes, so a new app instance
 * (e.g. a restarted service in tests) emits its first
 * `c8y:tenantCredentialsUpdated` from `null`, like a freshly started service.
 */
function wireClose(): void {
  if (closeWired) {
    return
  }
  closeWired = true
  useNitroHooks().hook('close', () => {
    prevCredentials = null
    closeWired = false
  })
}

function shouldEmitTenantCredentialsUpdated(prev: TenantCredentials | null, next: TenantCredentials): boolean {
  if (!prev) {
    return true
  }

  // Compare per tenant across the union of ids, by VALUE. This fires not only
  // when a tenant is added or removed, but also when an existing tenant's
  // service-user credentials rotate (same id, new password) — which a set-only
  // comparison would miss, leaving long-lived consumers (e.g. pooled realtime
  // clients) with stale auth.
  const tenantIds = new Set([...Object.keys(prev), ...Object.keys(next)])
  for (const tenantId of tenantIds) {
    if (!credsEqual(prev[tenantId], next[tenantId])) {
      return true
    }
  }
  return false
}

/**
 * Fetches credentials for all tenants subscribed to this microservice.\
 * Uses bootstrap credentials from runtime config to query the microservice subscriptions API.\
 * Results are cached based on the configured TTL (default: 10 minutes).\
 * @returns Object mapping tenant IDs to their respective credentials
 * @config Cache TTL can be configured via:
 * - `c8y.cache.credentialsTTL` in the Nitro config (value in seconds)
 * - `NITRO_C8Y_CREDENTIALS_CACHE_TTL` environment variable
 * @example
 * // Get all subscribed tenant credentials:
 * const credentials = await useSubscribedTenantCredentials()
 * const tenantIds = Object.keys(credentials) // ['t12345', 't67890']
 *
 * // Access specific tenant:
 * const tenant1Creds = credentials['t12345']
 *
 * // Invalidate cache:
 * await useSubscribedTenantCredentials.invalidate()
 *
 * // Force refresh:
 * const freshCreds = await useSubscribedTenantCredentials.refresh()
 */
const cachedSubscribedTenantCredentials = defineCachedFunction(async () => {
  // all env vars are enforced to be set
  const subscriptions = await Client.getMicroserviceSubscriptions({
    tenant: process.env.C8Y_BOOTSTRAP_TENANT!,
    user: process.env.C8Y_BOOTSTRAP_USER!,
    password: process.env.C8Y_BOOTSTRAP_PASSWORD!,
  }, process.env.C8Y_BASEURL!)

  // we map them as an object with tenant as key for easier access
  const newCredentials: TenantCredentials = subscriptions.reduce(
    (acc, cred) => {
      if (cred.tenant) {
        acc[cred.tenant] = cred
      }
      return acc
    },
    {} as TenantCredentials,
  )

  wireClose()
  if (shouldEmitTenantCredentialsUpdated(prevCredentials, newCredentials)) {
    useNitroHooks().callHook('c8y:tenantCredentialsUpdated', prevCredentials, newCredentials)
  }

  prevCredentials = newCredentials

  return newCredentials
}, {
  maxAge: useRuntimeConfig().c8yCredentialsCacheTTL ?? 600,
  name: '_c8y_nitro_get_subscribed_tenant_credentials',
  group: 'c8y_nitro',
  swr: false,
})

export const useSubscribedTenantCredentials: (() => Promise<TenantCredentials>) & {
  invalidate: () => Promise<void>
  refresh: () => Promise<TenantCredentials>
} = Object.assign(async (): Promise<TenantCredentials> => {
  const credentials = await cachedSubscribedTenantCredentials()
  prevCredentials = credentials
  return credentials
}, {
  invalidate: cachedSubscribedTenantCredentials.invalidate,
  refresh: async () => {
    await cachedSubscribedTenantCredentials.invalidate()
    const credentials = await cachedSubscribedTenantCredentials()
    prevCredentials = credentials
    return credentials
  },
})

/**
 * Fetches credentials for the tenant where this microservice is deployed.\
 * Uses the C8Y_BOOTSTRAP_TENANT environment variable to identify the deployed tenant.\
 * Returns credentials from the subscribed tenant credentials cache (cached based on configured TTL, default: 10 minutes).
 * @returns Credentials for the deployed tenant
 * @throws {EvlogError} If no credentials found for the deployed tenant
 * @example
 * // Get deployed tenant credentials:
 * const creds = await useDeployedTenantCredentials()
 * const { tenant, user } = creds
 *
 * // Invalidate cache:
 * await useDeployedTenantCredentials.invalidate()
 *
 * // Force refresh:
 * const freshCreds = await useDeployedTenantCredentials.refresh()
 * @note This function is not cached separately. It uses the cache of `useSubscribedTenantCredentials()`. Invalidating or refreshing one will refresh `useDeployedTenantCredentials()`s cache.
 */
export const useDeployedTenantCredentials: (() => Promise<ICredentials>) & {
  invalidate: () => Promise<void>
  refresh: () => Promise<ICredentials>
} = Object.assign(async (): Promise<ICredentials> => {
  const tenant = process.env.C8Y_BOOTSTRAP_TENANT!
  const allCredsPromise = await useSubscribedTenantCredentials()
  if (!allCredsPromise[tenant]) {
    throw createError({
      message: `No credentials found for tenant deployed tenant '${tenant}'`,
      status: 500,
    })
  }
  return allCredsPromise[tenant]
}, {
  invalidate: useSubscribedTenantCredentials.invalidate,
  refresh: async () => {
    await useSubscribedTenantCredentials.refresh()
    return await useDeployedTenantCredentials()
  },
})

/**
 * Fetches credentials for the tenant of the current user making the request.\
 * Extracts the user's tenant ID from the request headers and returns corresponding credentials.\
 * Results are cached in the request context for subsequent calls within the same request.
 * @param requestOrEvent - The H3Event or ServerRequest from the current request
 * @returns Credentials for the user's tenant
 * @throws {EvlogError} If no subscribed tenant credentials found for the user's tenant
 * @example
 * // In a request handler:
 * const userCreds = await useUserTenantCredentials(event)
 * useLogger(event).set({ tenant: { id: userCreds.tenant } })
 *
 * // Credentials are automatically cached for the request duration
 * const sameCreds = await useUserTenantCredentials(event) // Uses cached value
 */
export async function useUserTenantCredentials(requestOrEvent: ServerRequest | H3Event): Promise<ICredentials> {
  const request = 'req' in requestOrEvent ? requestOrEvent.req : requestOrEvent

  // check if we have cached creds in request context
  if (request.context?.['c8y_user_tenant_credentials']) {
    return request.context['c8y_user_tenant_credentials'] as ICredentials
  }

  const tenantId = await getCurrentUserTenantId(requestOrEvent)

  const creds = await useSubscribedTenantCredentials()
  const userTenantCreds = creds[tenantId]
  if (!userTenantCreds) {
    throw createError({
      message: `No subscribed tenant credentials found for user tenant '${tenantId}'`,
      status: 500,
    })
  }

  // cache creds in request context for subsequent calls
  request.context ??= {}
  request.context['c8y_user_tenant_credentials'] = userTenantCreds

  return userTenantCreds
}
