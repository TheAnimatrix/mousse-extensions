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

The tools come from Google's own [Gmail MCP server](https://developers.google.com/workspace/gmail/api/reference/mcp)
(`https://gmailmcp.googleapis.com/mcp/v1self`), under Google's names. Sending runs through the Gmail API from your
computer, so Mousse can ask you first.

## Setup

Each Gmail account needs its own Google key (an OAuth client in "Personal" mode). It only works for the account that
made it, needs no review by Google, and doesn't expire after a week.

1. In Mousse, open **Extensions → Gmail** and press **Connect Gmail**.
2. Press **Create your Google key**. Google Cloud opens its personal setup page. Sign in with the Gmail account you want
   to connect, click **Continue**, then download the key as JSON.
3. Paste the JSON in Mousse.
4. Press **Sign in with Google** and allow what Google asks for.

To add another account, connect again and sign in with that account: one Google key per Gmail account.

Work or school accounts may need their admin to allow Google Cloud projects or the Gmail MCP server.

If a tool says the **Gmail MCP API** or **Gmail API** is turned off, open the link in the message, turn it on, and
try again after a minute.

## Use an app password instead

If you can't make a Google key (for example, your work account doesn't allow Google Cloud projects), add the account
with an app password. Mousse then reads mail over IMAP (`imap.gmail.com`) and sends over SMTP (`smtp.gmail.com`).

1. Turn on 2-Step Verification for the Google account.
2. Make an app password at https://myaccount.google.com/apppasswords. Google shows 16 letters.
3. In Mousse, open **Extensions → Gmail**, choose the app password option, and enter the email and the 16 letters.

Work accounts may block app passwords or IMAP; ask the admin if Gmail refuses it. If a tool says IMAP is turned off,
turn it on in Gmail under **Settings → See all settings → Forwarding and POP/IMAP**.

With an app password, the same tools work, with these differences:

- `list_filters` and `create_filter` aren't available; sign in with Google for those.
- `update_label` can only rename a label.
- `update_draft` gives the draft a new id, and a draft with attachments can only be updated by passing `attachments` again.
- `includeSignature` is ignored (IMAP can't read Gmail's signature); the result says so in `note`.
- `search_threads` leaves out Trash and Spam even with `includeTrash`, results have no `snippet`, and
  `resultCountEstimate` counts messages, not threads.
- `untrash_*` and `unmark_*_spam` move mail back to the inbox.
- Label ids for your own labels are their names.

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
