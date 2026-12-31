import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomUUID,randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {createApp} from '../app.mjs';
import {validateCatalog} from '../catalog.mjs';
import catalog from '../catalog.json' with {type:"json"};
import pricing from '../crm/crmCatalog.json' with {type:"json"};
import {memberships,scope} from '../crm/suite.mjs';
import {readUsage,createUsage} from '../crm/settlement.mjs';
import {suite,origin as md} from '../crm/signatures.mjs';
const ok=data=>Response.json(data);
const seconds=()=>Math.floor(Date.now()/1000);
const chargeId="ch_local";
const key='sk_'+'live_'+randomBytes(16).toString('hex');
const env={RENDER_EXTERNAL_URL:md,PAYMENT_MODE:"live",PAYPAL_MODE:"live",CRM_STRIPE_SECRET_KEY:key,STRIPE_SECRET_KEY:"sk_"+"live_shop_unused",PHONIO_STRIPE_SECRET_KEY:"rk_"+"live_other_unused",
  STRIPE_WEBHOOK_SECRET:'whsec_abcdefgh',PAYPAL_CLIENT_ID:'fixture-merchant',PAYPAL_CLIENT_SECRET:'local-only-test',
  PAYPAL_WEBHOOK_ID:'WH-CRM-FIXTURE',CHECKOUT_SIGNING_SECRET:randomBytes(32).toString('hex')};
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
test('Authenticate Suite and reconcile every CRM order, including a retry, payment and refund',async t=>{
  const f={open:0,segments:new Map()};
  const store={configured:true,ready:async()=>{},rows:new Map(),get(id){return this.rows.get(id)},
    claimCrmCheck(row){if(this.rows.has(row.id))return false;this.rows.set(row.id,row);return true},
    put(row){if(!this.rows.has(row.id))this.rows.set(row.id,row)},lock(id,op){return op(this.rows.get(id))},close(){}};
  const fetcher=async(url,options={})=>{
    const u=new URL(url),path=u.pathname,body=options.body;
    assert.equal(options.redirect,'error');
    if(url===suite+'/api/v1/crm/signing-key')return ok({key:publicKey.export({format:'jwk'}).x});
    if(u.origin==="https://api.stripe.com"){
      assert.equal(options.headers.Authorization,"Bearer "+env.CRM_STRIPE_SECRET_KEY);
      if(path==="/v1/webhook_endpoints")return ok({data:f.noHook?[]:[{url:md+"/payments/webhooks/stripe",
        livemode:true,status:"enabled",enabled_events:["checkout.session.completed"]}]});
      if(path.startsWith("/v1/prices/")){
        const p=memberships.find(m=>path.endsWith(m.price));
        return ok({id:p.price,active:true,livemode:true,currency:'usd',unit_amount:p.amount,recurring:{interval:"month",interval_count:1}});
      }
      if(path==="/v1/subscriptions")return ok({data:[]});
      if(path==="/v1/account")return ok({id:f.badPin?"acct_WRONG":"acct_1McNlcL1Plpg2s7b",charges_enabled:true});
      if(path==="/v1/checkout/sessions"){
        const id=body.get("client_reference_id"), tag=id.slice(4).replaceAll("-","");
        const price=body.get('line_items[0][price]'),plan=memberships.find(m=>m.price===price);
        if(plan){
          assert.equal(body.get("success_url"),"https://suite.flowgeniq.io/suite?checkout=processing");
          assert.equal(body.get("cancel_url"),"https://suite.flowgeniq.io/shop/review/plan-"+plan.plan_id);
          assert.equal(body.has("line_items[0][price_data][unit_amount]"),false);
        }
        const amount=plan?.amount||Number(body.get("line_items[0][price_data][unit_amount]"));
        const term=plan?"month":body.get("line_items[0][price_data][recurring][interval]");
        const session="cs_live_"+tag,sub="sub_"+tag;
        assert.equal(body.get("subscription_data[metadata][md_crm]"),id);
        assert.equal(body.get("mode"),"subscription");
        assert.equal(body.get("line_items[0][quantity]"),"1");
        assert.equal(options.headers["Idempotency-Key"],"md-crm:"+id);
        f.open++;
        f.last=id;
        const o={id,session,sub,amount,term,price,start:seconds()-30,cycles:1,state:"pending"};
        f.segments.set(session,o);f.segments.set(id,o);f.segments.set(sub,o);
        return ok({id:session,client_reference_id:id,metadata:{md_crm:id},livemode:true,mode:"subscription",status:"open",
          amount_total:amount,currency:"usd",url:"https://checkout.stripe.com/c/pay/"+session+"#review"});
      }
      if(path.endsWith("/expire"))return ok({id:path.split("/").at(-2),status:"expired"});
      const key=path.split("/").at(-1),o=f.segments.get(key);
      if(path.startsWith("/v1/checkout/sessions/")){
        const complete=!["pending","expired"].includes(o.state);
        return ok({id:key,client_reference_id:o.id,metadata:{md_crm:o.id},livemode:true,mode:"subscription",
          status:complete?"complete":o.state==="expired"?"expired":"open",payment_status:complete?"paid":"unpaid",
          amount_total:o.amount,currency:"usd",customer:"cus_fixture",subscription:complete?o.sub:null});
      }
      if(path.startsWith("/v1/subscriptions/")){
        const invoice="in_"+o.cycles+key;
        return ok({id:key,metadata:{md_crm:o.id},customer:"cus_fixture",livemode:true,
          status:o.state==="refunded"?"active":o.state,current_period_start:o.start,current_period_end:o.start+(o.term==="year"?365:30)*86400,
          items:{data:[{quantity:1,price:{id:o.price,unit_amount:o.amount,currency:"usd",recurring:{interval:o.term,interval_count:1}}}]},
          latest_invoice:{id:invoice,customer:"cus_fixture",subscription:o.sub,currency:"usd",status:"paid",livemode:true,
            amount_paid:o.wrong?1:o.amount,charge:{id:chargeId,amount:o.amount,paid:true,captured:true,currency:"usd",livemode:true,
              invoice,amount_refunded:o.state==="refunded"?o.amount:0}}});
      }
    }
    assert.equal(u.origin,"https://api-m.paypal.com");
    if(path==="/v1/oauth2/token")return ok({app_id:f.badPin?"APP-NOTOURS":"APP-CRMTEST001",
      access_token:"local-sandbox-fixture",token_type:"Bearer",expires_in:360});
    const data=body?JSON.parse(body):{};
    if(path.startsWith("/v1/notifications/webhooks/"))return ok({id:"WH-CRM-FIXTURE",
      url:md+"/payments/webhooks/paypal",event_types:[{name:"*"}]});
    if(path.endsWith("verify-webhook-signature"))return ok({verification_status:f.badSignature?"FAILURE":"SUCCESS"});
    if(path==="/v1/catalogs/products")return ok({id:"PROD-1234567890ABCDEF1"});
    if(path==="/v1/billing/plans"&&!body)return ok({plans:[]});
    if(path==="/v1/billing/plans"){
      const id="P-"+randomUUID().replaceAll("-","").toUpperCase().slice(0,24);
      f.segments.set(id,{...data,id});
      return ok({id});
    }
    if(path.endsWith("/deactivate")){f.segments.get(path.split("/").at(-2)).status="INACTIVE";return ok({})}
    if(path.startsWith("/v1/billing/plans/"))return ok(f.segments.get(path.split("/").at(-1)));
    if(path==="/v1/billing/subscriptions"){
      f.open++;
      if(data.application_context.brand_name==="FlowGenIQ Suite"){
        assert.equal(data.application_context.return_url,"https://suite.flowgeniq.io/suite?checkout=processing");
        assert.match(data.application_context.cancel_url,/^https:\/\/suite\.flowgeniq\.io\/shop\/review\/plan-/);
      }
      f.last=data.custom_id;
      const plan=f.segments.get(data.plan_id),cycle=plan.billing_cycles[0],sub="I-"+randomUUID().replaceAll("-","").toUpperCase().slice(0,15);
      const o={id:data.custom_id,sub,plan:plan.id,amount:Math.round(100*Number(cycle.pricing_scheme.fixed_price.value)),
        term:cycle.frequency.interval_unit.toLowerCase(),start:seconds()-30,cycles:1,state:"pending"};
      f.segments.set(sub,o);f.segments.set(data.custom_id,o);
      return ok({id:sub,status:"APPROVAL_PENDING",plan_id:o.plan,custom_id:o.id,
        links:[{rel:"approve",href:"https://www.paypal.com/webapps/billing/subscriptions?ba_token=BA-"+sub.slice(2)}]});
    }
    const o=f.segments.get(path.split("/")[4]),time=new Date(o.start*1000).toISOString();
    const amount={currency_code:"USD",value:(o.amount/100).toFixed(2)};
    if(path.endsWith("/transactions"))return ok({transactions:o.unpaid?[]:[{id:"sale"+o.cycles+o.sub,time,
      status:o.state==="refunded"?"REFUNDED":"COMPLETED",amount_with_breakdown:{gross_amount:o.wrong?{...amount,value:"0.01"}:amount}}]});
    return ok({id:o.sub,custom_id:o.id,plan_id:o.plan,
      status:({pending:"APPROVAL_PENDING",past_due:"SUSPENDED",refunded:"ACTIVE",canceled:"CANCELLED"})[o.state]||"ACTIVE",
      billing_info:{last_payment:{amount,time},next_billing_time:new Date((o.start+(o.term==="year"?365:30)*86400)*1000).toISOString()}});
  };
  const {createCrmGateway}=await import('../crm/gateway.mjs');
  const {configuration}=await import('../catalog.mjs');
  const cfg=configuration(env,catalog);
  for(const crmKey of [undefined,env.STRIPE_SECRET_KEY,env.PHONIO_STRIPE_SECRET_KEY," "+env.PHONIO_STRIPE_SECRET_KEY+" ", '"'+env.STRIPE_SECRET_KEY+'"']){
    const g=createCrmGateway({env:{...env,CRM_STRIPE_SECRET_KEY:crmKey},cfg,store,fetcher});
    assert.deepEqual((await g.capabilities()).providers,["paypal"]);
    assert.equal((await g.capabilities()).checks.stripe,"crm_key_required");
  }
  const inspectKey=async crmKey=>createCrmGateway({env:{...env,CRM_STRIPE_SECRET_KEY:crmKey},cfg,store,fetcher}).capabilities();
  assert.equal((await inspectKey("  '"+key+"'  \n")).checks.stripe,"verified");
  assert.equal((await inspectKey("rk_test_fixture")).checks.stripe,"test_key_rejected");
  assert.equal((await inspectKey("rk_live_****")).checks.stripe,"crm_key_format");
  f.badPin=true;
  assert.equal((await inspectKey(key)).checks.stripe,"merchant_mismatch");
  f.badPin=false;
  const app=createApp(env,validateCatalog(catalog),{fetcher,store}),server=createServer(app.handle);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await new Promise(r=>server.close(r));await app.close()});
  const base='http://127.0.0.1:'+server.address().port+'/api/crm-subscriptions/';
  const api=async(action,data,tamper=false)=>{
    const body=JSON.stringify(data),stamp=String(seconds());
    const sig=sign(null,Buffer.from('suite-crm-v1.'+action+'.'+stamp+'.'+body),privateKey).toString('base64url');
    const res=await fetch(base+action,{method:'POST',headers:{'Content-Type':'application/json',
      'X-Suite-Time':stamp,'X-Suite-Signature':sig},body:body+(tamper?' ':'')});
    return {code:res.status,...await res.json()};
  };
  assert.equal((await api('providers',{},true)).code,403);
  assert.deepEqual((await api('providers',{})).providers,['stripe','paypal']);
  for(const plan of pricing.offers)for(const term of ['monthly','annual'])for(const provider of ['stripe','paypal']){
    const id='crm:'+randomUUID(),input={id,offer:plan.id,revision:pricing.revision,provider,term};
    const first=await api('checkout',input);
    assert.equal(first.code,200);assert.equal(first.mode,'live');assert.equal(first.amount,plan[term]);
    assert.equal((await api('checkout',input)).checkout_url,first.checkout_url);
    assert.equal((await api('checkout',{...input,amount:1})).code,400);
    const o=f.segments.get(id);o.state='active';
    const active=await api('status',{id});assert.equal(active.status,'active');assert.ok(active.receipt);
    o.state='refunded';
    assert.equal((await api('status',{id})).status,'review');
  }
  assert.equal(f.open,76);
  for(const provider of ["stripe","paypal"])for(let i=0;i<2;i++){
    const probe=await api("verify-checkout",{provider});
    assert.equal(probe.status,provider==="stripe"?"verified_expired":"verified_unapproved");
    assert.equal(probe.checkout_url,undefined);
    if(provider==="stripe")assert.match(f.last,/^chk:/);
  }
  assert.equal(f.open,78);
  assert.equal(memberships.length,3);
  assert.deepEqual((await api("providers",{scope})).providers,[]);
  const worker=createCrmGateway({env,cfg,store,fetcher});
  f.noHook=true;
  await worker.checkMonthly();
  f.noHook=false;
  assert.deepEqual((await api("providers",{scope})).providers,["paypal"]);
  const nextWorker=createCrmGateway({env,cfg,store,fetcher});
  await nextWorker.checkMonthly();
  await nextWorker.checkMonthly();
  assert.equal(f.open,80);
  assert.deepEqual((await api("providers",{scope})).providers,["stripe","paypal"]);
  for(const plan of memberships)for(const provider of ["stripe","paypal"]){
    const id="crm:"+randomUUID(),data={id,provider,term:"monthly",offer:plan.offer,revision:pricing.revision};
    assert.equal((await api("checkout",{...data,term:"annual"})).code,400);
    assert.equal((await api("checkout",{...data,credits:10000})).code,400);
    const opened=await api("checkout",data);
    assert.equal(opened.code,200);
    assert.equal(opened.credits,plan.credits);
    assert.equal(opened.amount,plan.amount);
    assert.equal(opened.plan_id,plan.plan_id);
    assert.equal((await api("checkout",data)).checkout_url,opened.checkout_url);
    const o=f.segments.get(id);
    assert.equal(o.amount,plan.amount);
    o.state="active";
    const active=await api("status",{id});
    assert.equal(active.status,"active");
    assert.ok(active.receipt);
    assert.equal((await api("status",{id})).receipt,active.receipt);
    o.state="refunded";
    assert.equal((await api("status",{id})).status,"review");
  }
  assert.equal(f.open,86);
});
test('usage payment requires verified cents and a captured receipt',async()=>{
 const id='crm:'+randomUUID(),invoice='e'.repeat(64),amount=525;
 const order={id,invoice,amount,provider:'stripe'};
 const s={id:'cs_live_1234567890',mode:'payment',client_reference_id:id,metadata:{md_crm:id},livemode:true,currency:'usd',
   status:'open',amount_total:amount,url:'https://checkout.stripe.com/c/pay/cs_live_1234567890'};
 const client={card:async()=>s};
 order.checkout=await createUsage(order,client);
 assert.equal((await readUsage(order,client)).status,'pending');
 Object.assign(s,{status:'complete',payment_status:'paid',payment_intent:{status:'succeeded',livemode:true,metadata:s.metadata,
   amount_received:amount,currency:'usd',latest_charge:{id:'ch_123',paid:true,captured:true,livemode:true,amount,currency:'usd',amount_refunded:0}}});
 assert.equal((await readUsage(order,client)).receipt,'ch_123');
 await assert.rejects(readUsage({...order,amount:526},client));
 const pp={id:'ABCDEFG1234567890',status:'APPROVED',intent:'CAPTURE',
   purchase_units:[{custom_id:id,invoice_id:'CRM-'+invoice,payee:{merchant_id:'M'},amount:{currency_code:'USD',value:'5.25'}}]};
 let captures=0;
 const ppClient={paypal:async path=>{
   if(path.endsWith('/capture')){
     captures++;pp.status='COMPLETED';pp.purchase_units[0].payments={captures:[{id:'cap1',status:'COMPLETED',amount:pp.purchase_units[0].amount}]};
   }
   return pp;
 }};
 const payment={...order,provider:'paypal',checkout:{id:pp.id}};
 await assert.rejects(readUsage({...payment,amount:1},ppClient));
 assert.equal(captures,0);
 for(let i=0;i<2;i++)assert.equal((await readUsage(payment,ppClient)).status,'paid');
 assert.equal(captures,1);
});
