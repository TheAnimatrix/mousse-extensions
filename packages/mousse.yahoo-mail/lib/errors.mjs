// Plain-words errors. Every message says what happened and what the person can do about it.

export class YahooError extends Error {
  constructor(message, { code, account } = {}) {
    super(message)
    this.name = 'YahooError'
    this.code = code
    this.account = account
  }
}

const OPEN = 'open Extensions → Yahoo Mail'
const clip = (text) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean
}

export const badInput = (message) => new YahooError(message, { code: 'bad_input' })
export const notFound = (message) => new YahooError(message, { code: 'not_found' })

/** Nothing was given to this server: no account is connected, or none was chosen for this bot or thread. It can't tell which. */
export const noAccountHere = () =>
  new YahooError(`No Yahoo account can be used here: ${OPEN} to connect one, or to choose which accounts may be used here.`, { code: 'no_account' })

export const unreadableSettings = (reason) =>
  new YahooError(`The saved Yahoo accounts can't be read (${reason}): ${OPEN} and connect the account again.`, { code: 'bad_settings' })

export const unknownAccount = (requested, emails) =>
  new YahooError(`${requested} can't be used here. Yahoo accounts you can use here: ${emails.join(', ')}.`, { code: 'unknown_account' })

export const unsupportedMethod = (email, method) =>
  new YahooError(`${email} uses a sign-in method this version doesn't know (${clip(method)}). Update the Yahoo Mail extension.`, { code: 'unsupported_method', account: email })

export const notYahoo = (email, service) =>
  new YahooError(`${email} is a ${service} address, not a Yahoo one.`, { code: 'not_yahoo', account: email })

export const appPasswordRefused = (email) =>
  new YahooError(
    `Yahoo no longer accepts the app password for ${email}: ${OPEN} and press Reconnect. An app password stops working when it is deleted on Yahoo's account security page.`,
    { code: 'app_password_refused', account: email }
  )

export const unreachable = (email, host, err) =>
  new YahooError(`Couldn't reach Yahoo's mail server (${host}) for ${email}: ${clip(err?.message ?? err)}. Check the internet connection and try again.`, {
    code: 'network',
    account: email
  })

export const busy = (email, said) =>
  new YahooError(`Yahoo is limiting ${email} for now. Wait a few minutes before trying again; trying over and over makes it last longer. Yahoo said: ${clip(said)}`, {
    code: 'busy',
    account: email
  })

export const serverSaid = (email, said) => new YahooError(`Yahoo turned this down for ${email}. Yahoo said: ${clip(said)}`, { code: 'mail_server', account: email })

export const notSent = (email, said) => new YahooError(`Yahoo didn't send this from ${email}; nothing went out. Yahoo said: ${clip(said)}`, { code: 'not_sent', account: email })

export const maybeSent = (email) =>
  new YahooError(`The connection to Yahoo dropped while ${email} was sending, so the message may or may not have gone out. Look in the Sent folder before sending it again.`, {
    code: 'maybe_sent',
    account: email
  })

/** Turns IMAP and SMTP failures into plain-words YahooErrors. */
export function explainMailError(err, email, host) {
  if (err instanceof YahooError) return err
  const said = err?.text ?? err?.message ?? String(err)
  const smtp = err?.name === 'SmtpError'
  if (err?.network) return smtp && err.stage === 'message' ? maybeSent(email) : unreachable(email, host, err)
  // Before the password check: Yahoo also marks its own trouble AUTHENTICATIONFAILED ("Server error - Please try again later").
  if (/try again later|server error|rate limit|too many|UNAVAILABLE|\[LIMIT\]|\[INUSE\]|SERVERBUG/i.test(said) || [421, 450, 451, 454].includes(err?.code)) return busy(email, said)
  if (smtp && err.stage === 'auth') return appPasswordRefused(email)
  if (smtp) return notSent(email, said)
  if (['AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED'].includes(err?.code) || /invalid credentials/i.test(said)) return appPasswordRefused(email)
  return serverSaid(email, said)
}

/**
 * What Mousse shows when it checks an account (`mousse/accounts/check`): one short line, and whether the account itself
 * was refused (the person has to reconnect it) or just couldn't be checked now.
 */
export function accountCheckFailure(err) {
  switch (err?.code) {
    case 'app_password_refused':
      return { status: 'refused', message: "Yahoo didn't accept this. Use an app password, not your Yahoo password." }
    case 'not_yahoo':
      return { status: 'refused', message: "This isn't a Yahoo address." }
    case 'network':
      return { status: 'unreachable', message: "Couldn't reach Yahoo. Check your internet connection." }
    case 'busy':
      return { status: 'unreachable', message: 'Yahoo is busy with this account. Try again in a few minutes.' }
    default:
      return { status: 'unreachable', message: "Yahoo didn't answer as expected. Try again in a few minutes." }
  }
}
