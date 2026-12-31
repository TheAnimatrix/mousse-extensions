// Mousse Yahoo Mail MCP server (stdio). Node built-ins only.
import { createInterface } from 'node:readline'
import { otherService, parseAccounts, sameEmail } from './accounts.mjs'
import { accountCheckFailure, badInput, noAccountHere, notYahoo, unknownAccount, unreadableSettings, unsupportedMethod, YahooError } from './errors.mjs'
import { VERSION } from './session.mjs'
import { TOOLS } from './tools.mjs'
import { YahooMail } from './yahoo-mail.mjs'

export { VERSION }

/** Tools that take `account: "all"`: they run on every account and merge the results. */
const FAN_OUT = { search_threads: 'threads', list_drafts: 'drafts' }

const INSTRUCTIONS = [
  'Yahoo Mail tools for the Yahoo accounts you can use here.',
  'Each tool takes an optional `account` (an email address); without it the default account is used. Call list_accounts to see the accounts.',
  'Ids (threads, messages, drafts) belong to one account: pass the same `account` you got them from. They stay the same when mail is moved.',
  'search_threads and list_drafts also take `account: "all"`; each item then says which account it is from.',
  'Yahoo has folders, not labels: a mail is in one folder at a time.',
  'send_message, reply and forward send mail at once: only call them after the person has seen the final recipients, subject and text and said to send.'
].join(' ')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const resultOf = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value })
const errorOf = (message) => ({ content: [{ type: 'text', text: message }], isError: true })
const newestDate = (item) => [item.date, ...(item.messages ?? []).map((m) => m.date)].filter(Boolean).reduce((max, d) => (d > max ? d : max), '')

/**
 * `imap` and `smtp` override the mail servers; tests point them at local fakes (with `secure: false`). Nothing in the
 * environment can change them.
 */
export function createYahooServer({ env = process.env, ...options } = {}) {
  const { accounts, defaultAccount, problem } = parseAccounts(env)
  const mail = new YahooMail(options)
  const emails = accounts.map((a) => a.email)

  function resolve(requested, name) {
    if (!accounts.length) throw problem ? unreadableSettings(problem) : noAccountHere()
    const wanted = typeof requested === 'string' ? requested.trim() : ''
    if (wanted.toLowerCase() === 'all') {
      if (!FAN_OUT[name]) throw badInput(`account "all" only works with ${Object.keys(FAN_OUT).join(' and ')}. Pick one account: ${emails.join(', ')}.`)
      return accounts
    }
    const account = wanted ? accounts.find((a) => sameEmail(a.email, wanted)) : defaultAccount
    if (!account) throw unknownAccount(wanted, emails)
    return account
  }

  async function run(account, name, args) {
    if (account.method !== 'app-password') throw unsupportedMethod(account.email, account.method)
    return mail.call(account, name, args)
  }

  async function everyAccount(name, args) {
    if (args.pageToken) throw badInput('A page token belongs to one account. Pass that account with pageToken (see nextPageTokens), not "all".')
    const key = FAN_OUT[name]
    const merged = { account: 'all', [key]: [] }
    const nextPageTokens = {}
    const notSearched = {}
    const errors = []
    const notes = new Set()
    const runs = await Promise.all(accounts.map((account) => run(account, name, args).then((data) => ({ account, data }), (error) => ({ account, error }))))
    for (const { account, data, error } of runs) {
      if (error) {
        errors.push({ account: account.email, error: messageOf(error, name) })
        continue
      }
      merged[key].push(...data[key].map((item) => ({ ...item, account: account.email })))
      if (data.nextPageToken) nextPageTokens[account.email] = data.nextPageToken
      if (data.notSearched) notSearched[account.email] = data.notSearched
      if (data.messagesFound !== undefined) merged.messagesFound = (merged.messagesFound ?? 0) + data.messagesFound
      if (data.note) notes.add(data.note)
    }
    if (errors.length === runs.length) return errorOf(errors.map((e) => e.error).join('\n'))
    merged[key].sort((a, b) => newestDate(b).localeCompare(newestDate(a)))
    if (Object.keys(nextPageTokens).length) merged.nextPageTokens = nextPageTokens
    if (Object.keys(notSearched).length) merged.notSearched = notSearched
    if (notes.size) merged.note = [...notes].join(' ')
    if (errors.length) merged.errors = errors
    return resultOf(merged)
  }

  const messageOf = (err, name) => (err instanceof YahooError ? err.message : `Yahoo Mail tool ${name} failed: ${err?.message ?? err}`)

  async function callTool(name, rawArgs) {
    const { account: requested, ...args } = isObject(rawArgs) ? rawArgs : {}
    try {
      const tool = TOOLS.find((t) => t.name === name)
      if (!tool) return errorOf(`Unknown tool: ${name}`)
      if (name === 'list_accounts') {
        return resultOf({
          default: defaultAccount?.email ?? null,
          accounts: accounts.map((a) => ({ email: a.email, default: a === defaultAccount })),
          ...(accounts.length ? {} : { note: (problem ? unreadableSettings(problem) : noAccountHere()).message })
        })
      }
      const target = resolve(requested, name)
      const missing = (tool.inputSchema.required ?? []).filter((key) => args[key] === undefined || args[key] === '')
      if (missing.length) throw badInput(`${name} needs ${missing.join(' and ')}.`)
      if (Array.isArray(target)) return await everyAccount(name, args)
      return resultOf({ ...(await run(target, name, args)), account: target.email })
    } catch (err) {
      return errorOf(messageOf(err, name))
    }
  }

  /**
   * Mousse asks whether an account works, before it saves one and later for its status. Not a tool, so agents never see
   * it; nothing about the account is kept.
   */
  async function checkAccount(account) {
    try {
      const service = otherService(account?.email)
      if (service) throw notYahoo(account.email, service)
      await mail.check({ email: account?.email, appPassword: String(account?.appPassword ?? '').replace(/\s+/g, '') })
      return { status: 'ok' }
    } catch (err) {
      return accountCheckFailure(err)
    }
  }

  async function handle(request) {
    const { id, method, params } = request ?? {}
    if (id === undefined || id === null) return undefined
    const answer = (result) => ({ jsonrpc: '2.0', id, result })
    switch (method) {
      case 'initialize':
        return answer({
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mousse-yahoo-mail', version: VERSION },
          instructions: INSTRUCTIONS
        })
      case 'ping':
        return answer({})
      case 'mousse/accounts/check':
        return answer(await checkAccount(params?.account))
      case 'tools/list':
        return answer({ tools: TOOLS })
      case 'tools/call':
        return answer(await callTool(params?.name, params?.arguments))
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    }
  }

  return { tools: TOOLS, accounts, callTool, handle, close: () => mail.close() }
}

/** Runs the server on stdin/stdout, one JSON-RPC message per line. */
export function runStdio(server = createYahooServer(), { input = process.stdin, output = process.stdout } = {}) {
  const write = (message) => output.write(`${JSON.stringify(message)}\n`)
  const lines = createInterface({ input })
  // When Mousse closes stdin, drop pooled mail connections so the process can exit.
  lines.on('close', () => server.close())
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
