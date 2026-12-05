import { getLogger } from '../../logging/appLogger.js'

const log = getLogger('botClient')

export class BotApiError extends Error {
  constructor(message, { status, body }) {
    super(message)
    this.name = 'BotApiError'
    this.status = status
    this.body = body
  }
}

export function createBotClient({ baseUrl, token, fetchImpl = globalThis.fetch }) {
  if (!baseUrl) {
    throw new Error('BOT_API_URL is required')
  }
  if (!token) {
    throw new Error('BOT_API_TOKEN is required')
  }

  async function request(path, { method = 'GET', body } = {}) {
    // Log the path without its query string or ids: it is only a coarse route.
    const route = path.split('?')[0].replace(/\/\d{5,}/g, '/:id')
    const startedAt = Date.now()
    let response
    let text
    try {
      response = await fetchImpl(new URL(path, `${baseUrl}/`), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      text = await response.text()
    } catch (err) {
      log.error({ event: 'web.botapi.unreachable', method, route, durationMs: Date.now() - startedAt, err }, 'Bot API に到達不能')
      throw err
    }
    const payload = text ? JSON.parse(text) : null
    if (!response.ok) {
      log.warn({ event: 'web.botapi.error_response', method, route, status: response.status, durationMs: Date.now() - startedAt }, 'Bot API がエラーを返却')
      throw new BotApiError(`Bot API request failed: ${method} ${path}`, {
        status: response.status,
        body: payload,
      })
    }
    return payload
  }

  return {
    // Generic passthrough required by route-utils.js#callBot (used by
    // control/queue routes and the requireBotPermission fallback), which
    // expect botClient.request(method, path, body) to exist.
    request: (method, path, body) => request(path, { method, body }),
    healthz: () => request('/healthz'),
    // userId (optional) lets the bot report the session of the bot in that
    // user's VC — the same one /control and /queue act on for them.
    state: (guildId, userId) => request(`/state/${encodeURIComponent(guildId)}${userId ? `?userId=${encodeURIComponent(userId)}` : ''}`),
    // intent 'enqueue' asks about adding tracks (import / saved playlist),
    // which may start a new bot in the caller's own VC.
    permission: ({ guildId, userId, intent }) => {
      const search = new URLSearchParams({ guildId, userId })
      if (intent) search.set('intent', intent)
      return request(`/permission?${search.toString()}`)
    },
    control: (guildId, action, body) =>
      request(`/control/${encodeURIComponent(guildId)}/${action}`, { method: 'POST', body }),
    queue: (guildId, action, body) =>
      request(`/queue/${encodeURIComponent(guildId)}/${action}`, { method: 'POST', body }),
    enqueueImport: (guildId, body) =>
      request(`/import/${encodeURIComponent(guildId)}/enqueue`, { method: 'POST', body }),
  }
}
