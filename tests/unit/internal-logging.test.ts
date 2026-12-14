import { log } from 'evlog'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRealtimeLogger, logJobFailure, toLoggableError } from '../../src/utils/internal/logging'

const SECRET = 'Basic c2VjcmV0LXRva2Vu'

// A raw @c8y/client rejection with request headers on the response.
function c8yRejection() {
  return {
    res: {
      status: 401,
      statusText: 'Unauthorized',
      url: 'https://t1.example.com/inventory/managedObjects',
      headers: { authorization: SECRET },
      config: { headers: { Authorization: SECRET } },
    },
    data: { error: 'security/Unauthorized', message: 'Invalid credentials!', info: 'https://cumulocity.com/docs' },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('toLoggableError', () => {
  it('returns an Error as is', () => {
    const error = new TypeError('boom')
    expect(toLoggableError(error)).toBe(error)
  })

  it('keeps only allowlisted fields of a { res, data } rejection', () => {
    const error = toLoggableError(c8yRejection()) as Error & { status?: number, internal?: unknown }

    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe('Invalid credentials!')
    expect(error.status).toBe(401)
    expect(error.internal).toEqual({ code: 'security/Unauthorized', statusText: 'Unauthorized' })
    expect(JSON.stringify({ ...error, message: error.message, stack: error.stack })).not.toContain(SECRET)
  })

  it('falls back to the HTTP status when the body has no message', () => {
    expect(toLoggableError({ res: { status: 503 } }).message).toBe('HTTP 503')
  })

  it('wraps anything else in an Error', () => {
    expect(toLoggableError('nope').message).toBe('nope')
    expect(toLoggableError(42).message).toBe('42')
  })
})

describe('logJobFailure', () => {
  it('logs names and the upstream message, never request headers', () => {
    const output = vi.spyOn(console, 'error').mockImplementation(() => {})
    const logged = vi.spyOn(console, 'log').mockImplementation(() => {})

    logJobFailure('sync-abc', 'sync', 'scheduled', c8yRejection())

    const printed = [...output.mock.calls, ...logged.mock.calls].flat().map(String).join('\n')
    expect(printed).toContain('task-job-failed')
    expect(printed).toContain('sync-abc')
    expect(printed).toContain('Invalid credentials!')
    expect(printed).not.toContain(SECRET)
  })

  it('takes the message from an Error', () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => {})

    logJobFailure('job', 'task', 'immediate', new Error('failed'))

    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      action: 'task-job-failed',
      job: { name: 'job', run: 'immediate' },
      task: { name: 'task' },
      message: 'failed',
    }))
  })
})

describe('createRealtimeLogger', () => {
  it('drops debug messages', () => {
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(log, level).mockImplementation(() => {}))

    createRealtimeLogger('t1').debug('consumer socket open')

    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled()
    }
  })

  it('puts an Error argument under error', () => {
    const error = vi.spyOn(log, 'error').mockImplementation(() => {})
    const cause = new Error('pump failed')

    createRealtimeLogger('t1').error('realtime consumer pump failed', cause)

    expect(error).toHaveBeenCalledWith({
      action: 'realtime',
      tenant: { id: 't1' },
      message: 'realtime consumer pump failed',
      error: cause,
    })
  })

  it('maps info and warn, and keeps only primitives in details', () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => {})
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})

    const logger = createRealtimeLogger('t1')
    logger.info('started')
    logger.warn('retrying', { headers: { authorization: SECRET } }, 3, 'x')

    expect(info).toHaveBeenCalledWith({ action: 'realtime', tenant: { id: 't1' }, message: 'started' })
    expect(warn).toHaveBeenCalledWith({
      action: 'realtime',
      tenant: { id: 't1' },
      message: 'retrying',
      details: ['[object Object]', 3, 'x'],
    })
  })
})
