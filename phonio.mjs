// Deploy in MD's payments workspace. Never transfer PayPal credentials to the voice app.
import {createHash} from 'node:crypto';

const RATE_CENTS = 18;
const allowances = new Map([['starter',50],['growth',150],['pro',250]]);
const fees = new Map([['starter',4900],['growth',7900],['pro',9900]]);
const usd = n => ({currency_code:'USD',value:(n/100).toFixed(2)});
const planName = plan => plan[0].toUpperCase()+plan.slice(1);
function purchaseDetails(g){
  const amount=usd(g.cents);
  if(g.topup===true)return {amount,description:`Phonio additional US voice · ${g.minutes} minutes for the current month`};
  if(!g.subscription)return {amount,description:g.qa?'Phonio checkout test · full refund':
    `Phonio prepaid US voice · $${(RATE_CENTS/100).toFixed(2)} per minute`};
  const plan=planName(g.plan);
  const item=(sku,name,cost)=>({sku,name,quantity:'1',category:'DIGITAL_GOODS',unit_amount:usd(cost)});
  if(g.bundle===true){
    const name=`Phonio ${plan} · one month including ${allowances.get(g.plan)} US voice minutes`;
    return {description:name, amount:{...amount,breakdown:{item_total:amount}},
      items:[item('phonio-bundle-'+g.plan,name,g.cents)]};
  }
  return {
    description:`Phonio ${plan} monthly fee $${usd(g.fee_cents).value} + US voice $${usd(g.voice_cents).value} at $${usd(RATE_CENTS).value}/min`,
    amount:{...amount,breakdown:{item_total:amount}},
    items:[
      item('phonio-monthly-'+g.plan,`Phonio ${plan} · one month of workspace access`,g.fee_cents),
      item('phonio-us-voice',`Phonio US voice time · $${usd(RATE_CENTS).value}/minute`,g.voice_cents)
    ]
  };
}
import {qaOrigin,qaVoice} from './phonio-stripe.mjs';
const ROOT = {dedicated:'https://phonio-payments.onrender.com',flowgeniq:'https://flowgeniq-payments.onrender.com'};
const API = {sandbox:'https://api-m.sandbox.paypal.com',live:'https://api-m.paypal.com'};
const EVENTS = ['CHECKOUT.ORDER.APPROVED','PAYMENT.CAPTURE.COMPLETED','PAYMENT.CAPTURE.REFUNDED','PAYMENT.CAPTURE.REVERSED'];
const valid = (test) => { if (!test) throw Error('Payment verification failed'); };
const id = v => typeof v === 'string' && /^[A-Z0-9]{8,40}$/.test(v);
const vaulted = x=>typeof x==='string' && /^[A-Za-z0-9_-]{5,128}$/.test(x);
const reference = v => typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const requestId = (ref,action) => createHash('sha256').update('phonio:'+ref+':'+action).digest('hex').slice(0,36);
function cents(amount){
  valid(amount?.currency_code==='USD' && typeof amount.value==='string' && /^\d{1,8}(\.\d{1,2})?$/.test(amount.value));
  const [d,c=''] = amount.value.split('.');
  return Number(d)*100 + Number(c.padEnd(2,'0'));
}
function captureId(resource) {
  const related = resource.supplementary_data?.related_ids?.capture_id;
  if(id(related))return related;
  const link = resource.links?.find(l=>l.rel==='up')?.href;
  return typeof link==='string' && link.match(/\/v2\/payments\/captures\/([A-Z0-9]{8,40})$/)?.[1];
}
function inspectOrder(order, grant) {
  const unit = order.purchase_units?.[0];
  valid(order.intent==='CAPTURE' && order.purchase_units?.length===1 && id(order.id)
    && (!grant.remote || grant.remote===order.id) && unit.custom_id==='phonio:'+grant.ref
    && unit.invoice_id==='PH-'+grant.ref && cents(unit.amount)===grant.cents);
  // An order started on the previous release may have no item array.
  // For itemized orders, reject an altered split even when the total still matches.
  if(grant.bundle || (grant.subscription && unit.items!==undefined)){
    valid(Array.isArray(unit.items) && unit.items.length===(grant.bundle ? 1 : 2) &&
      cents(unit.amount.breakdown?.item_total)===grant.cents);
    for(const expected of purchaseDetails(grant).items){
      const actual=unit.items.find(item=>item.sku===expected.sku);
      valid(actual?.quantity==='1' && cents(actual.unit_amount)===cents(expected.unit_amount));
    }
  }
  return unit;
}

export function createPhonio(env, service='dedicated', fetcher=fetch) {
  const mode=env.PAYPAL_MODE, base=API[mode];
  const sandbox=mode==='sandbox' && service==='flowgeniq' && env.PAYMENT_MODE==='test' &&
    env.PHONIO_ISOLATED_TEST==='true' && env.RENDER_EXTERNAL_URL===qaOrigin;
  const origin=sandbox?qaOrigin:ROOT[service];
  const voice=sandbox?qaVoice:'https://phonio.onrender.com';
  const PHONIO=voice+'/api/v1/billing/paypal';
  const hook=env.PAYPAL_WEBHOOK_ID, merchant=env.PHONIO_PAYPAL_MERCHANT_ID;
  const enabled = Boolean(origin && ['live','sandbox'].includes(mode) && env.PAYPAL_CLIENT_ID
    && env.PAYPAL_CLIENT_SECRET && hook && /^[a-zA-Z0-9-]{5,80}$/.test(hook));
  const checkout=enabled && env.PHONIO_PAYPAL_CHECKOUT===mode && id(merchant);
  let auth,expires=0;
  async function request(url, init={}){
    const r=await fetcher(url,{...init,redirect:'error',signal:AbortSignal.timeout(9000)});
    valid(r.ok);
    return r.json();
  }
  async function api(path,body,requestID) {
    valid(enabled);
    if(!auth || Date.now()>=expires){
      const cred=Buffer.from(env.PAYPAL_CLIENT_ID+':'+env.PAYPAL_CLIENT_SECRET).toString('base64');
      const info=await request(base+'/v1/oauth2/token',{method:'POST',
        headers:{Authorization:'Basic '+cred,'Content-Type':'application/x-www-form-urlencoded'},
        body:'grant_type=client_credentials'});
      valid(info.access_token && info.token_type?.toLowerCase()==='bearer');
      auth=info.access_token;
      expires=Date.now() + 1000*Math.max(0,Number(info.expires_in||0)-90);
    }
    return request(base+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json',Prefer:'return=representation',
        ...(requestID?{'PayPal-Request-Id':requestID}:{})},...(body?{body:JSON.stringify(body)}:{})});
  }
  async function verify(){
    const info=await api('/v1/notifications/webhooks/'+hook);
    const types=new Set((info.event_types||[]).map(e=>e.name));
    const destination=info.id===hook && info.url===origin+'/payments/webhooks/paypal';
    const missing=EVENTS.filter(type=>!types.has('*')&&!types.has(type));
    const webhook=destination && missing.length===0;
    return {service,mode,authenticated:true,ready:webhook,webhook,destination,missing,
      checkout:checkout && webhook,bundles:true,order_format:'phonio-monthly-items-v1'};
  }
  async function run(authorization) {
    valid(enabled && typeof authorization==='string' && /^Bearer [\w.-]{50,2000}$/.test(authorization));
    // Resolve the short-lived grant directly at the fixed issuer. No client amount or return URL.
    const g=await request(PHONIO+'/grant',{method:'POST',headers:{Authorization:authorization}});
    valid(g.service===service && g.mode===mode && g.aud==='phonio-paypal-v1' &&
      g.iss===voice && g.exp*1000>Date.now());
    if(g.action==='verify')return verify();
    valid(reference(g.ref) && Number.isInteger(g.minutes) && g.minutes>=1 && g.minutes<=Math.floor(310000/RATE_CENTS)
      && g.currency==='USD' && Number.isSafeInteger(g.cents) && g.cents>=(g.topup===true ? RATE_CENTS : 1000) && g.cents<=310000
      && Math.floor(g.cents/RATE_CENTS)===g.minutes && id(merchant));
    const receipt = {mode,service,ref:g.ref,currency:'USD',cents:g.cents};
    if(g.action==='create'||g.action==='renew'){
      const renew=g.action==='renew';
      if(g.topup!==undefined){
        valid(g.topup===true && !g.subscription && !g.qa && !renew && !g.save &&
          g.minutes*RATE_CENTS===g.cents && g.bundle===undefined && g.plan===undefined &&
          g.voice_cents===undefined && g.fee_cents===undefined);
      }else if(g.bundle!==undefined){
        valid(g.bundle===true && g.subscription===true && !g.qa && (!renew || g.reason==='monthly') &&
          fees.get(g.plan)===g.cents && g.fee_cents===g.cents && g.voice_cents===0 &&
          g.included_minutes===allowances.get(g.plan));
      }else if(g.subscription!==undefined || g.plan!==undefined || g.fee_cents!==undefined || g.voice_cents!==undefined){
        valid(g.subscription===true && fees.get(g.plan)===g.fee_cents && !g.qa && (!renew || g.reason==='monthly') &&
          Number.isSafeInteger(g.fee_cents) && g.fee_cents>0 &&
          Number.isSafeInteger(g.voice_cents) && g.voice_cents>=1000 &&
          g.fee_cents + g.voice_cents === g.cents);
      }else valid(mode==='sandbox'||g.qa===true);
      valid(!renew || (g.consent===true && vaulted(g.vault) && ['monthly','refill'].includes(g.reason)));
      valid(!g.qa || (!renew && !g.save && g.cents===1000));
      valid(!g.save || (!renew && g.consent===true));
      valid(!g.guest || (g.guest===true && !renew && !g.save));
      const attributes=g.save?{attributes:{vault:{store_in_vault:'ON_SUCCESS',usage_type:'MERCHANT',customer_type:'CONSUMER'}}}:{};
      valid(checkout && (await verify()).webhook);
      const back=voice+'/dashboard/billing?checkout=';
      const order=await api('/v2/checkout/orders',{
        intent:'CAPTURE',
        purchase_units:[{custom_id:'phonio:'+g.ref,invoice_id:'PH-'+g.ref,
          ...purchaseDetails(g),payee:{merchant_id:merchant}}],
        payment_source:{paypal:renew?{vault_id:g.vault}:{...attributes,experience_context:{brand_name:'Phonio',user_action:'PAY_NOW',
          ...(g.guest===true?{landing_page:'GUEST_CHECKOUT'}:{}),
          shipping_preference:'NO_SHIPPING',return_url:back+'paypal&reference='+g.ref,
          cancel_url:back+'cancelled'}}}
      },requestId(g.ref,'create'));
      if(renew){
        valid(id(order.id) && ['COMPLETED','APPROVED','PENDING','PAYER_ACTION_REQUIRED','CREATED'].includes(order.status));
        return {...receipt,remote:order.id};
      }
      valid(id(order.id) && ['CREATED','PAYER_ACTION_REQUIRED'].includes(order.status));
      if(order.purchase_units)inspectOrder(order,g);
      const href=order.links?.find(l=>['approve','payer-action'].includes(l.rel))?.href;
      const u=new URL(href);
      valid(u.origin===(mode==='live'?'https://www.paypal.com':'https://www.sandbox.paypal.com')
        && !u.username && !u.password && /^\/checkoutnow\/?$/.test(u.pathname)
        && u.searchParams.get('token')===order.id);
      return {...receipt,remote:order.id,url:u.origin+'/checkoutnow?token='+order.id};
    }
    valid(id(g.remote) && ['status','capture','refund-test'].includes(g.action));
    const route='/v2/checkout/orders/'+g.remote;
    let order=await api(route);
    let unit=inspectOrder(order,g);
    valid(unit.payee?.merchant_id===merchant);
    if(g.action==='capture' && order.status==='APPROVED'){
      valid(checkout && (await verify()).webhook);
      try {await api(route+'/capture',{},requestId(g.ref,'capture'));}
      catch { /* A lost response may have settled. Only trust the subsequent read. */ }
      order=await api(route);
      unit=inspectOrder(order,g);
      valid(unit.payee?.merchant_id===merchant);
    }
    receipt.remote=order.id;
    if(g.action==='refund-test')valid(g.qa===true && g.cents===1000 && id(g.capture));
    if(order.status!=='COMPLETED')return {...receipt,status:order.status==='APPROVED'?'approved':'unpaid'};
    const captures=unit.payments?.captures;
    valid(captures?.length===1 && id(captures[0].id) && cents(captures[0].amount)===g.cents);
    const cap=await api('/v2/payments/captures/'+captures[0].id);
    valid(cap.id===captures[0].id && cap.final_capture===true && cents(cap.amount)===g.cents
      && cap.supplementary_data?.related_ids?.order_id===order.id
      && (!cap.payee || cap.payee.merchant_id===merchant));
    if(cap.status==='PENDING')return {...receipt,status:'pending'};
    valid(['COMPLETED','REFUNDED','PARTIALLY_REFUNDED','REVERSED'].includes(cap.status));
    if(g.action==='refund-test'){
      valid(g.capture===cap.id);
      if(cap.status==='COMPLETED'){
        const refund=await api('/v2/payments/captures/'+cap.id+'/refund',{},requestId(g.ref,'refund'));
        valid(id(refund.id) && ['COMPLETED','PENDING'].includes(refund.status) && cents(refund.amount)===g.cents);
        return {...receipt,status:'refund-submitted',capture:cap.id};
      }
    }
    let refunded=0;
    const seen=new Set();
    for(const refund of unit.payments.refunds||[]){
      if(refund.status!=='COMPLETED')continue;
      valid(id(refund.id) && !seen.has(refund.id));
      seen.add(refund.id);refunded+=cents(refund.amount);
    }
    if(cap.status==='REFUNDED'||cap.status==='REVERSED')refunded=g.cents;
    if(g.event){
      valid(/^[a-zA-Z0-9-]{5,160}$/.test(g.event));
      const ev=await api('/v1/notifications/webhooks-events/'+g.event);
      valid(ev.id===g.event && ev.event_type==='PAYMENT.CAPTURE.REVERSED' && ev.resource?.id===cap.id);
      refunded=g.cents;
    }
    valid(refunded<=g.cents && (cap.status!=='PARTIALLY_REFUNDED'||refunded>0));
    const vault=order.payment_source?.paypal?.attributes?.vault;
    const saved=g.save===true && !refunded && vault?.status==='VAULTED' && vaulted(vault.id);
    return {...receipt,status:'paid',capture:cap.id,final:true,refunded,...(saved?{vault:vault.id}:{})};
  }

  // Call after PayPal has verified the original webhook. Phonio fetches the order afresh.
  async function notify(event) {
    if(!enabled || !EVENTS.includes(event.event_type))return false;
    const r=event.resource||{};
    const approval=event.event_type==='CHECKOUT.ORDER.APPROVED';
    let remote=approval?r.id:r.supplementary_data?.related_ids?.order_id;
    if(!id(remote) && event.event_type==='PAYMENT.CAPTURE.REFUNDED'){
      const cap=captureId(r);
      if(id(cap))remote=(await api('/v2/payments/captures/'+cap)).supplementary_data?.related_ids?.order_id;
    }
    if(!id(remote))return false;
    const order=await api('/v2/checkout/orders/'+remote);
    const custom=order.purchase_units?.[0]?.custom_id;
    if(!custom?.startsWith('phonio:') || !reference(custom.slice(7)))return false;
    valid(order.id===remote && typeof event.id==='string');
    const notification={reference:custom.slice(7),order_id:remote,
      ...(event.event_type==='PAYMENT.CAPTURE.REVERSED'?{reversal:event.id}:{})};
    const resp=await fetcher(PHONIO+'/notify',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(notification),redirect:'error',signal:AbortSignal.timeout(23000)});
    valid(resp.ok);
    return true;
  }
  async function webhook(headers,event){
    const fields=['auth-algo','cert-url','transmission-id','transmission-sig','transmission-time'];
    const proof={webhook_id:hook,webhook_event:event};
    for(const name of fields) {
      const v=headers['paypal-'+name];
      valid(typeof v==='string' && v.length>0 && v.length<3000);
      proof[name.replaceAll('-','_')]=v;
    }
    const r=await api('/v1/notifications/verify-webhook-signature',proof);
    valid(r.verification_status==='SUCCESS');
    return notify(event);
  }
  return {run,notify,webhook,enabled};
}
