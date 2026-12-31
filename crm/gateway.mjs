/** Live MD service. Accept only signed orders and pull actual provider evidence. */
import {randomUUID} from "node:crypto";
import {signatures,suite,origin} from './signatures.mjs';
import {createUsage,readUsage} from './settlement.mjs';
import catalog from "./crmCatalog.json" with {type:"json"};
import {scope,memberships,checkSuiteStripe} from "./suite.mjs";
import { providerClient } from "./clients.mjs";

const root="/api/crm-subscriptions/";
const uuid=/^crm:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const base={gateway:"md",mode:"live",revision:catalog.revision,currency:catalog.currency};
const methods=["stripe","paypal"];
const now=()=>Math.floor(Date.now()/1000);
const requireValid=(ok,status=409)=>{if(!ok)throw Object.assign(new Error("Plan verification failed"),{http:status})};
const fields=(o,names)=>Object.keys(o).sort().join(",")===names;
const send=(res,code,data)=>{
  res.writeHead(code,{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
  res.end(JSON.stringify(data));
  return true;
};
const failure=(res,status)=>send(res,status,{error:"CRM payment could not be confirmed."});

function quote(data) {
  if(fields(data,"amount,id,invoice,provider,revision")){
    requireValid(typeof data.id==="string" && uuid.test(data.id) && typeof data.invoice==="string" &&
      /^[a-f0-9]{64}$/.test(data.invoice)&&data.revision===catalog.revision&&methods.includes(data.provider)&&
      Number.isSafeInteger(data.amount)&&data.amount>0&&data.amount<=99999999,400);
    return {...data,...base};
  }
  requireValid(fields(data,"id,offer,provider,revision,term") && uuid.test(data.id) &&
    typeof data.id==="string" && data.revision===catalog.revision &&
    methods.includes(data.provider) && ["annual","monthly"].includes(data.term),400);
  const plan=memberships.find(p=>p.offer===data.offer);
  if(plan){
    requireValid(data.term===plan.term,400);
    return {...data,...base,...plan};
  }
  const offer=catalog.offers.find(o=>o.id===data.offer);
  requireValid(offer && Number.isSafeInteger(offer[data.term]) && offer[data.term]>0,400);
  return {...data,...base,name:"FlowGenIQ CRM · "+(offer.route==="platform"?"Platform":"Standalone")+" · "+offer.name,
    amount:offer[data.term]};
}
const result=o=>({...base,id:o.id,...(o.plan_id?{plan_id:o.plan_id,credits:o.credits,price:o.price}:{}),invoice:o.invoice,offer:o.offer,term:o.term,amount:o.amount,provider:o.provider,...o.state});

// Strip only wrapping whitespace or a single matching quote pair. Never log a credential.
function normalizeKey(value) {
  if(typeof value!=="string")return "";
  const v=value.trim();
  return v.length>=2&&["'",'"'].includes(v[0])&&v.at(-1)===v[0]?v.slice(1,-1).trim():v;
}

export function createCrmGateway({env,cfg,store,fetcher=fetch}){
  // A dedicated key is mandatory. Never borrow the shop or Phonio Stripe key.
  const crmKey=normalizeKey(env.CRM_STRIPE_SECRET_KEY);
  const independent=!!crmKey&&crmKey!==normalizeKey(env.PHONIO_STRIPE_SECRET_KEY)&&crmKey!==normalizeKey(cfg.stripeSecret);
  const client=providerClient({key:independent?crmKey:undefined,stripeHook:cfg.stripeWebhookSecret,
    paypalId:cfg.paypalClient,paypalSecret:cfg.paypalSecret,paypalHook:cfg.paypalWebhookId,
    returnOrigin:'https://crm.flowgeniq.io',mdOrigin:origin},fetcher);
  const signer=signatures(cfg.signingSecret,fetcher);
  const enabled=cfg.mode==='live'&&env.PAYPAL_MODE==='live'&&cfg.baseUrl===origin&&store.configured;
  let ready,until=0;
  async function capabilities() {
    await store.ready();
    if(!ready||until<Date.now()){
      until=Date.now()+60000;
      ready=Promise.allSettled(methods.map(method=>{
        if(method==="stripe"){
          if(!independent)return Promise.reject(Object.assign(Error("CRM key required"),{reason:"crm_key_required"}));
          if(!(env.ENABLED_PROVIDERS||"stripe,paypal").split(",").includes("stripe"))return Promise.reject(Error("disabled"));
        }else if(!cfg.providers.includes(method))return Promise.reject(Error("disabled"));
        return client.verify(method);
      })).then(results=>{
        const providers=methods.filter((_,i)=>results[i].status==='fulfilled');
        const checks=Object.fromEntries(methods.map((k,i)=>[k,providers.includes(k)?"verified":
          results[i].reason?.reason||"unverified"]));
        console.info(JSON.stringify({event:'crm_live_readiness',checks}));
        return {...base,providers,checks,checkout:providers.length>0};
      })
    }
    return ready;
  }
  // Use the account-pinned recurring billing client already configured for both
  // Suite Admin and MD. No fallback to a shop, device or Phonio credential.
  const passed={stripe:"verified_expired",paypal:"verified_unapproved"};
  const checkId=(provider,monthly)=>"crm-check:"+(monthly?scope:catalog.revision)+":"+provider;
  let stripeCheck,expires=0;
  async function suiteCapabilities(){
    const current=await capabilities();
    const checks={...current.checks};
    if(current.providers.includes("stripe")){
      if(!stripeCheck||expires<Date.now()){
        expires=Date.now()+60000;
        stripeCheck=checkSuiteStripe(client,origin).then(()=>"verified",err=>err.reason||"unverified");
      }
      checks.stripe=await stripeCheck;
    }
    const providers=[];
    for(const p of current.providers){
      if(checks[p]!=="verified")continue;
      const ticket=await store.get(checkId(p,true));
      if(ticket?.status===passed[p])providers.push(p);
      else checks[p]=ticket?.status||"awaiting_check";
    }
    return {...base,scope,checks,providers,checkout:providers.length>0,plans:memberships};
  }

  // The private worker can run a single buyer-free check per method only after
  // the owner verified this recurring service. A public read never starts one.
  async function checkMonthly(){
    if(!enabled)return;
    const {checks}=await suiteCapabilities();
    for(const p of methods){
      if(checks[p]!=="awaiting_check")continue;
      const prior=await store.get(checkId(p,false));
      if(prior?.status!==passed[p])continue;
      const result=await verifyCheckout(p,true);
      console.info(JSON.stringify({event:"suite_checkout_check",provider:p,status:result.status}));
    }
  }
  async function reconcile(o) {
    requireValid(o.checkout && o.recipient===await client.verify(o.provider));
    const state=o.invoice?await readUsage(o,client):await client.read(o);
    if(o.invoice && o.state.status==="paid" && (state.status!=="paid" || o.state.receipt!==state.receipt))state.status="review";
    if (o.state.subscription && state.subscription!==o.state.subscription) requireValid(false);
    if(o.state.status==="review")state.status="review";
    if (state.status==="active") {
      const {start,end,receipt}=state;
      const max=(o.term==="annual"?367:32)*86400;
      requireValid(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start<=now() && start<end &&
        end-start<=max && start>=o.created-300 && typeof receipt==="string" && receipt.length>0);
      if(end<=now())state.status="awaiting_payment";
      if(o.lastEnd && (end<o.lastEnd || (end>o.lastEnd && o.lastReceipt===receipt))) {
        state.status="review";
      }
      if(state.status==="active"){o.lastEnd=end;o.lastReceipt=receipt}
    }
    if (["expired","canceled"].includes(o.state.status) && o.state.status!==state.status)
      state.status="review";
    if (state.status==="pending" && o.state.status!=="pending") state.status="review";
    o.state=state;
    if (state.status!=="pending") delete o.checkout.url;
    return result(o);
  }

  // A signed owner check creates an unassigned hosted session. The buyer URL is never returned,
  // stored or opened. No payment method or subscriber is supplied. One attempt per release.
  async function verifyCheckout(provider,monthly=false) {
    requireValid(methods.includes(provider),400);
    if(!(await capabilities()).providers.includes(provider))return {...base,provider,status:"unavailable"};
    const id=checkId(provider,monthly);
    const ticket={id,reference:id,provider,mode:"verification",status:"checking",created:now()};
    const claimed=await store.claimCrmCheck(ticket);
    if(!claimed)return {...base,provider,status:(await store.get(id))?.status||"checking"};
    let status="review";
    try {
      const order=quote({id:"crm:"+randomUUID(),offer:monthly?"suite-monthly-growth":provider==="stripe"?"platform-essential":"standalone-essential",
        term:"monthly",provider,revision:catalog.revision});
      // A no-buyer probe has no customer order. Its expiry events must never trigger billing.
      order.id="chk:"+order.id.slice(4);
      order.name="Verification only · "+order.name;
      const checkout=await client.create(order);
      const evidence=await client.read({...order,checkout});
      requireValid(evidence.status==="pending");
      if(provider==="stripe"){
        const expired=await client.card("checkout/sessions/"+checkout.id+"/expire",new URLSearchParams(),"expire:"+order.id);
        requireValid(expired.id===checkout.id&&expired.status==="expired"&&!expired.subscription);
        status="verified_expired";
      }else{
        // This product and plan were just created for this check. No customer approval or payment.
        await client.paypal("/v1/billing/plans/"+checkout.plan+"/deactivate",{},"end-"+order.id.slice(4,34));
        const plan=await client.paypal("/v1/billing/plans/"+checkout.plan);
        requireValid(plan.status==="INACTIVE"&&plan.id===checkout.plan&&plan.product_id===checkout.product);
        status="verified_unapproved";
      }
    }catch(err){status=err.reason||"review"}
    await store.lock(id,o=>{o.status=status});
    return {...base,provider,status};
  }
  async function operate(action,data) {
    if(action==="verify-checkout"){
      requireValid(fields(data,"provider"),400);
      return verifyCheckout(data.provider);
    }
    if (action==="providers") {
      if(fields(data,"scope")&&data.scope===scope)return suiteCapabilities();
      requireValid(fields(data,""),400);
      return capabilities();
    }
    if (action==="status") {
      requireValid(fields(data,"id") && typeof data.id==="string" && uuid.test(data.id),400);
      const row=await store.get(data.id);
      // Distinguish a request that never reached MD from a missing HTTP route.
      // Only the authenticated Suite caller sees this order-scoped response.
      if (!row) return {...base,id:data.id,status:"not_received"};
      requireValid(row?.mode==="live",404);
      return store.lock(data.id,o=>o.checkout ? reconcile(o) : result(o));
    }
    requireValid(action==="checkout",404);
    const order=quote(data);
    const available=order.plan_id?await suiteCapabilities():await capabilities();
    requireValid(available.providers.includes(order.provider),503);
    const recipient=await client.verify(order.provider);
    const intent={...order,recipient};
    try {
      await store.put({...intent,reference:order.id,created:now(),state:{status:"pending"}});
    } catch (err) {
      // The MD table has separate unique constraints on id and reference. In a
      // race the second may win before ON CONFLICT(id) can handle the first.
      if(err.code!=="23505" || err.constraint!=="payment_orders_reference_key") throw err;
      const saved=await store.get(order.id);
      requireValid(saved?.reference===order.id);
    }
    return store.lock(order.id,async o=>{
      requireValid(Object.entries(intent).every(([key,value])=>o[key]===value));
      if(o.checkout) {
        await reconcile(o);
      } else {
        // Never recreate a timed-out provider operation outside its bounded retry window.
        requireValid(now()-o.created<=300 && o.state.status==="pending");
        o.checkout=o.invoice?await createUsage(o,client):await client.create(o);
        if(!o.invoice && o.provider==="paypal")o.state.subscription=o.checkout.id;
      }
      if(o.state.status!=="pending" || !o.checkout.url)return result(o);
      return {...result(o),checkout_url:o.checkout.url};
    });
  }

  // Called only by the existing authenticated MD webhook handler or the local recovery worker.
  async function notify(method,ref,source) {
    if(!enabled||typeof ref!=="string"||!uuid.test(ref))return false;
    const row=await store.get(ref);
    requireValid(row?.provider===method && row.mode==="live" && row.checkout,503);
    if(source)await store.event(method+"-crm",source,ref,"received");
    const stamp=String(now()), payload=JSON.stringify({id:ref});
    const response=await fetcher(suite+"/api/v1/crm/md-event",{
      method:"POST",headers:{"Content-Type":"application/json","X-MD-Time":stamp,"X-MD-Signature":signer.notice(payload,stamp)},
      body:payload,redirect:"error",signal:AbortSignal.timeout(25000)
    });
    requireValid(response.status===200 && (await response.json()).received===true,503);
    return true;
  }
  async function handle(req,res) {
    if(!req.url.startsWith(root))return false;
    if(!enabled)return failure(res,503);
    try {
      const action=req.url.slice(root.length);
      if(req.method==="GET"&&action==="signing-key")return send(res,200,{key:signer.publicKey});
      if(req.method==="GET"&&action==="suite-readiness"){
        const {scope,checks,providers}=await suiteCapabilities();
        return send(res,200,{scope,checks,providers});
      }
      if(req.method==="GET"&&action==="readiness")return send(res,200,await capabilities());
      requireValid(["providers","checkout","status","verify-checkout"].includes(action),404);
      requireValid(req.method==="POST"&&!req.headers.origin&&req.headers["content-type"]?.split(";")[0]==="application/json",400);
      const parts=[];let size=0;
      for await(const p of req){size+=p.length;requireValid(size<=2048,413);parts.push(p)}
      const raw=Buffer.concat(parts);
      requireValid(await signer.accept(action,raw,req.headers),403);
      const data=JSON.parse(raw);
      requireValid(data && typeof data==="object" && !Array.isArray(data),400);
      const reply=await operate(action,data);
      if(action==="status" && reply.status==="not_received")return send(res,404,reply);
      return send(res,action==="checkout"&&!reply.checkout_url?409:200,reply);
    } catch(error) {
      return failure(res,error.http || (error instanceof SyntaxError?400:502));
    }
  }
  return {handle,notify,capabilities,checkMonthly,refreshPeer:signer.refreshPeer};
}
