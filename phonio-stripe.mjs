// Phonio only. The application issues a short-lived grant, never a browser-supplied quote.
// Never log the grant, hosted URL, response body or payment credentials.
const plans = {starter:[4900,50], growth:[7900,150], pro:[9900,250]};
const liveOrigin = 'https://flowgeniq-payments.onrender.com';
export const qaOrigin = 'https://phonio-md-check-1230.onrender.com';
export const qaVoice = 'https://phonio-billing-check-1230.onrender.com';
const check = ok => { if(!ok) throw new Error('Phonio Stripe verification failed'); };
const reference = x => typeof x==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);
const isIntent = x => typeof x==='string' && /^pi_[A-Za-z0-9]{8,37}$/.test(x);
const sku = g => g.plan || 'extra';
const labels = g => ({phonio_ref:g.ref,phonio_product:sku(g),phonio_version:'1'});
function product(g) {
  check(reference(g.ref) && g.currency==='USD' && Number.isSafeInteger(g.cents) &&
    Number.isInteger(g.minutes) && !g.save && !g.schedule && !g.renew);
  if(g.plan===null){
    check(g.minutes>=3 && g.minutes<=10000 && g.cents===18*g.minutes);
    return 'Phonio additional US voice · '+g.minutes+' minutes for this month';
  }
  check(typeof g.plan==='string' && Object.hasOwn(plans,g.plan));
  const [amount,minutes]=plans[g.plan];
  check(g.cents===amount && g.minutes===minutes);
  return 'Phonio '+g.plan[0].toUpperCase()+g.plan.slice(1)+' · one month including '+minutes+' US voice minutes';
}
function matches(obj,g) {
  return Object.entries(labels(g)).every(([k,v])=>obj?.metadata?.[k]===v);
}
export function createPhonioStripe(env,cfg,fetcher=fetch){
  const live=cfg.mode==='live', mode=live?'live':'sandbox';
  const app=live?'https://phonio.onrender.com':qaVoice;
  const prefix=live?'cs_live_':'cs_test_';
  // Permit a separate restricted Phonio key without changing the shared shop.
  // If explicitly configured, never fall back to the shop key on a failure.
  const isolated=Object.hasOwn(env,'PHONIO_STRIPE_SECRET_KEY');
  const secret=isolated?env.PHONIO_STRIPE_SECRET_KEY:cfg.stripeSecret;
  const configured=cfg.providers.includes('stripe') && (live||cfg.mode==='test') &&
    cfg.baseUrl===(live?liveOrigin:qaOrigin) && cfg.stripeWebhookSecret &&
    new RegExp('^'+(isolated?'rk':'(sk|rk)')+'_'+cfg.mode+'_[a-zA-Z0-9_]{8,}$').test(secret);
  const enabled=!!configured && env.PHONIO_STRIPE_CHECKOUT===mode;
  const id=x=>typeof x==='string' && x.startsWith(prefix) && /^cs_(live|test)_[A-Za-z0-9]{10,135}$/.test(x);
  const route=app+'/api/v1/billing/card';
  async function request(url,init){
    const res=await fetcher(url,{...init,signal:AbortSignal.timeout(9500),redirect:'error'});
    if(!res.ok){
      // Fixed categories only. Never include API error text, headers, IDs or request data.
      const step=url.startsWith(route)?(url.endsWith('/grant')?'grant':'notify'):'stripe';
      const error=new Error('Phonio payment provider unavailable');
      const status=Number.isInteger(res.status)?res.status:0;
      error.code='phonio_'+step+'_'+status;
      throw error;
    }
    check(res.ok);return res.json();
  }
  async function stripe(path,body,key){
    check(configured);
    return request('https://api.stripe.com/v1/'+path,{
      method:body?'POST':'GET',
      headers:{'Authorization':'Bearer '+secret,'Stripe-Version':'2025-02-24.acacia',
        ...(body?{'Content-Type':'application/x-www-form-urlencoded','Idempotency-Key':'phonio-v1-'+key}:{})},
      ...(body?{body}:{})});
  }
  let checkedUntil=0;
  async function verify(){
    if(Date.now()>=checkedUntil){
      // A read-only permission check that does not request customer transaction data.
      const result=await stripe('checkout/sessions?limit=1&created%5Blt%5D=1');
      check(result.object==='list' && Array.isArray(result.data) && !result.data.length);
      checkedUntil=Date.now()+30000;
    }
    return {mode,service:'stripe_md',authenticated:true,webhook_configured:true,checkout:enabled};
  }
  function validateSession(s,g){
    check(id(s.id) && (!g.session || s.id===g.session) && s.object==='checkout.session' &&
      s.mode==='payment' && s.livemode===live && s.currency==='usd' && s.amount_total===g.cents &&
      s.client_reference_id===g.ref && matches(s,g));
  }
  async function create(g,name){
    check(enabled && !g.session && g.consent===true && Number.isInteger(g.expires) &&
      g.expires>Date.now()/1000+1800 && g.expires<=Date.now()/1000+7210);
    const back=app+'/dashboard/billing?checkout=';
    const b=new URLSearchParams({
      mode:'payment','payment_method_types[0]':'card','payment_intent_data[capture_method]':'manual',
      'adaptive_pricing[enabled]':'false',client_reference_id:g.ref,
      success_url:back+'stripe&reference='+g.ref,cancel_url:back+'cancelled',expires_at:String(g.expires),
      'line_items[0][price_data][currency]':'usd','line_items[0][price_data][unit_amount]':String(g.cents),
      'line_items[0][price_data][product_data][name]':name,'line_items[0][quantity]':'1'
    });
    for(const [k,v] of Object.entries(labels(g))){
      b.set('metadata['+k+']',v); b.set('payment_intent_data[metadata]['+k+']',v);
    }
    const s=await stripe('checkout/sessions',b,'create-'+g.ref);
    validateSession(s,g);
    const url=new URL(s.url);
    // Stripe may change the hosted Checkout route. Bind the returned URL to this exact session.
    const hosted=/^\/[A-Za-z0-9_-]{1,32}\/pay\/([^/]+)$/.exec(url.pathname);
    check(s.status==='open' && s.payment_status==='unpaid' && url.origin==='https://checkout.stripe.com' &&
      !url.username && !url.password && hosted?.[1]===s.id);
    return {session:s.id,url:url.href};
  }
  async function read(g,capture){
    check(id(g.session));
    const s=await stripe('checkout/sessions/'+g.session+'?expand[]=line_items&expand[]=payment_intent.latest_charge');
    validateSession(s,g);
    if(!live)console.info('Stripe QA receipt',s.status,s.payment_status,s.payment_intent?.status);
    const item=s.line_items?.data?.[0];
    check(s.line_items?.data?.length===1 && !s.line_items.has_more && item.quantity===1 &&
          item.price?.unit_amount===g.cents && item.price?.currency==='usd' && !item.price?.recurring);
    if(s.status==='expired')return {status:'expired'};
    if(s.status==='open')return {status:'unpaid'};
    check(s.status==='complete');
    const pi=s.payment_intent;
    check(pi && isIntent(pi.id) && pi.livemode===live && pi.amount===g.cents && pi.currency==='usd' &&
      pi.capture_method==='manual' && matches(pi,g));
    if(pi.status==='canceled')return {status:'expired'};
    if(pi.status==='requires_capture'){
      if(!capture)return {status:'approved'};
      check(enabled && pi.amount_capturable===g.cents && pi.amount_received===0 && g.consent===true);
      const form=new URLSearchParams({amount_to_capture:String(g.cents)});
      // An interrupted capture is reconciled by the next read. Never start a replacement order.
      try{await stripe('payment_intents/'+pi.id+'/capture',form,'capture-'+g.ref);}catch{}
      return read(g,false);
    }
    if(pi.status==='processing'||s.payment_status!=='paid')return {status:'pending'};
    const charge=pi.latest_charge;
    check(pi.status==='succeeded' && pi.amount_received===g.cents && charge?.paid===true &&
      charge.captured===true && charge.amount===g.cents && charge.amount_captured===g.cents &&
      charge.currency==='usd' && charge.livemode===live && charge.payment_intent===pi.id &&
      Number.isSafeInteger(charge.amount_refunded) && charge.amount_refunded>=0 &&
      charge.amount_refunded<=g.cents && typeof charge.disputed==='boolean');
    // Suspend the disputed entitlement. Reinstatement requires a separate review.
    return {status:'paid',capture:pi.id,final:true,refunded:charge.disputed?g.cents:charge.amount_refunded,
      disputed:charge.disputed};
  }
  async function run(authorization){
    check(configured && typeof authorization==='string' && /^Bearer [\w.-]{50,2048}$/.test(authorization));
    const g=await request(route+'/grant',{method:'POST',headers:{Authorization:authorization}});
    check(g.aud==='phonio-stripe-v1' && g.iss===app && g.mode===mode && g.service==='stripe_md' &&
      Number.isSafeInteger(g.exp) && g.exp*1000>Date.now() && g.exp*1000<=Date.now()+60000);
    if(g.action==='verify')return verify();
    const name=product(g);
    check(['create','status','capture'].includes(g.action));
    const res=g.action==='create'?await create(g,name):await read(g,g.action==='capture');
    return {service:'stripe_md',mode,ref:g.ref,currency:'USD',cents:g.cents,
      session:g.session,...res};
  }
  // The shared handler verifies the raw webhook signature before calling this function.
  // A notification only requests a fresh read from Stripe. No input here authorizes capture.
  async function notify(event){
    if(!configured || event.livemode!==live)return false;
    const obj=event.data?.object;
    let ref=obj?.metadata?.phonio_ref;
    if(event.type==='charge.dispute.created' && isIntent(obj?.payment_intent)){
      const pi=await stripe('payment_intents/'+obj.payment_intent);
      check(pi.id===obj.payment_intent && pi.livemode===live);
      ref=pi.metadata?.phonio_ref;
    }
    if(!reference(ref) || !['checkout.session.completed','checkout.session.async_payment_succeeded',
      'payment_intent.succeeded','charge.refunded','charge.dispute.created','checkout.session.expired'].includes(event.type))return false;
    const response=await request(route+'/notify',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({reference:ref})});
    check(response.received===true);return true;
  }
  return {run,notify,verify};
}
