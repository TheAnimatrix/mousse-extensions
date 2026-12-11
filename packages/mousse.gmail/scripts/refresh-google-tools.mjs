#!/usr/bin/env node
// Refreshes lib/google-tools.json, the vendored snapshot of Google's Gmail MCP tool schemas.
// The server lists tools from this file, so listing never needs the network and schemas only change when this runs.
//
//   node scripts/refresh-google-tools.mjs
//
// `tools/list` needs no token. `self` holds every /mcp/v1self tool (the ones the server proxies). `local` holds the
// /mcp/v1 schemas of send_message, reply and forward, which the server runs itself through the Gmail REST API.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const BASE = 'https://gmailmcp.googleapis.com/mcp'
const LOCAL = ['send_message', 'reply', 'forward']

async function listTools(path) {
  const res = await fetch(`${BASE}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
  })
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`)
  const body = await res.json()
  if (!Array.isArray(body?.result?.tools)) throw new Error(`${path}: no tools in the answer`)
  return body.result.tools
}

const self = await listTools('v1self')
const full = await listTools('v1')
const local = LOCAL.map((name) => {
  const tool = full.find((t) => t.name === name)
  if (!tool) throw new Error(`/mcp/v1 has no ${name}`)
  return tool
})
const snapshot = {
  source: `${BASE}/v1self (self) and ${BASE}/v1 (local)`,
  fetchedAt: new Date().toISOString().slice(0, 10),
  self,
  local
}
const out = fileURLToPath(new URL('../lib/google-tools.json', import.meta.url))
writeFileSync(out, JSON.stringify(snapshot, null, 1) + '\n')
console.log(`Wrote ${out}: ${self.length} proxied tools, ${local.length} local tools.`)
