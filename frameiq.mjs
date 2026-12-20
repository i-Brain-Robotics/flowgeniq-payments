// Optional extension for the independent FlowGenIQ payments server.
// This file is not a generic PayPal proxy. Only the fixed billing operations below are accepted.
import { timingSafeEqual } from 'node:crypto'
const site = 'https://frameiq-studio-o8u7.onrender.com'
function requireOk(condition) {
  if (!condition) throw Error('FrameIQ billing request unavailable.')
}
const match = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b))
const uuid = /^[a-f0-9-]{36}$/
export function authorize(env, header) {
  requireOk(
    /^[a-zA-Z0-9_-]{43,120}$/.test(env.FRAMEIQ_BILLING_TOKEN || '') &&
      match(header, 'Bearer ' + env.FRAMEIQ_BILLING_TOKEN),
  )
}
export async function frameiq(env, cfg, header, msg, send = fetch) {
  authorize(env, header)
  requireOk(
    cfg.baseUrl === 'https://flowgeniq-payments.onrender.com' &&
      cfg.providers.includes('paypal') &&
      cfg.paypalClient &&
      cfg.paypalSecret &&
      env.FRAMEIQ_PAYPAL_WEBHOOK_ID &&
      ['test', 'live'].includes(cfg.mode),
  )
  const live = cfg.mode === 'live'
  requireOk(
    msg.live === live &&
      cfg.paypalBase ===
        'https://api-m.' + (live ? '' : 'sandbox.') + 'paypal.com',
  )
  const allow = new Set(
    (env.FRAMEIQ_PLAN_IDS || '')
      .split(',')
      .filter((v) => /^P-[A-Z0-9-]+$/.test(v)),
  )
  const { path, data, binding, nonce } = msg
  const plan = path?.match(/^\/v1\/billing\/plans\/(P-[A-Z0-9-]+)$/)
  const sub = path?.match(
    /^\/v1\/billing\/subscriptions\/(I-[A-Z0-9-]+)(\/cancel)?$/,
  )
  const verify = path === '/v1/notifications/verify-webhook-signature'
  const create = path === '/v1/billing/subscriptions'
  requireOk(
    plan
      ? allow.has(plan[1]) && !data
      : sub
        ? uuid.test(binding) && (!sub[2] || uuid.test(nonce))
        : verify
          ? !!data?.webhook_event
          : create &&
            allow.has(data?.plan_id) &&
            uuid.test(nonce) &&
            data.custom_id === nonce &&
            env.FRAMEIQ_CREATE_SUBSCRIPTIONS === 'true',
  )
  const options = { redirect: 'error', signal: AbortSignal.timeout(12000) }
  const auth = Buffer.from(cfg.paypalClient + ':' + cfg.paypalSecret).toString(
    'base64',
  )
  const r = await send(cfg.paypalBase + '/v1/oauth2/token', {
    ...options,
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + auth,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  })
  requireOk(r.ok)
  const bearer = (await r.json()).access_token
  requireOk(typeof bearer === 'string' && bearer.length)
  async function run(path, body, key) {
    const result = await send(cfg.paypalBase + path, {
      ...options,
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + bearer,
        'Content-Type': 'application/json',
        ...(key ? { 'PayPal-Request-Id': key } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    requireOk(result.ok)
    return result.status === 204 ? {} : result.json()
  }
  if (verify) {
    const {
      auth_algo,
      cert_url,
      transmission_id,
      transmission_sig,
      transmission_time,
      webhook_event,
    } = data
    const v = await run(path, {
      auth_algo,
      cert_url,
      transmission_id,
      transmission_sig,
      transmission_time,
      webhook_event,
      webhook_id: env.FRAMEIQ_PAYPAL_WEBHOOK_ID,
    })
    return { verification_status: v.verification_status }
  }
  if (plan) {
    const { status, billing_cycles, payment_preferences, taxes } =
      await run(path)
    return { status, billing_cycles, payment_preferences, taxes }
  }
  if (create) {
    const o = await run(
      path,
      {
        plan_id: data.plan_id,
        custom_id: 'frameiq:' + nonce,
        application_context: {
          user_action: 'SUBSCRIBE_NOW',
          shipping_preference: 'NO_SHIPPING',
          return_url: site + '/?subscription=return',
          cancel_url: site + '/?subscription=cancel',
        },
      },
      nonce,
    )
    return {
      id: o.id,
      links: o.links
        ?.filter((l) => l.rel === 'approve')
        .map(({ rel, href }) => ({ rel, href })),
    }
  }
  const remote = await run('/v1/billing/subscriptions/' + sub[1])
  requireOk(
    remote.id === sub[1] &&
      remote.custom_id === 'frameiq:' + binding &&
      allow.has(remote.plan_id),
  )
  if (sub[2])
    return run(path, { reason: 'Cancelled by the FrameIQ subscriber.' }, nonce)
  return {
    id: remote.id,
    plan_id: remote.plan_id,
    custom_id: binding,
    status: remote.status,
  }
}
