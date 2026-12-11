// A local stand-in for Google: the OAuth token endpoint, the Gmail MCP server and a few Gmail REST routes.
// Tests point the server at it; nothing here talks to Google.
import { createServer } from 'node:http'

export async function startFakeGoogle(options = {}) {
  const state = {
    requests: [], // { path, method, headers, body }
    tokenCalls: [],
    sessions: 0,
    sent: [],
    sse: new Set(options.sse ?? ['search_threads']),
    // Per refresh token: what the token endpoint says.
    tokenErrors: options.tokenErrors ?? {},
    // Per tool name: { status, text } to fail with.
    toolFailures: options.toolFailures ?? {},
    // Access tokens the MCP server treats as expired (401) once.
    expireOnce: new Set(options.expireOnce ?? []),
    dropSessionOnce: options.dropSessionOnce ?? false,
    staleSessions: new Set(),
    sseKeepOpen: options.sseKeepOpen ?? false,
    threadMessages: options.threadMessages ?? [{ id: 'm-first' }, { id: 'm-last' }],
    issued: 0,
    restFailures: options.restFailures ?? {},
    messages: options.messages ?? {}
  }

  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const url = new URL(req.url, 'http://localhost')
    state.requests.push({ path: url.pathname, method: req.method, headers: req.headers, body })
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(value))
    }

    if (url.pathname === '/token') {
      const form = new URLSearchParams(body)
      const refresh = form.get('refresh_token')
      state.tokenCalls.push(refresh)
      const failure = state.tokenErrors[refresh]
      if (failure) return json(400, failure)
      state.issued += 1
      return json(200, { access_token: `at-${refresh}-${state.issued}`, expires_in: 3600 })
    }

    if (url.pathname === '/mcp') {
      const auth = req.headers.authorization ?? ''
      const token = auth.replace(/^Bearer /, '')
      const who = token.replace(/^at-/, '').replace(/-\d+$/, '') // the refresh token the access token came from
      const rpc = JSON.parse(body)
      if (rpc.method === 'initialize') {
        state.sessions += 1
        return json(200, { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } } }, { 'mcp-session-id': `session-${state.sessions}` })
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202)
        return res.end()
      }
      if (!req.headers['mcp-session-id']) return json(400, { jsonrpc: '2.0', id: rpc.id, error: { code: -32600, message: 'missing session' } })
      if (state.staleSessions.has(req.headers['mcp-session-id'])) {
        res.writeHead(404)
        return res.end()
      }
      if (state.dropSessionOnce) {
        state.dropSessionOnce = false
        res.writeHead(404)
        return res.end()
      }
      if (state.expireOnce.has(token)) {
        state.expireOnce.delete(token)
        return json(401, { jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: 'Request had invalid authentication credentials.' }] } })
      }
      const name = rpc.params?.name
      const failure = state.toolFailures[name]
      if (failure) return json(failure.status, { jsonrpc: '2.0', id: rpc.id, result: { isError: true, content: [{ type: 'text', text: failure.text }] } })
      const data = fakeTool(name, who, rpc.params?.arguments ?? {})
      const answer = { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } }
      if (state.sse.has(name)) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(': keep-alive\n\n')
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`)
        res.write(`event: message\ndata: ${JSON.stringify(answer)}\n\n`)
        if (state.sseKeepOpen) return undefined // like a server that never closes the stream
        return res.end()
      }
      return json(200, answer)
    }

    if (url.pathname.startsWith('/gmail/')) {
      const path = url.pathname.replace('/gmail', '')
      const failure = state.restFailures[path]
      if (failure) return json(failure.status, failure.body)
      if (path === '/profile') return json(200, { emailAddress: options.profileEmail ?? 'legacy@example.com' })
      if (path === '/messages/send' || path === '/drafts/send') {
        const parsed = JSON.parse(body)
        state.sent.push({ path, ...parsed, auth: req.headers.authorization })
        return json(200, { id: 'sent-1', threadId: parsed.threadId ?? 'thread-new', labelIds: ['SENT'] })
      }
      if (path === '/settings/sendAs') return json(200, { sendAs: [{ sendAsEmail: 'me@example.com', isDefault: true, signature: '<b>Me</b>' }] })
      const attachment = path.match(/^\/messages\/([^/]+)\/attachments\/([^/]+)$/)
      if (attachment) return json(200, { data: Buffer.from('PDFDATA').toString('base64url'), size: 7 })
      const thread = path.match(/^\/threads\/([^/]+)$/)
      if (thread) return json(200, { id: thread[1], messages: state.threadMessages })
      const message = path.match(/^\/messages\/([^/]+)$/)
      if (message && state.messages[message[1]]) return json(200, state.messages[message[1]])
      return json(404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } })
    }
    json(404, {})
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const close = () =>
    new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(resolve)
    })
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    state,
    urls: { mcpUrl: `${base}/mcp`, tokenUrl: `${base}/token`, gmailApi: `${base}/gmail` },
    close
  }
}

function fakeTool(name, who, args) {
  if (name === 'search_threads') {
    return {
      threads: [
        { id: `${who}-t1`, messageCount: 1, messages: [{ id: `${who}-m1`, date: who === 'rt-work' ? '2026-12-10T10:00:00Z' : '2026-12-09T10:00:00Z' }] }
      ],
      nextPageToken: `${who}-page2`,
      resultCountEstimate: 1,
      query: args.query
    }
  }
  if (name === 'list_drafts') return { drafts: [{ id: `${who}-d1`, date: '2026-12-01T00:00:00Z' }] }
  if (name === 'list_labels') return { labels: [{ id: 'INBOX', name: 'INBOX' }], owner: who }
  if (name === 'label_thread') return {}
  return { echo: args, owner: who }
}

export const googleAccounts = (accounts, def) =>
  JSON.stringify({
    v: 1,
    default: def,
    accounts: accounts.map(([email, refreshToken, method = 'google']) =>
      method === 'google'
        ? { email, method, clientId: 'cid', clientSecret: 'csecret', refreshToken, scopes: [], addedAt: '2026-12-11T00:00:00Z' }
        : { email, method, appPassword: 'xxxx', addedAt: '2026-12-11T00:00:00Z' }
    )
  })
