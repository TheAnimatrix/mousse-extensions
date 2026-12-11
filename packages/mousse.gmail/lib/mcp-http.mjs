// A small Streamable HTTP MCP client: one per Gmail account, talking to Google's Gmail MCP server.
// It initializes once, keeps the Mcp-Session-Id the server hands out (Google's server is stateless today and sends
// none), reads plain JSON and SSE answers, refreshes the token once on 401 and starts a new session once on 404.

export const PROTOCOL_VERSION = '2025-06-18'

/** Reads JSON-RPC messages from an SSE body and returns the answer to `id`. */
export function readSse(body, id) {
  const events = String(body).replace(/\r\n?/g, '\n').split('\n\n')
  let last
  for (const event of events) {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data) continue
    let message
    try {
      message = JSON.parse(data)
    } catch {
      continue
    }
    for (const item of Array.isArray(message) ? message : [message]) {
      if (item && (item.result !== undefined || item.error !== undefined)) {
        if (item.id === id) return item
        last = item
      }
    }
  }
  return last
}

export class McpHttpClient {
  /**
   * @param {{ url: string, getToken: (opts?: { force?: boolean }) => Promise<string>, fetch?: typeof fetch, clientInfo?: object }} opts
   */
  constructor({ url, getToken, fetch = globalThis.fetch, clientInfo = { name: 'mousse-gmail', version: '2.0.0' } }) {
    this.url = url
    this.getToken = getToken
    this.fetch = fetch
    this.clientInfo = clientInfo
    this.sessionId = undefined
    this.protocolVersion = undefined
    this.ready = undefined
    this.nextId = 1
  }

  async post(payload, token) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`
    }
    if (this.sessionId) headers['mcp-session-id'] = this.sessionId
    if (this.protocolVersion) headers['mcp-protocol-version'] = this.protocolVersion
    const res = await this.fetch(this.url, { method: 'POST', headers, body: JSON.stringify(payload) })
    const session = res.headers.get('mcp-session-id')
    if (session) this.sessionId = session
    const text = await res.text()
    if (payload.id === undefined) return { status: res.status, text }
    let message
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) message = readSse(text, payload.id)
    else {
      try {
        message = text ? JSON.parse(text) : undefined
      } catch {
        message = undefined
      }
    }
    return { status: res.status, text, message }
  }

  /** Sends a request, refreshing the token once on 401. */
  async send(method, params) {
    const payload = { jsonrpc: '2.0', id: this.nextId++, method, params }
    let answer = await this.post(payload, await this.getToken())
    if (answer.status === 401) answer = await this.post(payload, await this.getToken({ force: true }))
    return answer
  }

  async initialize() {
    if (!this.ready) {
      this.ready = (async () => {
        const answer = await this.send('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: this.clientInfo })
        if (answer.status >= 400 || !answer.message?.result) return answer
        this.protocolVersion = answer.message.result.protocolVersion ?? PROTOCOL_VERSION
        await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, await this.getToken())
        return undefined
      })().catch((err) => {
        this.ready = undefined
        throw err
      })
    }
    const failed = await this.ready
    if (failed) this.ready = undefined
    return failed
  }

  /**
   * Calls a tool. Resolves to { status, message, text }: `message` is the JSON-RPC answer when there was one.
   * HTTP failures are returned, not thrown, so the caller can explain them; network failures throw.
   */
  async callTool(name, args) {
    const failed = await this.initialize()
    if (failed) return failed
    let answer = await this.send('tools/call', { name, arguments: args })
    if (answer.status === 404 && this.sessionId) {
      this.sessionId = undefined
      this.protocolVersion = undefined
      this.ready = undefined
      const again = await this.initialize()
      if (again) return again
      answer = await this.send('tools/call', { name, arguments: args })
    }
    return answer
  }
}
