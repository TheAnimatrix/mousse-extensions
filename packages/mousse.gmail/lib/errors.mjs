// Plain-words errors. Every message says what happened and what the person can do about it.

export class GmailError extends Error {
  constructor(message, { code, account } = {}) {
    super(message)
    this.name = 'GmailError'
    this.code = code
    this.account = account
  }
}

const OPEN = 'open Extensions → Gmail'
const name = (email) => (email ? `Gmail account ${email}` : 'Your Gmail account')
const nameMid = (email) => (email ? `Gmail account ${email}` : 'your Gmail account')
const OPEN_CAP = 'Open Extensions → Gmail'
const quote = (text) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean
}

/** Nothing was given to this server: no account is connected, or none was chosen for this bot or thread. It can't tell which. */
export const noAccountHere = () =>
  new GmailError(`No Gmail account can be used here: ${OPEN} to connect one, or to choose which accounts may be used here.`, { code: 'no_account' })

export const unreadableSettings = (reason) =>
  new GmailError(`Gmail's saved accounts can't be read (${reason}): ${OPEN} and press Connect Gmail.`, { code: 'bad_settings' })

export const signedOut = (email) =>
  new GmailError(`${name(email)} was signed out by Google: ${OPEN} and press Reconnect.`, { code: 'signed_out', account: email })

export const badKey = (email, reason) =>
  new GmailError(
    `Google doesn't accept the Google key saved for ${nameMid(email)} (${quote(reason)}): ${OPEN}, add the account again and make a new Google key.`,
    { code: 'bad_key', account: email }
  )

export const notAvailableForAppPassword = (tool, email) =>
  new GmailError(`Not available for app-password accounts, only for accounts signed in with a Google key. (${tool}, ${nameMid(email)})`, {
    code: 'not_available',
    account: email
  })

export const appPasswordRefused = (email) =>
  new GmailError(
    `Gmail no longer accepts the app password for ${email}: ${OPEN} and press Reconnect. Google cancels app passwords when the Google password changes.`,
    { code: 'app_password_refused', account: email }
  )

export const imapTurnedOff = (email, said) =>
  new GmailError(
    `IMAP is turned off for ${nameMid(email)}, so Mousse can't read its mail with an app password. In Gmail on the web, open Settings → See all settings → Forwarding and POP/IMAP, turn on IMAP access and save. Work accounts may need their admin to allow IMAP. Gmail said: ${quote(said)}`,
    { code: 'imap_off', account: email }
  )

export const mailServerUnreachable = (email, host, err) =>
  new GmailError(
    `Couldn't reach Gmail's mail server (${host}) for ${nameMid(email)}: ${quote(err?.message ?? err)}. Check the internet connection and try again.`,
    { code: 'network', account: email }
  )

export const mailServerBusy = (email, said) =>
  new GmailError(`Gmail is limiting ${nameMid(email)} for now (too many connections or too much traffic). Wait a few minutes and try again. Gmail said: ${quote(said)}`, {
    code: 'quota',
    account: email
  })

export const mailServerSaid = (email, host, said) =>
  new GmailError(`Gmail's mail server (${host}) turned this down for ${nameMid(email)}. Gmail said: ${quote(said)}`, { code: 'mail_server', account: email })

export const unsupportedMethod = (email, method) =>
  new GmailError(`${name(email)} uses a sign-in method this version doesn't know (${quote(method)}). Update the Gmail extension.`, {
    code: 'unsupported_method',
    account: email
  })

export const unknownAccount = (requested, emails) =>
  new GmailError(`${requested} can't be used here. Gmail accounts you can use here: ${emails.join(', ')}.`, { code: 'unknown_account' })

export const unreachable = (email, err) =>
  new GmailError(`Couldn't reach Google for ${nameMid(email)}: ${quote(err?.message ?? err)}. Check the internet connection and try again.`, {
    code: 'network',
    account: email
  })

const API_NAMES = { 'gmailmcp.googleapis.com': 'Gmail MCP API', 'gmail.googleapis.com': 'Gmail API' }

/**
 * Turns a Google failure (HTTP status plus the text Google sent back) into a plain-words GmailError, or returns
 * undefined when it is an ordinary tool error that should be passed on as it is.
 * `service` is the API the request went to, used when Google's text doesn't name it.
 */
export function explainGoogleError({ status, text, email, service }) {
  const said = quote(text)
  const who = name(email)
  // A failed HTTP call may be read loosely; a tool error sent with HTTP 200 only counts when it carries Google's own
  // status codes, so ordinary errors that happen to say "quota" or "disabled" pass through untouched.
  const failed = status >= 400
  const disabled = failed
    ? /SERVICE_DISABLED|has not been used in project|API is not enabled|accessNotConfigured|it is disabled\. Enable it/i
    : /SERVICE_DISABLED|accessNotConfigured/
  if (disabled.test(said)) {
    const named = said.match(/\b(gmailmcp|gmail)\.googleapis\.com\b/)?.[0] ?? service ?? 'gmailmcp.googleapis.com'
    const link =
      String(text).match(/https:\/\/console\.(?:developers|cloud)\.google\.com\/[^\s"'\\)<>]+/)?.[0]?.replace(/[.,;]+$/, '') ??
      `https://console.cloud.google.com/apis/library/${named}`
    return new GmailError(
      `The ${API_NAMES[named] ?? named} is turned off in the Google Cloud project that holds the Google key for ${nameMid(email)}. Turn it on here: ${link} , wait a minute, then try again.`,
      { code: 'service_disabled', account: email }
    )
  }
  const quota = failed ? /RESOURCE_EXHAUSTED|quota exceeded|rate ?limit|rateLimitExceeded|userRateLimitExceeded|too many requests/i : /RESOURCE_EXHAUSTED/
  if (status === 429 || quota.test(said)) {
    const limit =
      service === 'gmail.googleapis.com'
        ? 'Gmail limits how much each account can send in a day and how fast it can be called'
        : 'each Google key gets 5,000 Gmail MCP requests a day, and a search counts as 10'
    return new GmailError(`Google's Gmail limit for ${nameMid(email)} is used up for now (${limit}). Wait a while and try again. Google said: ${said}`, {
      code: 'quota',
      account: email
    })
  }
  const scope = failed ? /insufficient[^.]*scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i : /ACCESS_TOKEN_SCOPE_INSUFFICIENT/
  if (scope.test(said)) {
    return new GmailError(
      `${who} didn't give Mousse the permission this needs (Google said: ${said}). ${OPEN_CAP}, press Reconnect, and allow everything Google asks for.`,
      { code: 'scope', account: email }
    )
  }
  if (status === 401 || (failed && /invalid authentication credentials|invalid_token|UNAUTHENTICATED/i.test(said))) {
    return new GmailError(
      `Google turned down the sign-in for ${nameMid(email)} (Google said: ${said}). ${OPEN_CAP} and press Reconnect. If it keeps happening, make a new Google key with the setup link: Gmail only accepts keys made for an AI agent.`,
      { code: 'unauthenticated', account: email }
    )
  }
  if (status === 403) {
    return new GmailError(`Google refused this for ${nameMid(email)}. Google said: ${said}`, { code: 'forbidden', account: email })
  }
  return undefined
}

/**
 * What Mousse shows when it checks an account (`mousse/accounts/check`): one short line, and whether the account itself
 * was refused (the person has to reconnect it) or just couldn't be checked now.
 */
export function accountCheckFailure(err) {
  switch (err?.code) {
    case 'app_password_refused':
      return { status: 'refused', message: "Gmail didn't accept this email and app password. Check both, or create a new one." }
    case 'imap_off':
      return { status: 'refused', message: "IMAP is off for this account. Turn it on in Gmail's settings, or ask your company's IT." }
    case 'network':
      return { status: 'unreachable', message: "Couldn't reach Gmail. Check your internet connection." }
    case 'quota':
      return { status: 'unreachable', message: 'Gmail is busy with this account. Try again in a few minutes.' }
    default:
      return { status: 'unreachable', message: "Gmail didn't answer as expected. Try again in a few minutes." }
  }
}
