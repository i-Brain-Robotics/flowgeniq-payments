import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHmac} from 'node:crypto';
import {createPhonioStripe,qaOrigin,qaVoice} from '../phonio-stripe.mjs';
import {createApp} from '../app.mjs';
import catalog from '../catalog.json' with {type:'json'};
import {configuration} from '../catalog.mjs';
const env={PHONIO_ISOLATED_TEST:'true',RENDER_EXTERNAL_URL:qaOrigin, PAYMENT_MODE:'test',
  PAYPAL_MODE:'sandbox',STRIPE_SECRET_KEY:'rk_test_example_fixture',STRIPE_WEBHOOK_SECRET:'whsec_example_fixture',
  PHONIO_STRIPE_CHECKOUT:'sandbox'};
const ref='f935a712-3976-59fb-8afe-c3e2f49dcc42', proof='Bearer '+'a'.repeat(100);
const sid='cs_test_synthetic00001',pid='pi_synthetic0001';
const samples=[['starter',4900,50],['growth',7900,150],['pro',9900,250],[null,540,30]];
function fixture([plan,cents,minutes]=samples[0]){
 const labels={phonio_ref:ref,phonio_product:plan||'extra',phonio_version:'1'};
 const now=Math.floor(Date.now()/1000);
 const g={service:'stripe_md',aud:'phonio-stripe-v1',iss:qaVoice,exp:now+40,expires:now+7200,
   currency:'USD',action:'create',consent:true,mode:'sandbox',plan,cents,minutes,ref};
 const charge={captured:true,paid:true,disputed:false,amount:cents,amount_captured:cents,
    currency:'usd',payment_intent:pid,livemode:false,amount_refunded:0};
 const pi={id:pid,amount:cents,currency:'usd',livemode:false,metadata:labels,status:'requires_capture',
    amount_capturable:cents,amount_received:0,capture_method:'manual',latest_charge:charge};
 const s={id:sid,object:'checkout.session',client_reference_id:ref,metadata:labels,amount_total:cents,
   mode:'payment',status:'open',payment_status:'unpaid',currency:'usd',livemode:false,
   url:'https://checkout.stripe.com/c/pay/'+sid+'#fixture',payment_intent:pi,
   line_items:{has_more:false,data:[{quantity:1,price:{unit_amount:cents,currency:'usd'}}]}};
 const calls=[], send=x=>Response.json(x);
 async function fetcher(url,o){
   calls.push({url,o});
   if(url===qaVoice+'/api/v1/billing/card/grant')return send(g);
   if(url===qaVoice+'/api/v1/billing/card/notify')return send({received:true});
   assert(url.startsWith('https://api.stripe.com/v1/'));
   if(url.includes('sessions?limit='))return send({object:'list',data:[]});
   if(url.endsWith('/capture')){
     assert.equal(o.body.get('amount_to_capture'),String(cents));
     pi.status='succeeded';pi.amount_received=cents;s.payment_status='paid';
     throw Error('Lost response after successful capture');
   }
   if(url.endsWith('/checkout/sessions')||url.includes('/'+sid+'?'))return send(s);
   throw Error('Unexpected route');
 }
 const gateway=createPhonioStripe(env,configuration(env,catalog),fetcher);
 return {s,g,pi,charge,calls,fetcher,gateway,run:()=>gateway.run(proof)};
}
for(const item of samples)test('MD Stripe create, reconcile, replay and refund · '+(item[0]||'extra'),async()=>{
 const f=fixture(item);
 const r=await f.run();
 assert.equal(r.session,sid);
 const body=f.calls.at(-1).o.body;
 assert.equal(body.get('payment_intent_data[capture_method]'),'manual');
 assert.equal(body.get('line_items[0][price_data][unit_amount]'),String(item[1]));
 assert.equal(body.get('mode'),'payment');
 assert.equal(body.get('success_url'),qaVoice+'/dashboard/billing?checkout=stripe&reference='+ref);
 Object.assign(f.g,{action:'status',session:sid});
 f.s.status='complete';
 assert.equal((await f.run()).status,'approved');
 f.g.action='capture';
 assert.equal((await f.run()).status,'paid');
 assert.equal((await f.run()).capture,pid);
 assert.equal(f.calls.filter(c=>c.url.endsWith('/capture')).length,1);
 f.g.action='status';f.charge.amount_refunded=item[1];
 assert.equal((await f.run()).refunded,item[1]);
});
test('hosted Checkout accepts a route variation only on the exact Stripe host and matching session',async()=>{
 const f=fixture();
 f.s.url='https://checkout.stripe.com/v3/pay/'+sid+'#fixture';
 assert.equal((await f.run()).url,f.s.url);
 for(const path of ['/c/pay/'+sid+'other','/c/pay/'+sid+'/next','/c/not-pay/'+sid,'/c/pay/other?session='+sid]){
   f.s.url='https://checkout.stripe.com'+path;
   await assert.rejects(f.run);
 }
});
test('read-only verification does not create an order or return credentials',async()=>{
 const f=fixture();f.g.action='verify';const result=await f.run();
 assert.equal(result.checkout,true);assert.equal(f.calls.length,2);assert.equal(f.calls[1].o.method,'GET');
 assert(!JSON.stringify(result).includes(env.STRIPE_SECRET_KEY));
});
test('deny wrong credentials, issuer, grant scope, mixed modes, changed totals, session redirects and card attachment',async()=>{
 for(const [part,changes] of [['g',{iss:'https://phonio.onrender.com'}],['g',{aud:'phonio-paypal-v1'}],
    ['g',{exp:1}],['g',{plan:'growth'}],['g',{cents:499}],['g',{save:true}],['g',{consent:false}],
    ['s',{livemode:true}],['s',{url:'https://invalid.example/c/pay/'+sid}],['s',{amount_total:1}]]){
    const f=fixture();Object.assign(f[part],changes);await assert.rejects(f.run);
 }
 const f=fixture();
 const mismatch={...env,STRIPE_SECRET_KEY:'rk_live_unusablefixture'};
 await assert.rejects(()=>createPhonioStripe(mismatch,configuration(mismatch,catalog),f.fetcher).run(proof));
 assert.equal(f.calls.length,0);
});
test('a different PaymentIntent cannot be captured or credited',async()=>{
 const f=fixture();Object.assign(f.g,{action:'capture',session:sid});f.s.status='complete';
 f.pi.metadata={phonio_ref:'other'};await assert.rejects(f.run);
 assert(!f.calls.some(x=>x.url.endsWith('/capture')));
});
test('verified webhook is read-only, unrelated events stay isolated and bad signatures are rejected',async t=>{
 const f=fixture();const app=createApp(env,catalog,{store:{},fetcher:f.fetcher});
 const server=createServer(app.handle);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>{server.closeAllConnections();server.close()});
 const post=(path,body,headers={})=>fetch('http://127.0.0.1:'+server.address().port+path,{method:'POST',body,headers});
 const hook='/payments/webhooks/stripe',route='/api/phonio/stripe';
 assert.equal((await post(route,'',{Origin:'https://shop.example',Authorization:proof})).status,403);
 assert.equal((await post(route,'{}',{Authorization:proof})).status,403);
 const sign=body=>{const ts=Math.floor(Date.now()/1000);
   return {'stripe-signature':'t='+ts+',v1='+createHmac('sha256',env.STRIPE_WEBHOOK_SECRET).update(ts+'.'+body).digest('hex')}};
 const body=JSON.stringify({id:'evt_test',type:'checkout.session.completed',livemode:false,data:{object:f.s}});
 assert.equal((await post(hook,body,sign('{}'))).status,400);assert.equal(f.calls.length,0);
 assert.equal((await post(hook,body,sign(body))).status,200);
 assert.deepEqual(f.calls.map(r=>r.url),[qaVoice+'/api/v1/billing/card/notify']);
 assert.deepEqual(JSON.parse(f.calls[0].o.body),{reference:ref});
});
test('Phonio can use a separate mode-matched restricted key without changing the shared shop',async()=>{
 const e={...env,PHONIO_STRIPE_SECRET_KEY:'rk_test_fixtureother'};
 const f=fixture();f.g.action='verify';
 const cfg=configuration(e,catalog);
 const reader=createPhonioStripe(e,cfg,f.fetcher);
 assert.equal((await reader.run(proof)).authenticated,true);
 assert.equal(f.calls.at(-1).o.headers.Authorization,'Bearer '+e.PHONIO_STRIPE_SECRET_KEY);
 assert.equal(cfg.stripeSecret,env.STRIPE_SECRET_KEY);
 for(const v of ['','rk_live_invalidexample','sk_test_standardexample']){
   await assert.rejects(()=>createPhonioStripe({...e,PHONIO_STRIPE_SECRET_KEY:v},cfg,f.fetcher).verify());
 }
 assert.equal(f.calls.length,2);
});
test('grant failures and provider failures are distinguishable without disclosing any provider data',async()=>{
 for(const [n,code] of [[0,'phonio_grant_403'],[1,'phonio_stripe_403']]){
   const f=fixture();f.g.action='verify';
   const fetcher=async (...args)=>f.calls.length===n?new Response('sensitive fixture',{status:403}):f.fetcher(...args);
   await assert.rejects(()=>createPhonioStripe(env,configuration(env,catalog),fetcher).run(proof),err=>
      err.code===code&&!err.message.includes('sensitive fixture'));
 }
});
test('startup only verifies an opted-in live gateway without placing orders or reading customer data',async()=>{
 const e={...env,RENDER_EXTERNAL_URL:'https://flowgeniq-payments.onrender.com',PHONIO_STRIPE_CHECKOUT:'live',
   PAYMENT_MODE:'live',PAYPAL_MODE:'live',STRIPE_SECRET_KEY:'rk_live_fixtureexample'};
 const calls=[];
 const fetcher=async(url,opts)=>{calls.push([url,opts.method]);return Response.json({object:'list',data:[]})};
 for(const trial of [env,{...e,PHONIO_STRIPE_CHECKOUT:'off'},e]){
   const app=createApp(trial,catalog,{store:{},fetcher});
   await app.checkPhonioCard();
 }
 assert.deepEqual(calls,[['https://api.stripe.com/v1/checkout/sessions?limit=1&created%5Blt%5D=1','GET']]);
});
