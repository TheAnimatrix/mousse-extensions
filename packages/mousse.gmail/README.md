# Gmail for Mousse

Let your Mousse agents read, search, triage, draft and send Gmail, in one Gmail account or several.

## Features

- **Search and read** threads, messages and drafts with full Gmail search syntax (`from:`, `has:attachment`, `newer_than:7d`, ...).
- **Several accounts**: connect each Gmail account once. Tools use the default account unless you name another, and
  `search_threads` / `list_drafts` can look in every account at once.
- **Triage**: label, unlabel, trash, spam, create labels and filters.
- **Draft and send**: create and update drafts; `send_message`, `reply` and `forward` send mail, and Mousse asks you
  before each send.
- A bundled **Gmail skill** that teaches agents everyday workflows.

The tools carry the names Google gives them in its own Gmail MCP server.

## Setup

1. In Mousse, open **Extensions → Gmail** and press **Connect Gmail**.
2. Enter the email. For the app password, press **Create one**: Google shows 16 letters. The account needs 2-Step
   Verification; the dialog links to the page that turns it on.
3. Press **Connect**. Mousse signs in to Gmail once, and saves the account only if that works.

Press **+** to add another account. Google cancels app passwords when you change your Google password: the account then
shows **Reconnect**, which takes a new app password.

Mousse reads mail over IMAP (`imap.gmail.com`) and sends over SMTP (`smtp.gmail.com`).

With an app password, the same tools work, with these differences:

- `list_filters` and `create_filter` aren't available.
- `update_label` can only rename a label.
- `update_draft` gives the draft a new id, and a draft with attachments can only be updated by passing `attachments` again.
- `includeSignature` is ignored (IMAP can't read Gmail's signature); the result says so in `note`.
- `search_threads` leaves out Trash and Spam even with `includeTrash`, results have no `snippet`, and
  `resultCountEstimate` counts messages, not threads.
- `untrash_*` and `unmark_*_spam` move mail back to the inbox.
- Label ids for your own labels are their names.

## Work or school account

Many companies block app passwords. In the dialog, press **Work or school account?** and use a Google key (an OAuth
client in "Personal" mode) instead. It works only for the account that made it, needs no review by Google, and doesn't
expire after a week.

1. Press **Create your Google key**. Google Cloud opens its personal setup page. Sign in with the account you want to
   connect, click **Continue**, then download the key as JSON.
2. Paste the JSON in Mousse.
3. Press **Sign in with Google** and allow what Google asks for.

Your company's IT may have to allow Google Cloud projects, the Gmail MCP server or this app. An account with Google's
Advanced Protection can use neither way: use Gmail in Mousse's side browser.

These accounts use the tools of Google's own
[Gmail MCP server](https://developers.google.com/workspace/gmail/api/reference/mcp)
(`https://gmailmcp.googleapis.com/mcp/v1self`), and send through the Gmail API from your computer.

If a tool says the **Gmail MCP API** or **Gmail API** is turned off, open the link in the message, turn it on, and
try again after a minute.

## Tools

Every tool takes an optional `account` (an email address). Leave it out to use the default account. Ids from a result
belong to that result's account; every result says its `account`.

- Read-only: `search_threads`, `get_thread`, `get_message`, `list_drafts`, `get_draft`, `list_labels`,
  `list_filters`, `list_accounts`. `search_threads` and `list_drafts` also take `account: "all"`.
- Change mail: `create_draft`, `update_draft`, `label_thread`, `unlabel_thread`, `label_message`, `unlabel_message`,
  `update_message_labels`, `trash_thread`, `untrash_thread`, `trash_message`, `untrash_message`, `mark_thread_spam`,
  `unmark_thread_spam`, `mark_message_spam`, `unmark_message_spam`, `create_label`, `update_label`, `create_filter`.
- Send: `send_message`, `reply`, `forward`.

## Permissions

- `skills`: the bundled Gmail skill.
- `mcp:local-process`: a small local Node server (`bin/server.mjs`, no dependencies: its IMAP and SMTP clients use
  only Node's `tls` module) that talks to `gmailmcp.googleapis.com`, `gmail.googleapis.com` and
  `oauth2.googleapis.com`, and to `imap.gmail.com` and `smtp.gmail.com` for app-password accounts.
- `secrets`: your Gmail accounts, each with its Google key and sign-in or its app password, kept in Mousse's secret
  store.

Google scopes: `gmail.modify` (read, label, draft and send) and `gmail.settings.basic` (create filters).

Google lets each key make 5,000 Gmail MCP requests a day for free; a search counts as 10.

## License

MIT
