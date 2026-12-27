// Mousse Gmail MCP server (stdio). Proxies Google's Gmail MCP server (/mcp/v1self) per account and adds send_message,
// reply, forward (Gmail REST API) and list_accounts. Node built-ins and fetch only.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseAccounts, sameEmail } from './accounts.mjs'
import { accountCheckFailure, explainGoogleError, GmailError, noAccountHere, unknownAccount, unreachable, unreadableSettings, unsupportedMethod } from './errors.mjs'
import { GmailRest } from './gmail-rest.mjs'
import { TokenStore } from './google-auth.mjs'
import { McpHttpClient } from './mcp-http.mjs'
import { AppPasswordGmail } from './imap-gmail.mjs'

export const VERSION = '2.2.1'
export const GMAIL_MCP_URL = 'https://gmailmcp.googleapis.com/mcp/v1self'
const SNAPSHOT = JSON.parse(readFileSync(new URL('./google-tools.json', import.meta.url), 'utf8'))

/** Tools that take `account: "all"`: they run on every account and merge the results. */
export const FAN_OUT = { search_threads: 'threads', list_drafts: 'drafts' }

const INSTRUCTIONS = [
  'Gmail tools for the Gmail accounts you can use here.',
  'Each tool takes an optional `account` (an email address); without it the default account is used. Call list_accounts to see the accounts.',
  'Ids (threads, messages, drafts, labels, filters) belong to one account: pass the same `account` you got them from.',
  'search_threads and list_drafts also take `account: "all"` to look in every account you can use here; each item then says which account it is from.',
  'send_message, reply and forward send mail at once: only call them after the person has seen the final recipients, subject and text and said to send.',
  'Accounts added with an app password (list_accounts shows the method) run over IMAP and SMTP: filters are not available there, and updating a draft gives it a new id.'
].join(' ')

const SEND_NOTE = '\n\nOnly call this after the person has seen the final recipients, subject and text and clearly said to send it. When unsure, use create_draft instead.'

function accountProperty(fanOut) {
  return {
    type: 'string',
    description: fanOut
      ? 'Optional. The Gmail account (email address) to use. Leave it out for the default account, or pass "all" to look in every account (each result then says its account; page tokens come back per account in nextPageTokens). Call list_accounts to see the accounts.'
      : 'Optional. The Gmail account (email address) to use. Leave it out for the default account. Ids from another tool call belong to the account that call used. Call list_accounts to see the accounts.'
  }
}

function withAccount(inputSchema, fanOut) {
  const schema = structuredClone(inputSchema ?? { type: 'object' })
  schema.type = 'object'
  schema.properties = { ...(schema.properties ?? {}), account: accountProperty(fanOut) }
  if (fanOut && schema.properties.pageToken) {
    schema.properties.pageToken = {
      ...schema.properties.pageToken,
      description: `${schema.properties.pageToken.description ?? ''} A page token belongs to one account: pass that account with it, never "all".`.trim()
    }
  }
  return schema
}

const toolEntry = (tool, { description = tool.description, fanOut = false } = {}) => ({
  name: tool.name,
  ...(tool.annotations?.title ? { title: tool.annotations.title } : {}),
  description,
  inputSchema: withAccount(tool.inputSchema, fanOut),
  annotations: tool.annotations
})

export const LIST_ACCOUNTS_TOOL = {
  name: 'list_accounts',
  title: 'List Gmail accounts',
  description: 'Lists the Gmail accounts you can use here: each email address, which one is the default, and how it signed in. Never returns secrets.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { title: 'List Gmail accounts', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}

/** The tool list: Google's /mcp/v1self tools from the vendored snapshot, then the local ones. Never touches the network. */
export function buildTools(snapshot = SNAPSHOT) {
  const proxied = snapshot.self.map((tool) => toolEntry(tool, { fanOut: Boolean(FAN_OUT[tool.name]) }))
  const local = snapshot.local.map((tool) => toolEntry(tool, { description: `${tool.description.trimEnd()}${SEND_NOTE}` }))
  return [...proxied, ...local, LIST_ACCOUNTS_TOOL]
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Puts `account` on a tool result: in structuredContent and in a JSON text block (or as a leading line). */
export function tagResult(result, email = 'default') {
  const out = { ...result, content: [...(result.content ?? [])] }
  if (isObject(out.structuredContent)) out.structuredContent = { ...out.structuredContent, account: email }
  let tagged = false
  out.content = out.content.map((block) => {
    if (tagged || block?.type !== 'text') return block
    try {
      const parsed = JSON.parse(block.text)
      if (!isObject(parsed)) return block
      tagged = true
      return { ...block, text: JSON.stringify({ ...parsed, account: email }) }
    } catch {
      return block
    }
  })
  if (!tagged) out.content.unshift({ type: 'text', text: `Gmail account: ${email}` })
  return out
}

const resultOf = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value })
const errorOf = (message) => ({ content: [{ type: 'text', text: message }], isError: true })

const newestDate = (item) => {
  const dates = [item?.date, ...(item?.messages ?? []).map((m) => m?.date)].filter((d) => typeof d === 'string')
  return dates.reduce((max, d) => (d > max ? d : max), '')
}

/**
 * `imap` and `smtp` override the mail servers for app-password accounts; tests point them at local fakes
 * (with `secure: false`). Nothing in the environment can change them.
 */
export function createGmailServer({ env = process.env, fetch = globalThis.fetch, mcpUrl = GMAIL_MCP_URL, tokenUrl, gmailApi, boundary, snapshot = SNAPSHOT, imap, smtp, sentLookupDelayMs } = {}) {
  const { accounts, defaultAccount, problem } = parseAccounts(env)
  const tokens = new TokenStore({ fetch, tokenUrl })
  const rest = new GmailRest({ tokens, fetch, base: gmailApi, boundary })
  const appPassword = new AppPasswordGmail({ imap, smtp, boundary, sentLookupDelayMs })
  const clients = new Map()
  const tools = buildTools(snapshot)
  const proxied = new Set(snapshot.self.map((t) => t.name))
  let learning

  const clientFor = (account) => {
    if (!clients.has(account.key)) {
      clients.set(account.key, new McpHttpClient({ url: mcpUrl, fetch, getToken: (opts) => tokens.get(account, opts), clientInfo: { name: 'mousse-gmail', version: VERSION } }))
    }
    return clients.get(account.key)
  }

  /** Older single-account settings carry no email: ask Gmail once. */
  async function learnEmails() {
    const missing = accounts.filter((a) => !a.email && a.method === 'google')
    if (!missing.length) return
    learning ??= Promise.all(
      missing.map(async (account) => {
        account.email = await rest.profileEmail(account)
      })
    ).finally(() => {
      learning = undefined
    })
    await learning
  }

  const emails = () => accounts.map((a) => a.email ?? '(not known yet)')

  function usable(account) {
    if (account.method !== 'google' && account.method !== 'app-password') throw unsupportedMethod(account.email, account.method)
    return account
  }

  /** @returns {Array<object> | object} one account, or every account for "all" */
  async function resolve(requested, toolName) {
    if (!accounts.length) throw problem ? unreadableSettings(problem) : noAccountHere()
    const wanted = typeof requested === 'string' ? requested.trim() : ''
    if (!wanted) {
      // Only to name the account in results; the call itself doesn't need the email, so a failed lookup doesn't stop it.
      if (!defaultAccount.email && defaultAccount.method === 'google') await learnEmails().catch(() => {})
      return usable(defaultAccount)
    }
    if (wanted.toLowerCase() === 'all') {
      if (!FAN_OUT[toolName]) {
        throw new GmailError(`account "all" only works with ${Object.keys(FAN_OUT).join(' and ')}. Pick one account: ${emails().join(', ')}.`, {
          code: 'bad_input'
        })
      }
      await learnEmails()
      return accounts
    }
    if (accounts.some((a) => !a.email)) await learnEmails()
    const match = accounts.find((a) => sameEmail(a.email, wanted))
    if (!match) throw unknownAccount(wanted, emails())
    return usable(match)
  }

  async function proxy(account, name, args) {
    let answer
    try {
      answer = await clientFor(account).callTool(name, args)
    } catch (err) {
      if (err instanceof GmailError) throw err
      throw unreachable(account.email, err)
    }
    const { status, message, text } = answer
    const result = message?.result
    const said = message?.error?.message ?? result?.content?.map((c) => c?.text).filter(Boolean).join(' ') ?? text
    if (status >= 400 || message?.error || result?.isError) {
      const explained = explainGoogleError({ status, text: said, email: account.email, service: 'gmailmcp.googleapis.com' })
      if (explained) throw explained
      if (result?.isError) return tagResult(result, account.email)
      throw new GmailError(`Gmail (${account.email ?? 'default account'}) said: ${said || `HTTP ${status}`}`, { account: account.email })
    }
    if (!result) throw new GmailError(`Gmail (${account.email ?? 'default account'}) sent an answer Mousse couldn't read (HTTP ${status}).`, { account: account.email })
    return tagResult(result, account.email)
  }

  async function fanOut(name, args, list) {
    if (args.pageToken) {
      throw new GmailError('A page token belongs to one account. Pass that account with pageToken (see nextPageTokens), not "all".', { code: 'bad_input' })
    }
    const key = FAN_OUT[name]
    const runs = await Promise.all(
      list.map(async (account) => {
        try {
          usable(account)
          return { account, result: await runTool(account, name, args) }
        } catch (err) {
          return { account, error: err instanceof GmailError ? err.message : String(err?.message ?? err) }
        }
      })
    )
    const merged = { account: 'all', [key]: [] }
    const nextPageTokens = {}
    const omitted = {}
    const errors = []
    let estimate = 0
    let haveEstimate = false
    for (const run of runs) {
      const email = run.account.email ?? run.account.key
      const data = run.result?.structuredContent ?? parseText(run.result)
      if (run.error || run.result?.isError || !isObject(data)) {
        errors.push({ account: email, error: run.error ?? run.result?.content?.map((c) => c?.text).join(' ') ?? 'No answer.' })
        continue
      }
      for (const item of data[key] ?? []) merged[key].push(isObject(item) ? { ...item, account: email } : { value: item, account: email })
      if (data.nextPageToken) nextPageTokens[email] = data.nextPageToken
      if (data.omittedContent) omitted[email] = data.omittedContent
      if (Number.isFinite(Number(data.resultCountEstimate))) {
        estimate += Number(data.resultCountEstimate)
        haveEstimate = true
      }
    }
    merged[key].sort((a, b) => newestDate(b).localeCompare(newestDate(a)))
    if (haveEstimate) merged.resultCountEstimate = estimate
    if (Object.keys(nextPageTokens).length) merged.nextPageTokens = nextPageTokens
    if (Object.keys(omitted).length) merged.omittedContentByAccount = omitted
    if (errors.length) merged.errors = errors
    if (errors.length === runs.length) return errorOf(errors.map((e) => e.error).join('\n'))
    return resultOf(merged)
  }

  /** One tool on one account: Google's MCP server or the Gmail API for Google sign-ins, IMAP and SMTP for app passwords. */
  async function runTool(account, name, args) {
    if (account.method === 'app-password') return tagResult(resultOf(await appPassword.call(account, name, args)), account.email)
    if (proxied.has(name)) return proxy(account, name, args)
    const run = { send_message: 'sendMessage', reply: 'reply', forward: 'forward' }[name]
    return tagResult(resultOf(await rest[run](account, args)), account.email)
  }

  async function listAccounts() {
    try {
      await learnEmails()
    } catch {
      // Listing still works; the unknown address shows as null.
    }
    const def = defaultAccount
    return resultOf({
      default: def?.email ?? null,
      accounts: accounts.map((a) => ({
        email: a.email ?? null,
        default: a === def,
        method: a.method,
        ...(a.legacy ? { note: 'From the older single-account settings.' } : {}),
        ...(a.method === 'app-password' ? { note: 'Signed in with an app password (IMAP and SMTP): filters are not available.' } : {})
      })),
      ...(accounts.length ? {} : { note: problem ? unreadableSettings(problem).message : noAccountHere().message })
    })
  }

  async function callTool(name, rawArgs) {
    const args = isObject(rawArgs) ? { ...rawArgs } : {}
    try {
      if (name === 'list_accounts') return await listAccounts()
      if (!tools.some((t) => t.name === name)) return errorOf(`Unknown tool: ${name}`)
      const requested = args.account
      delete args.account
      const target = await resolve(requested, name)
      if (Array.isArray(target)) return await fanOut(name, args, target)
      return await runTool(target, name, args)
    } catch (err) {
      return errorOf(err instanceof GmailError ? err.message : `Gmail tool ${name} failed: ${err?.message ?? err}`)
    }
  }

  /**
   * Mousse asks whether an app-password account works, before it saves one and later for its status. Not a tool, so
   * agents never see it; nothing about the account is kept.
   */
  async function checkAccount(account) {
    try {
      await appPassword.check({ email: account?.email, appPassword: account?.appPassword })
      return { status: 'ok' }
    } catch (err) {
      return accountCheckFailure(err)
    }
  }

  async function handle(request) {
    const { id, method, params } = request ?? {}
    if (id === undefined || id === null) return undefined
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mousse-gmail', version: VERSION },
          instructions: INSTRUCTIONS
        }
      }
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'mousse/accounts/check') return { jsonrpc: '2.0', id, result: await checkAccount(params?.account) }
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } }
    if (method === 'tools/call') return { jsonrpc: '2.0', id, result: await callTool(params?.name, params?.arguments) }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
  }

  return { tools, accounts, callTool, handle, close: () => appPassword.close() }
}

function parseText(result) {
  for (const block of result?.content ?? []) {
    if (block?.type !== 'text') continue
    try {
      const parsed = JSON.parse(block.text)
      if (isObject(parsed)) return parsed
    } catch {
      // not JSON
    }
  }
  return undefined
}

/** Runs the server on stdin/stdout, one JSON-RPC message per line. */
export function runStdio(server = createGmailServer(), { input = process.stdin, output = process.stdout } = {}) {
  const write = (message) => output.write(`${JSON.stringify(message)}\n`)
  const lines = createInterface({ input })
  // When Mousse closes stdin, drop pooled mail connections so the process can exit.
  lines.on('close', () => server.close?.())
  lines.on('line', (line) => {
    if (!line.trim()) return
    let message
    try {
      message = JSON.parse(line)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    for (const item of Array.isArray(message) ? message : [message]) {
      server
        .handle(item)
        .then((answer) => answer && write(answer))
        .catch((err) => item?.id != null && write({ jsonrpc: '2.0', id: item.id, error: { code: -32603, message: String(err?.message ?? err) } }))
    }
  })
}
