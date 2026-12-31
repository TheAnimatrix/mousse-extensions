// The tools agents see.

const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
const bool = (description) => ({ type: 'boolean', description })
const emails = (description) => ({ type: 'array', items: { type: 'string' }, description })

const ACCOUNT = str('Optional. The Yahoo account (email address) to use. Leave it out for the default account. Ids from another tool call belong to the account that call used. Call list_accounts to see the accounts.')
const ACCOUNT_OR_ALL = str(
  'Optional. The Yahoo account (email address) to use. Leave it out for the default account, or pass "all" to look in every account (each result then says its account; page tokens come back per account in nextPageTokens). Call list_accounts to see the accounts.'
)
const MESSAGE_ID = str('The id of the message, from a search or thread result.')
const THREAD_ID = str('The id of the thread, from a search result.')
const DRAFT_ID = str('The id of the draft, from list_drafts or create_draft.')
const PAGE_SIZE = { type: 'integer', minimum: 1, maximum: 50, description: 'Optional. How many to return, 1 to 50. 20 when left out.' }
const PAGE_TOKEN = str("Optional. nextPageToken of the last result, for the next page. It belongs to one account: pass that account with it, never \"all\".")
const FORMAT = str('Optional. PLAIN_TEXT (the default), FULL_CONTENT (adds the HTML) or METADATA_ONLY (headers and a short preview).', { enum: ['PLAIN_TEXT', 'FULL_CONTENT', 'METADATA_ONLY'] })
const BODY = str("The message as plain text. Don't use Markdown.")
const HTML = str('Optional. The message as HTML. With both, body is the plain-text version.')
const ATTACHMENTS = {
  type: 'array',
  description: 'Optional. Files to attach, 25 MB together at most.',
  items: {
    type: 'object',
    required: ['content'],
    properties: {
      content: str('The file, base64-encoded.'),
      filename: str('The file name people see, such as "invoice.pdf".'),
      mimeType: str('Optional. The media type. application/octet-stream when left out.'),
      inline: bool('Optional. true for a picture shown inside htmlBody, as <img src="cid:attN"> with N its place in attachments, counted from 0.')
    }
  }
}
const TO = emails('Email addresses.')
const CC = emails('Optional. Email addresses in Cc.')
const BCC = emails('Optional. Email addresses in Bcc.')
const SEND_NOTE = '\n\nOnly call this after the person has seen the final recipients, subject and text and clearly said to send it. When unsure, use create_draft instead.'

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const CHANGE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const ADD = { ...CHANGE, idempotentHint: false }
const REMOVE = { ...CHANGE, destructiveHint: true }
const SEND = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }

const tool = (name, title, annotations, description, properties = {}, required = [], account = ACCOUNT) => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties: { ...properties, ...(account ? { account } : {}) }, ...(required.length ? { required } : {}) },
  annotations: { title, ...annotations }
})

export const TOOLS = [
  tool('list_accounts', 'List Yahoo accounts', READ, 'Lists the Yahoo accounts you can use here and which one is the default. Never returns secrets.', {}, [], null),
  tool(
    'search_threads',
    'Search email threads',
    READ,
    'Finds email threads in Yahoo Mail, newest first. Without a query it lists the newest mail.\n\nLooks in every folder except Drafts, Spam and Trash, unless the query names a folder with in:. Naming one (in:inbox) is faster in an account with many folders.\n\nEach thread has its id and up to 3 matching messages: from, to, date, subject, folder, unread, starred, answered (you replied to it), attachments and a short preview. Use get_thread for the whole conversation and its text.',
    {
      query: str(
        'Optional. What to look for. Words match anywhere in a mail; everything must match unless joined by OR. Operators: from: to: cc: bcc: (an address, a name or me), subject:, in: (inbox, sent, drafts, archive, spam, trash, a folder name in quotes, or anywhere), is:unread, is:read, is:starred, is:unstarred, is:answered, is:unanswered, has:attachment, filename:pdf, after:2026/12/01 (that day too), before:2026/12/31 (not that day), on:2026/12/31, newer_than:7d, older_than:1m (d, w, m or y; whole days), larger:5M, smaller:1M, "exact words", OR, ( ), and - to leave something out. Examples: is:unread in:inbox newer_than:2d; from:asha (invoice OR bill) has:attachment.'
      ),
      pageSize: PAGE_SIZE,
      pageToken: PAGE_TOKEN
    },
    [],
    ACCOUNT_OR_ALL
  ),
  tool(
    'get_thread',
    'Get email thread',
    READ,
    'Reads a whole conversation, oldest message first, with your own replies from Sent. Gives the newest 25 messages of a longer one. Reading never marks mail as read. Attachments are listed by name, type and size.',
    { threadId: THREAD_ID, messageFormat: FORMAT },
    ['threadId']
  ),
  tool('get_message', 'Get email message', READ, 'Reads one message. Reading never marks it as read. Attachments are listed by name, type and size.', { messageId: MESSAGE_ID, messageFormat: FORMAT }, ['messageId']),
  tool('list_folders', 'List folders', READ, "Lists the account's folders, with how many messages and how many unread ones each holds."),
  tool(
    'list_drafts',
    'List draft emails',
    READ,
    'Lists drafts, newest first.',
    { query: str('Optional. The same words and operators as search_threads, except in:, has:attachment and filename:.'), pageSize: PAGE_SIZE, pageToken: PAGE_TOKEN },
    [],
    ACCOUNT_OR_ALL
  ),
  tool('get_draft', 'Get draft email', READ, 'Reads one draft.', { draftId: DRAFT_ID, messageFormat: FORMAT }, ['draftId']),

  tool(
    'create_draft',
    'Create draft email',
    ADD,
    'Saves a new draft in Yahoo Mail. For a reply, pass replyToMessageId: the subject and the thread are then filled in.',
    { to: TO, cc: CC, bcc: BCC, subject: str('The subject.'), body: BODY, htmlBody: HTML, attachments: ATTACHMENTS, replyToMessageId: str('Optional. The id of the message this answers.') }
  ),
  tool(
    'update_draft',
    'Update draft email',
    ADD,
    "Changes a draft. What you leave out stays as it is, attachments too. The result has the draft's new id: use that one from then on.",
    { draftId: DRAFT_ID, to: TO, cc: CC, bcc: BCC, subject: str('The subject.'), body: BODY, htmlBody: HTML, attachments: { ...ATTACHMENTS, description: 'Optional. Replaces every attachment of the draft; [] removes them. 25 MB together at most.' } },
    ['draftId']
  ),
  tool('delete_draft', 'Delete draft email', REMOVE, "Deletes a draft for good. It doesn't go to Trash.", { draftId: DRAFT_ID }, ['draftId']),

  tool(
    'mark_thread',
    'Mark thread read, unread or starred',
    CHANGE,
    'Marks a thread as read or unread, or adds or removes its star. Unread and starred go on its newest received message; read and unstarred go on all of them.',
    { threadId: THREAD_ID, unread: bool('true for unread, false for read.'), starred: bool('true to star, false to remove the star.') },
    ['threadId']
  ),
  tool(
    'mark_message',
    'Mark message read, unread or starred',
    CHANGE,
    'Marks one message as read or unread, or adds or removes its star.',
    { messageId: MESSAGE_ID, unread: bool('true for unread, false for read.'), starred: bool('true to star, false to remove the star.') },
    ['messageId']
  ),
  tool(
    'move_thread',
    'Move thread to folder',
    CHANGE,
    'Moves a thread to another folder. Use "archive" to archive it. A mail is in one folder at a time. Your own messages in the thread stay in Sent.',
    { threadId: THREAD_ID, folder: str('Where to: inbox, archive or a folder name from list_folders.') },
    ['threadId', 'folder']
  ),
  tool('move_message', 'Move message to folder', CHANGE, 'Moves one message to another folder. Use "archive" to archive it.', { messageId: MESSAGE_ID, folder: str('Where to: inbox, archive or a folder name from list_folders.') }, ['messageId', 'folder']),
  tool('trash_thread', 'Move thread to Trash', REMOVE, 'Moves a thread to Trash. Yahoo empties Trash by itself after some days. Your own messages in the thread stay in Sent.', { threadId: THREAD_ID }, ['threadId']),
  tool('untrash_thread', 'Remove thread from Trash', CHANGE, 'Moves a thread from Trash back to the inbox.', { threadId: THREAD_ID }, ['threadId']),
  tool('trash_message', 'Move message to Trash', REMOVE, 'Moves one message to Trash. Yahoo empties Trash by itself after some days.', { messageId: MESSAGE_ID }, ['messageId']),
  tool('untrash_message', 'Remove message from Trash', CHANGE, 'Moves one message from Trash back to the inbox.', { messageId: MESSAGE_ID }, ['messageId']),
  tool('mark_thread_spam', 'Mark thread as spam', REMOVE, 'Moves a thread to Spam.', { threadId: THREAD_ID }, ['threadId']),
  tool('unmark_thread_spam', 'Unmark thread as spam', CHANGE, 'Moves a thread from Spam back to the inbox.', { threadId: THREAD_ID }, ['threadId']),
  tool('mark_message_spam', 'Mark message as spam', REMOVE, 'Moves one message to Spam.', { messageId: MESSAGE_ID }, ['messageId']),
  tool('unmark_message_spam', 'Unmark message as spam', CHANGE, 'Moves one message from Spam back to the inbox.', { messageId: MESSAGE_ID }, ['messageId']),
  tool('create_folder', 'Create folder', ADD, 'Makes a new folder.', { name: str('The name. "Parent/Child" makes a folder inside another.') }, ['name']),
  tool('rename_folder', 'Rename folder', ADD, "Renames one of the person's own folders. The mail in it stays.", { folder: str('The folder, from list_folders.'), name: str('The new name.') }, ['folder', 'name']),

  tool(
    'send_message',
    'Send email message',
    SEND,
    `Sends a new mail at once, or an existing draft with draftId.${SEND_NOTE}`,
    { to: TO, cc: CC, bcc: BCC, subject: str('The subject.'), body: BODY, htmlBody: HTML, attachments: ATTACHMENTS, replyToMessageId: str('Optional. The id of the message this answers.'), draftId: str('Optional. Send this draft as it is saved; leave everything else out.') }
  ),
  tool(
    'reply',
    'Reply to email',
    SEND,
    `Replies to a message at once, in its thread. For a thread, use the id of its newest message.${SEND_NOTE}`,
    { messageId: MESSAGE_ID, body: BODY, htmlBody: HTML, replyAll: bool('Optional. true to answer everyone in To and Cc as well.'), to: emails('Optional. Answer these addresses instead of the sender.'), cc: CC, bcc: BCC, attachments: ATTACHMENTS },
    ['messageId']
  ),
  tool(
    'forward',
    'Forward email',
    SEND,
    `Forwards a message at once, with its attachments.${SEND_NOTE}`,
    { messageId: MESSAGE_ID, to: TO, cc: CC, bcc: BCC, body: str('Optional. Your words above the forwarded message, as plain text.'), htmlBody: str('Optional. The same as HTML.'), attachments: ATTACHMENTS },
    ['messageId']
  )
]
