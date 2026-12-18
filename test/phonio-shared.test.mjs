import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import catalog from '../catalog.json' with {type:'json'};
import {createApp} from '../app.mjs';
import {configuration} from '../catalog.mjs';

const env={NODE_ENV:'production',PUBLIC_BASE_URL:'https://flowgeniq-payments.onrender.com',
  PAYPAL_MODE:'live',PAYMENT_MODE:'live',PAYPAL_CLIENT_ID:'test-client-one',
  PAYPAL_CLIENT_SECRET:'test-secret-one',PAYPAL_WEBHOOK_ID:'WH-TEST-RIGHT',
  ENABLED_PROVIDERS:'paypal',CHECKOUT_SIGNING_SECRET:'test-only-signing-secret-for-suite-fixture',
  SHOP_ENABLED:'false'};
async function service(t){
  const calls=[];
  const app=createApp(env,catalog,{
    store:{ready:async()=>true,close:async()=>{}},
    providers:{verifyPayPal:async()=>true,paypalReference:async()=>null},
    fetcher:async (url,opt)=>{
      calls.push(url);const ok=v=>new Response(JSON.stringify(v));
      if(url==='https://phonio.onrender.com/api/v1/billing/paypal/grant')return ok({
        service:'flowgeniq',action:'verify',mode:'live',aud:'phonio-paypal-v1',iss:'https://phonio.onrender.com',
        exp:Date.now()/1000+15});
      if(url.endsWith('/oauth2/token'))return ok({token_type:'Bearer',access_token:'fixture'});
      if(url.endsWith('/webhooks/WH-TEST-RIGHT'))return ok({id:'WH-TEST-RIGHT',
        url:env.PUBLIC_BASE_URL+'/payments/webhooks/paypal',event_types:[{name:'*'}]});
      throw Error('Unexpected provider request');
    }
  });
  const server=createServer(app.handle);
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const base='http://127.0.0.1:'+server.address().port;
  return {calls,get:path=>fetch(base+path),post:(path,opts={})=>fetch(base+path,{method:'POST',...opts})};
}
test('Phonio verification has no impact on existing shop prices, features, or release state',async t=>{
  const s=await service(t);
  const original=await (await s.get('/api/shop')).json();
  const result=await s.post('/api/phonio/paypal',{headers:{Authorization:'Bearer '+'t'.repeat(60)}});
  assert.equal(result.status,200);const info=await result.json();
  assert.equal(info.authenticated,true);assert.equal(info.checkout,false);
  assert.equal(info.webhook,true);
  assert(!JSON.stringify(info).includes(env.PAYPAL_CLIENT_SECRET));
  assert.equal(s.calls.length,3);assert.equal(original.ready,configuration(env,catalog).ready);
  assert.deepEqual(await (await s.get('/api/shop')).json(),original);
  assert.equal((await s.get('/readyz')).status,200);
  assert(!JSON.stringify(original).includes('phonio'));
});
test('untrusted browser requests cannot ask the payments server to perform an action',async t=>{
  const s=await service(t);
  for(const opts of [{},{headers:{Origin:'https://unrelated.example',Authorization:'Bearer '+'t'.repeat(60)}},
      {body:'{"price":1}',headers:{Authorization:'Bearer '+'t'.repeat(60)}}]){
    assert.equal((await s.post('/api/phonio/paypal',opts)).status,403);
  }
  assert.deepEqual(s.calls,[]);
});
test('existing subscription notifications bypass the new handler',async t=>{
  const s=await service(t);
  const reply=await s.post('/payments/webhooks/paypal',{body:JSON.stringify({event_type:'BILLING.SUBSCRIPTION.ACTIVATED'})});
  assert.equal(reply.status,200);assert.deepEqual(s.calls,[]);
});
