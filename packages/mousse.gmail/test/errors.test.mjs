import assert from 'node:assert/strict'
import { test } from 'node:test'
import { explainGoogleError } from '../lib/errors.mjs'

const email = 'me@example.com'

test('a turned-off API names the API and links to the switch', () => {
  const text =
    'Gmail MCP API has not been used in project 123456 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=123456 then retry. SERVICE_DISABLED'
  const err = explainGoogleError({ status: 403, text, email })
  assert.equal(err.code, 'service_disabled')
  assert.match(err.message, /Gmail MCP API is turned off/)
  assert.match(err.message, /https:\/\/console\.developers\.google\.com\/apis\/api\/gmailmcp\.googleapis\.com\/overview\?project=123456 /)
  assert.match(err.message, /me@example\.com/)
})

test('a turned-off Gmail API without a link points at the library page', () => {
  const err = explainGoogleError({ status: 403, text: 'SERVICE_DISABLED', email, service: 'gmail.googleapis.com' })
  assert.match(err.message, /The Gmail API is turned off/)
  assert.match(err.message, /https:\/\/console\.cloud\.google\.com\/apis\/library\/gmail\.googleapis\.com/)
})

test('quota, scope, and sign-in failures read in plain words', () => {
  const quota = explainGoogleError({ status: 429, text: 'Quota exceeded for quota metric', email })
  assert.equal(quota.code, 'quota')
  assert.match(quota.message, /used up/)
  assert.equal(explainGoogleError({ status: 403, text: 'RESOURCE_EXHAUSTED', email }).code, 'quota')

  const scope = explainGoogleError({ status: 403, text: 'Request had insufficient authentication scopes. ACCESS_TOKEN_SCOPE_INSUFFICIENT', email })
  assert.equal(scope.code, 'scope')
  assert.match(scope.message, /press Sign in again/)
  assert.match(scope.message, /insufficient authentication scopes/)

  const auth = explainGoogleError({ status: 401, text: 'Request had invalid authentication credentials.', email })
  assert.equal(auth.code, 'unauthenticated')
  assert.match(auth.message, /Sign in again/)

  assert.equal(explainGoogleError({ status: 403, text: 'Delegation denied', email }).code, 'forbidden')
})

test('ordinary tool errors pass through', () => {
  assert.equal(explainGoogleError({ status: 200, text: 'Thread not found', email }), undefined)
  assert.equal(explainGoogleError({ status: 400, text: 'Invalid argument: pageSize', email }), undefined)
})
