// Disposable hosted QA only. No shop, production records, live credentials or database.
import {createServer} from 'node:http';
import {createApp} from '../app.mjs';
import {qaOrigin} from '../phonio-stripe.mjs';
import catalog from '../catalog.json' with {type:'json'};
const env=process.env;
if(env.RENDER_EXTERNAL_URL!==qaOrigin || env.PUBLIC_BASE_URL || env.DATABASE_URL ||
  env.PAYMENT_MODE!=='test' || env.PAYPAL_MODE!=='sandbox' || env.PHONIO_ISOLATED_TEST!=='true' ||
  env.PHONIO_PAYPAL_CHECKOUT!=='sandbox' || env.PHONIO_STRIPE_CHECKOUT!=='sandbox' ||
  (env.STRIPE_SECRET_KEY && !env.STRIPE_SECRET_KEY.startsWith('rk_test_')))throw Error('Isolated sandbox required');
const app=createApp(env,catalog,{store:{ready:async()=>{},close:async()=>{}}});
const allowed=new Set(['/api/phonio/stripe','/api/phonio/paypal','/payments/webhooks/paypal','/payments/webhooks/stripe']);
createServer((req,res)=>{
  if(req.method==='GET'&&req.url==='/readyz'){
    res.writeHead(200,{'Content-Type':'text/plain'});res.end('Phonio · sandbox only');return;
  }
  if(req.method!=='POST'||!allowed.has(req.url)){res.writeHead(404);res.end();return;}
  if(req.url.startsWith('/payments/webhooks/'))res.once('finish',()=>console.info('Sandbox webhook',req.url.split('/').pop(),res.statusCode));
  app.handle(req,res);
}).listen(Number(env.PORT||10000),'0.0.0.0');
