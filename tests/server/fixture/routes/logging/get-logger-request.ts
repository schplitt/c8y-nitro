import { defineHandler } from 'nitro/h3'
import { useRequest } from 'nitro/context'
import { getLogger } from 'c8y-nitro/utils'
import type { HTTPEvent } from 'nitro/h3'

// getLogger reads event.req.context, so the ServerRequest from useRequest()
// (no `.req`) throws a TypeError. Guards the documented caveat.
export default defineHandler(() => {
  try {
    getLogger(useRequest() as unknown as HTTPEvent)
    return { threw: false }
  } catch (error) {
    return { threw: true, typeError: error instanceof TypeError }
  }
})
