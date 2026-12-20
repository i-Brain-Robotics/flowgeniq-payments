import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID, randomBytes } from 'node:crypto'
import { createApp } from '../app.mjs'
import { validateCatalog } from '../catalog.mjs'
import catalog from '../catalog.json' with { type: 'json' }

test('FrameIQ on the shared HTTP server restricts mode, plans, ownership and disclosure', async (t) => {
  const env = {
    PAYMENT_MODE: 'test',
    PAYPAL_MODE: 'sandbox',
    PAYPAL_CLIENT_ID: 'fixture-client',
    PAYPAL_CLIENT_SECRET: 'fixture-secret',
    PAYPAL_WEBHOOK_ID: 'fixture-hook',
    PUBLIC_BASE_URL: 'https://flowgeniq-payments.onrender.com',
    FRAMEIQ_PLAN_IDS: 'P-DEMO',
    FRAMEIQ_PAYPAL_WEBHOOK_ID: 'frameiq-hook',
    FRAMEIQ_BILLING_TOKEN: randomBytes(32).toString('base64url'),
  }
  const auth = 'Bearer ' + env.FRAMEIQ_BILLING_TOKEN,
    nonce = randomUUID()
  const calls = []
  const fetcher = async (url, init) => {
    const { origin, pathname: path } = new URL(url)
    assert.equal(origin, 'https://api-m.sandbox.paypal.com')
    assert.equal(init.redirect, 'error')
    calls.push(path)
    if (path === '/v1/oauth2/token')
      return Response.json({ access_token: 'fixture-api' })
    assert.equal(init.headers.Authorization, 'Bearer fixture-api')
    const data = init.body ? JSON.parse(init.body) : null
    if (path.endsWith('/plans/P-DEMO'))
      return Response.json({ status: 'ACTIVE', unrelated: 'unnecessary' })
    if (path.endsWith('/subscriptions')) {
      assert.equal(init.headers['PayPal-Request-Id'], nonce)
      assert.equal(data.custom_id, 'frameiq:' + nonce)
      assert.equal(
        data.application_context.return_url,
        'https://frameiq-studio-o8u7.onrender.com/?subscription=return',
      )
      return Response.json({
        id: 'I-123',
        links: [
          { rel: 'approve', href: 'https://www.sandbox.paypal.com/approve' },
          { rel: 'edit', href: 'unused' },
        ],
      })
    }
    if (path.endsWith('/subscriptions/I-123'))
      return Response.json({
        id: 'I-123',
        custom_id: 'frameiq:' + nonce,
        plan_id: 'P-DEMO',
        status: 'ACTIVE',
        subscriber: { email_address: 'private' },
      })
    if (path.endsWith('/subscriptions/I-123/cancel'))
      return new Response(null, { status: 204 })
    if (path.endsWith('/verify-webhook-signature')) {
      assert.equal(data.webhook_id, env.FRAMEIQ_PAYPAL_WEBHOOK_ID)
      return Response.json({ verification_status: 'SUCCESS' })
    }
    throw Error('Unexpected upstream request')
  }
  const app = createApp(env, validateCatalog(catalog), { fetcher })
  const srv = createServer(app.handle).listen(0, '127.0.0.1')
  await once(srv, 'listening')
  t.after(async () => {
    srv.close()
    await app.close()
  })
  const base = 'http://127.0.0.1:' + srv.address().port,
    path = '/v1/billing/subscriptions'
  const post = (message, h = {}) =>
    fetch(base + '/api/frameiq/paypal', {
      method: 'POST',
      headers: {
        authorization: auth,
        'Content-Type': 'application/json',
        ...h,
      },
      body: JSON.stringify({ live: false, ...message }),
    })
  const plan = { path: '/v1/billing/plans/P-DEMO' }
  const subscription = {
    path,
    nonce,
    data: {
      custom_id: nonce,
      plan_id: 'P-DEMO',
      application_context: { return_url: 'https://example.org' },
    },
  }
  assert.equal((await post(plan, { origin: env.PUBLIC_BASE_URL })).status, 403)
  assert.equal((await post(plan, { cookie: 'shop=demo' })).status, 403)
  assert.equal(
    (await post(plan, { authorization: 'Bearer invalid' })).ok,
    false,
  )
  for (const denied of [
    { ...plan, live: true },
    { path: '/v1/billing/plans/P-OTHER' },
    { path: '/v2/checkout/orders' },
    subscription,
  ])
    assert.equal((await post(denied)).ok, false)
  assert.equal(calls.length, 0)
  assert.deepEqual(await (await post(plan)).json(), { status: 'ACTIVE' })
  env.FRAMEIQ_CREATE_SUBSCRIPTIONS = 'true'
  assert.deepEqual(await (await post(subscription)).json(), {
    id: 'I-123',
    links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/approve' }],
  })
  const sub = { path: path + '/I-123', binding: nonce }
  assert.deepEqual(await (await post(sub)).json(), {
    id: 'I-123',
    plan_id: 'P-DEMO',
    custom_id: nonce,
    status: 'ACTIVE',
  })
  const cancel = { path: sub.path + '/cancel', nonce: randomUUID() }
  assert.equal((await post({ ...cancel, binding: randomUUID() })).ok, false)
  assert.equal(calls.includes(cancel.path), false)
  assert.deepEqual(await (await post({ ...cancel, binding: nonce })).json(), {})
  assert.deepEqual(
    await (
      await post({
        path: '/v1/notifications/verify-webhook-signature',
        data: { webhook_event: { id: 'evt' }, webhook_id: 'other' },
      })
    ).json(),
    { verification_status: 'SUCCESS' },
  )
  assert.equal((await fetch(base + '/healthz')).status, 200)
})
