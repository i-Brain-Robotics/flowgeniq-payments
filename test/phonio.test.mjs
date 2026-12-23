import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPhonio} from '../phonio.mjs';
const issuer='https://phonio.onrender.com';
const client='Bearer '+('x'.repeat(78));
const hook='WH-TEST-SUBSCRIPTION';
const captureID='TESTCAPTURE1000', orderID='TESTPAYPAL10001', merchant='TESTMERCHANT1';
const ref='f935a712-3976-59fb-8afe-c3e2f49dcc42';
const amount={currency_code:'USD',value:'18.00'};
const events=['CHECKOUT.ORDER.APPROVED','PAYMENT.CAPTURE.COMPLETED','PAYMENT.CAPTURE.REFUNDED','PAYMENT.CAPTURE.REVERSED'];
function make(service='flowgeniq',checkout=true){
  const env={PAYPAL_MODE:'sandbox',PAYPAL_CLIENT_ID:'fixture-client',PAYPAL_CLIENT_SECRET:'fixture-secret',
    PAYPAL_WEBHOOK_ID:hook,...checkout?{PHONIO_PAYPAL_MERCHANT_ID:merchant,PHONIO_PAYPAL_CHECKOUT:'sandbox'}:{}};
  const state={paths:[], grant:{action:'verify',iss:issuer,aud:'phonio-paypal-v1',mode:'sandbox',
    service,exp:Date.now()/1000+30,minutes:100,cents:1800,currency:'USD',ref,remote:orderID},
    order:{id:orderID,intent:'CAPTURE',status:'APPROVED',purchase_units:[{
      payee:{merchant_id:merchant},amount,invoice_id:'PH-'+ref,custom_id:'phonio:'+ref,
      payments:{captures:[{id:captureID,amount}]}}]},
    hook:{id:hook,url:'https://'+(service==='dedicated'?'phonio':'flowgeniq')+'-payments.onrender.com/payments/webhooks/paypal',
        event_types:events.map(name=>({name}))},
    approval:'https://www.sandbox.paypal.com/checkoutnow?token='+orderID,
    cap:{id:captureID,final_capture:true,amount,status:'COMPLETED',supplementary_data:{related_ids:{order_id:orderID}}},
    notifications:[],verified:true};
  async function fixture(url,options) {
    const req=new URL(url), path=req.pathname;
    state.paths.push(path);
    assert.equal(options.redirect,'error');
    const ok=body=>new Response(JSON.stringify(body),{status:200});
    if(req.origin===issuer){
      if(path.endsWith('/grant')){assert.equal(options.headers.Authorization,client);return ok(state.grant)}
      if(path.endsWith('/notify')){state.notifications.push(JSON.parse(options.body));return ok({received:true})}
    }
    assert.equal(req.origin,'https://api-m.sandbox.paypal.com');
    if(path.endsWith('/token'))return ok({access_token:'fixture-oauth',token_type:'Bearer',expires_in:450});
    assert.equal(options.headers.Authorization,'Bearer fixture-oauth');
    if(path.endsWith('/'+hook))return ok(state.hook);
    if(path.endsWith('/verify-webhook-signature'))return ok({verification_status:state.verified?'SUCCESS':'FAILURE'});
    if(path==='/v2/checkout/orders'){
      state.orderRequest=JSON.parse(options.body);
      state.requestID=options.headers['PayPal-Request-Id'];
      return ok({id:orderID,status:'PAYER_ACTION_REQUIRED',links:[{rel:'payer-action',href:state.approval}]});
    }
    if(path.endsWith('/'+orderID))return ok(state.order);
    if(path.endsWith('/refund')){
      assert.deepEqual(JSON.parse(options.body),{});
      return ok({id:'REFUNDTEST100',status:'COMPLETED',amount:state.cap.amount});
    }
    if(path.endsWith('/capture')){
      state.order.status='COMPLETED';
      if(state.dropResponse)throw Error('simulated response timeout');
      return ok(state.order);
    }
    if(path.endsWith('/'+captureID))return ok(state.cap);
    if(path.includes('/webhooks-events/'))return ok(state.reversal);
    throw Error(path);
  }
  state.adapter=createPhonio(env,service,fixture);
  state.run=action=>{state.grant.action=action;return state.adapter.run(client)};
  return state;
}

test('verification uses OAuth and webhook read only, with no purchase authority',async()=>{
  const f=make('flowgeniq',false);
  const v=await f.run('verify');
  assert.equal(v.order_format,'phonio-monthly-items-v1');
  assert.equal(v.authenticated,true);assert.equal(v.ready,true);assert.equal(v.checkout,false);
  await assert.rejects(f.run('create'));
  assert(!f.paths.some(p=>p.includes('/orders')));
  f.hook.event_types.pop();
  const paused=await f.run('verify');
  assert.equal(paused.ready,false);assert.deepEqual(paused.missing,['PAYMENT.CAPTURE.REVERSED']);
});
test('both gateway and callback must match',async()=>{
  const f=make('dedicated');
  await assert.rejects(f.adapter.run(''));
  f.grant.service='flowgeniq';await assert.rejects(f.run('create'));
  f.grant.service='dedicated';f.hook.url='https://example.org/';
  await assert.rejects(f.run('create'));
  assert(!f.paths.some(p=>p.includes('/orders')));
});
test('one-time prepaid checkout pins the USD amount, reference, destination, and idempotency',async()=>{
  const f=make();f.grant.remote=null;
  await f.run('create');const rid=f.requestID;
  const c=await f.run('create');
  assert(rid);assert.equal(f.requestID,rid);assert.equal(c.url,f.approval);
  const [u]=f.orderRequest.purchase_units;
  assert.match(u.description,/0[.]18 per minute/);
  assert.deepEqual(u.amount,amount);assert.equal(u.payee.merchant_id,merchant);
  assert.equal(u.custom_id,'phonio:'+ref);assert.equal(f.orderRequest.intent,'CAPTURE');
  assert.equal(f.orderRequest.payment_source.paypal.experience_context.shipping_preference,'NO_SHIPPING');
  f.grant.cents=500;await assert.rejects(f.run('create'));
  f.grant.cents=1800;f.approval=f.approval.replace('paypal.com','paypal.example');await assert.rejects(f.run('create'));
});
test('reading approval cannot capture, retries credit one settled payment even after timeout',async()=>{
  const f=make();f.dropResponse=true;
  assert.equal((await f.run('status')).status,'approved');
  const c=await f.run('capture');assert.equal(c.status,'paid');assert.equal(c.capture,captureID);
  await f.run('capture');assert.equal(f.paths.filter(p=>p.endsWith('/capture')).length,1);
  f.cap.status='PENDING';assert.equal((await f.run('status')).status,'pending');
});
test('reject mismatched merchant, capture, and order amounts',async()=>{
  for(const change of [f=>f.order.purchase_units[0].payee.merchant_id='WRONGMERCHANT',
                       f=>f.order.purchase_units[0].amount={currency_code:'USD',value:'39.00'},
                       f=>f.cap.supplementary_data.related_ids.order_id='OTHERORDER',
                       f=>f.cap.final_capture=false]){
    const f=make();change(f);await assert.rejects(f.run('capture'));
  }
});
test('refund and independently verified reversal',async()=>{
  const f=make();f.order.status='COMPLETED';f.cap.status='PARTIALLY_REFUNDED';
  f.order.purchase_units[0].payments.refunds=[{id:'REFUNDID101',status:'COMPLETED',amount:{currency_code:'USD',value:'3.10'}}];
  assert.equal((await f.run('status')).refunded,310);
  f.grant.event='WH-REVERSED-001';f.reversal={id:f.grant.event,event_type:'PAYMENT.CAPTURE.REVERSED',resource:{id:'OTHER'}};
  await assert.rejects(f.run('status'));
  f.reversal.resource.id=captureID;assert.equal((await f.run('status')).refunded,1800);
});
test('invalid notification signatures and unrelated products never trigger Phonio',async()=>{
  const f=make();
  const event={event_type:'PAYMENT.CAPTURE.COMPLETED',id:'WH-EVENT-123',resource:f.cap};
  const headers=Object.fromEntries(['auth-algo','cert-url','transmission-id','transmission-sig','transmission-time'].map(k=>['paypal-'+k,'fixture']));
  f.verified=false;await assert.rejects(f.adapter.webhook(headers,event));
  assert.equal(f.notifications.length,0);
  f.verified=true;await f.adapter.webhook(headers,event);
  assert.deepEqual(f.notifications,[{order_id:orderID,reference:ref}]);
  f.order.purchase_units[0].custom_id='unrelated';
  assert.equal(await f.adapter.webhook(headers,event),false);
  assert.equal(f.notifications.length,1);
});

test('exact $10 minimum, invalid totals and dollar precision',async()=>{
  const f=make();
  for(const cents of [999,999.99,310001]){
    Object.assign(f.grant,{minutes:Math.floor(cents/18),cents});
    await assert.rejects(f.run('create'));
  }
  Object.assign(f.grant,{minutes:55,cents:1000});
  await f.run('create');
  assert.equal(f.orderRequest.purchase_units[0].amount.value,'10.00');
  assert.equal(f.orderRequest.payment_source.paypal.attributes,undefined);
});
test('bound, one-time QA refund does not authorize any other refund',async()=>{
  const f=make();
  f.order.status='COMPLETED';
  Object.assign(f.grant,{qa:true,capture:captureID});
  await assert.rejects(f.run('refund-test'));
  Object.assign(f.grant,{cents:1000,minutes:55});
  const usd={currency_code:'USD',value:'10.00'};
  f.cap.amount=usd;f.order.purchase_units[0].amount=usd;
  f.order.purchase_units[0].payments.captures[0].amount=usd;
  f.grant.capture='ALTERNATE100';
  await assert.rejects(f.run('refund-test'));
  f.grant.capture=captureID;
  f.grant.qa=false;await assert.rejects(f.run('refund-test'));
  f.grant.qa=true;
  assert.equal((await f.run('refund-test')).status,'refund-submitted');
  assert.equal(f.paths.filter(p=>p.endsWith('/refund')).length,1)
});
test('saving and reusing PayPal each require consent',async()=>{
  const f=make();
  f.grant.save=true;
  await assert.rejects(f.run('create'));
  f.grant.consent=true;
  await f.run('create');
  assert.equal(f.orderRequest.payment_source.paypal.attributes.vault.store_in_vault,'ON_SUCCESS');
  f.grant.save=false;
  await assert.rejects(f.run('renew'));
  Object.assign(f.grant,{vault:'fixture-id',reason:'refill',consent:true});
  await f.run('renew');
  assert.deepEqual(f.orderRequest.payment_source.paypal,{vault_id:'fixture-id'});
  f.grant.consent=false;await assert.rejects(f.run('renew'));
});

test('guest checkout is one-time, never requests vaulting and does not affect ordinary orders',async()=>{
  const f=make();
  await f.run('create');
  assert.equal(f.orderRequest.payment_source.paypal.experience_context.landing_page,undefined);
  f.grant.guest=true;
  await f.run('create');
  const wallet=f.orderRequest.payment_source.paypal;
  assert.equal(wallet.experience_context.landing_page,'GUEST_CHECKOUT');
  assert.equal(wallet.attributes,undefined);
  Object.assign(f.grant,{save:true,consent:true});
  await assert.rejects(f.run('create'));
  Object.assign(f.grant,{save:false,vault:'fixture-id',reason:'monthly'});
  await assert.rejects(f.run('renew'));
});

test('the monthly access fee and voice allowance are separate on checkout and renewal',async()=>{
  const f=make();
  Object.assign(f.grant,{subscription:true,plan:'starter',fee_cents:4900,voice_cents:1000,cents:5900,minutes:327});
  await f.run('create');
  const [unit]=f.orderRequest.purchase_units;
  assert.equal(unit.description,'Phonio Starter monthly fee $49.00 + US voice $10.00 at $0.18/min');
  const total={currency_code:'USD',value:'59.00'};
  assert.deepEqual(unit.amount,{...total,breakdown:{item_total:total}});
  Object.assign(f.grant,{reason:'monthly',vault:'VAULT_TEST123',consent:true});
  await f.run('renew');
  assert.equal(f.orderRequest.purchase_units[0].description,unit.description);
  assert.deepEqual(f.orderRequest.purchase_units[0].items,unit.items);
  f.grant.reason='refill';
  await assert.rejects(f.run('renew'));
  for(const change of [{plan:'pro'},{plan:'growth'},{fee_cents:0},{fee_cents:4901},{voice_cents:999},{subscription:false},{qa:true}]){
    const other=make();
    Object.assign(other.grant,{subscription:true,plan:'starter',fee_cents:4900,voice_cents:1000,cents:5900,minutes:327},change);
    await assert.rejects(other.run('create'));
    assert.equal(other.orderRequest,undefined);
  }
});

for(const [plan,fee] of [['starter',4900],['growth',7900],['pro',9900]]){
  test(plan+' itemization on guest, wallet, and monthly orders at the minimum and custom amounts',async()=>{
    for(const voice of [1000,1800,1927,310000-fee]){
      for(const channel of ['guest','wallet','save','renew']){
        const f=make(), cents=fee+voice;
        Object.assign(f.grant,{subscription:true,plan,fee_cents:fee,voice_cents:voice,cents,minutes:Math.floor(cents/18)});
        if(channel==='guest')f.grant.guest=true;
        if(channel==='save')Object.assign(f.grant,{save:true,consent:true});
        if(channel==='renew')Object.assign(f.grant,{reason:'monthly',vault:'TESTVAULT12',consent:true});
        await f.run(channel==='renew'?'renew':'create');
        const [unit]=f.orderRequest.purchase_units;
        const money=n=>({currency_code:'USD',value:(n/100).toFixed(2)});
        assert.deepEqual(unit.amount,{...money(cents),breakdown:{item_total:money(cents)}});
        const [access,time]=unit.items;
        assert.equal(unit.items.length,2);
        assert.equal(access.sku,'phonio-monthly-'+plan);
        assert.equal(time.sku,'phonio-us-voice');
        assert.ok(access.name.toLowerCase().includes(plan));
        assert.ok(time.name.includes('$0.18/minute'));
        assert.deepEqual(access.unit_amount,money(fee));
        assert.deepEqual(time.unit_amount,money(voice));
        assert.ok(unit.items.every(x=>x.quantity==='1'&&x.category==='DIGITAL_GOODS'));
        assert.equal(unit.payee.merchant_id,merchant);
      }
    }
  });
}

test('a changed split with the same order total cannot be captured',async()=>{
  for(const change of [u=>{u.items[0].unit_amount.value='48.00';u.items[1].unit_amount.value='11.00'},
       u=>u.items[0].sku='phonio-monthly-pro',u=>u.items[0].quantity='2',
       u=>u.items.pop(),u=>u.amount.breakdown.item_total.value='58.00']){
    const f=make();
    Object.assign(f.grant,{subscription:true,plan:'starter',fee_cents:4900,voice_cents:1000,cents:5900,minutes:327});
    await f.run('create');
    f.order.purchase_units=f.orderRequest.purchase_units;
    change(f.order.purchase_units[0]);
    await assert.rejects(f.run('capture'));
    assert.ok(!f.paths.some(p=>p.endsWith('/capture')));
  }
});

test('fixed monthly price includes voice across one month and opt-in renewal', async()=>{
  for(const [plan,cents,included_minutes] of [['starter',4900,50],['growth',7900,150],['pro',9900,250]]){
    for(const action of ['create','renew']){
      const f=make();
      Object.assign(f.grant,{subscription:true,bundle:true,plan,cents,fee_cents:cents,voice_cents:0,
        minutes:Math.floor(cents/18),included_minutes,consent:true,reason:'monthly',vault:'fixture-id'});
      await f.run(action);
      const [unit]=f.orderRequest.purchase_units;
      assert.equal(unit.amount.value,(cents/100).toFixed(2));
      assert.equal(unit.items.length,1);
      assert.ok(unit.items[0].name.includes(included_minutes+' US voice minutes'));
      assert.equal(unit.items[0].unit_amount.value,unit.amount.value);
      f.grant.included_minutes++;
      await assert.rejects(f.run(action));
    }
  }
});
test('one-time exact-minute add-ons cannot vault or renew', async()=>{
  const f=make();
  Object.assign(f.grant,{topup:true,cents:180,minutes:10});
  await f.run('create');
  assert.equal(f.orderRequest.purchase_units[0].amount.value,'1.80');
  f.grant.save=true;
  await assert.rejects(f.run('create'));
  await assert.rejects(f.run('renew'));
});
