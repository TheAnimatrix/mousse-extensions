# Yahoo Mail for Mousse

Let your Mousse agents read, search, sort, draft and send Yahoo mail, in one account or several.

## Features

- **Search and read** whole conversations, your own replies included, with `from:`, `is:unread`, `has:attachment`,
  `newer_than:7d` and more.
- **Several accounts**: connect each one once. Tools use the default account unless you name another, and searches can
  look in every account at once.
- **Sort**: move to folders, archive, star, mark read, spam and trash.
- **Draft and send**: write and change drafts; `send_message`, `reply` and `forward` send mail. Agents are told to
  show you the mail and wait for your yes. Mousse asks you too, except in a thread with Full access.
- A bundled **Yahoo Mail skill** that teaches agents everyday workflows.

## Setup

1. In Mousse, open **Extensions → Yahoo Mail** and press **Connect Yahoo Mail**.
2. Enter your Yahoo email. For the app password, press **Create one**: Yahoo's security page opens. Under **External
   connections**, press **Create app password**, name it Mousse, and copy the 16 letters.
3. Press **Connect**. Mousse signs in to Yahoo once, and saves the account only if that works.

Press **+** to add another account.

**No "Create app password" on Yahoo's page?** Yahoo offers it only in a browser you have used to sign in to Yahoo for
several days in a row, not in a private window, and not for every account.
[Yahoo's help](https://help.yahoo.com/kb/SLN15241.html) says more.

An app password keeps working when you change your Yahoo password. To cut Mousse off, delete it on the same page: the
account then shows **Reconnect**.

It is for Yahoo addresses (yahoo, ymail, rocketmail). Yahoo! JAPAN and AOL are separate services and don't work.

## Good to know

- Yahoo has folders, not labels. A mail is in one folder at a time.
- Archiving, trashing or moving a conversation leaves your own messages in Sent.
- Attachments are listed by name, type and size; agents can't open them. Forwarding keeps them.
- Yahoo finds at most the 1,000 newest matches at a time. The next page goes on from there.
- Yahoo doesn't index Spam, so words and subjects find nothing in it. `from:` and dates do.
- With many folders, a search of all of them can take a while. After 40 seconds it says which ones were left out.

## Tools

Every tool takes an optional `account` (an email address). Leave it out to use the default account.

- Read-only: `search_threads`, `get_thread`, `get_message`, `list_drafts`, `get_draft`, `list_folders`,
  `list_accounts`. `search_threads` and `list_drafts` also take `account: "all"`.
- Change mail: `create_draft`, `update_draft`, `delete_draft`, `mark_thread`, `mark_message`, `move_thread`,
  `move_message`, `trash_thread`, `untrash_thread`, `trash_message`, `untrash_message`, `mark_thread_spam`,
  `unmark_thread_spam`, `mark_message_spam`, `unmark_message_spam`, `create_folder`, `rename_folder`.
- Send: `send_message`, `reply`, `forward`.

## Permissions

- `skills`: the bundled Yahoo Mail skill.
- `mcp:local-process`: a small local Node server (`bin/server.mjs`, no dependencies: its IMAP and SMTP clients use only
  Node's `tls` module) that talks to `imap.mail.yahoo.com` and `smtp.mail.yahoo.com`, and nothing else.
- `secrets`: your Yahoo accounts and their app passwords, kept in Mousse's secret store.

Not made by or connected with Yahoo.

## License

MIT
