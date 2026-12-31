/** MD live CRM processor adapter. All provider requests stay on the MD service. */
import { createHash } from "node:crypto";

export const paypalBase = "https://api-m.paypal.com";
const stripe = "https://api.stripe.com/v1/";
// Public Stripe merchant identifier from the MD account. It is not a credential.
const mdStripeAccount = "acct_1McNlcL1Plpg2s7b";
const preflight=(ok,reason)=>{if(!ok)throw Object.assign(new Error("Stripe preflight failed"),{reason})};
const token = (prefix, value) => prefix + createHash("sha256").update(value).digest("hex").slice(0, 30);
const is = (regex, value) => typeof value === "string" && regex.test(value);
const id = obj => typeof obj === "string" ? obj : obj?.id;
const paid = (amount, cents) => amount?.currency_code === "USD" &&
  is(/^\d+(?:\.\d{1,2})?$/,amount.value) && Math.round(Number(amount.value)*100) === cents;
const zero = amount => amount == null || paid(amount, 0);
const check = ok => { if (!ok) throw new Error("Payment evidence mismatch"); };
const interval = o => o.term === "monthly" ? "month" : "year";
const subscriptionId = value => is(/^I-[A-Z0-9]{8,32}$/,value);
export function approval(url, method, session) {
  check(typeof url === "string" && url.length < 4096);
  const u = new URL(url);
  check(!u.username && !u.password && !u.port);
  if (method === "stripe") {
    check(is(/^cs_live_[A-Za-z0-9_]{8,200}$/,session) && u.origin === "https://checkout.stripe.com" &&
      ["/c/pay/"+session,"/g/pay/"+session].includes(u.pathname));
  } else {
    check(method === "paypal" && subscriptionId(session) && u.origin === "https://www.paypal.com" &&
      /^\/webapps\/billing\/subscriptions\/?$/.test(u.pathname) && u.searchParams.getAll("ba_token").length === 1 &&
      is(/^BA-[A-Za-z0-9]{8,40}$/,u.searchParams.get("ba_token")));
  }
  return u.href;
}

export function checkPlan(p,o) {
  const c = p.billing_cycles?.[0], fee = p.payment_preferences?.setup_fee;
  check(p.id === o.plan && p.product_id === o.product && p.status === "ACTIVE" &&
    p.billing_cycles.length === 1 && c.tenure_type === "REGULAR" && c.total_cycles === 0 &&
    c.frequency?.interval_count === 1 && c.frequency.interval_unit === interval(o).toUpperCase() &&
    paid(c.pricing_scheme?.fixed_price,o.amount) && zero(fee) && Number(p.taxes?.percentage || 0) === 0 &&
    !p.quantity_supported && !c.pricing_scheme?.tiers?.length);
}

export function providerClient(cfg, fetcher = fetch) {
  const { key, paypalId, paypalSecret, paypalHook, stripeHook, returnOrigin } = cfg;
  let auth, paypalApp;
  async function call(url, opts) {
    const response = await fetcher(url,{ ...opts,redirect:"error",signal:AbortSignal.timeout(6500) });
    if (!response.ok) {
      const stage = url.startsWith(stripe) ? (url.startsWith(stripe+"account")?"account":url.includes("checkout/sessions")?"session":"billing") :
        url.includes("oauth2")?"oauth":url.includes("webhooks")?"webhook":"billing";
      const detail=await response.json().catch(()=>({}));
      const code=detail?.error?.code||detail?.name;
      const category=["api_key_expired","api_key_invalid","authentication_required","permission_error",
        "invalid_api_key","secret_key_required","PERMISSION_DENIED","INVALID_REQUEST","NOT_AUTHORIZED",
        "invalid_grant","invalid_client","UNPROCESSABLE_ENTITY"].includes(code)?code:
        /invalid api key/i.test(detail?.error?.message)?"invalid_key":
        /permission/i.test(detail?.error?.message)?"permission_denied":
        /expired/i.test(detail?.error?.message)?"expired":"unconfirmed";
      throw Object.assign(new Error("MD provider request not confirmed"),{reason:stage+"_"+response.status+"_"+category});
    }
    return response.status === 204 ? {} : response.json();
  }
  async function card(path, body, requestId) {
    preflight(!is(/^(sk|rk)_test_/,key),"test_key_rejected");
    preflight(is(/^(sk|rk)_live_[A-Za-z0-9_-]{8,}$/,key),"crm_key_format");
    return call(stripe+path,{
      method:body?"POST":"GET",headers:{Authorization:"Bearer "+key,"Stripe-Version":"2025-02-24.acacia",
        ...(body?{"Content-Type":"application/x-www-form-urlencoded","Idempotency-Key":requestId}:{})},
      ...(body?{body}:{})
    });
  }
  async function paypal(path, body, requestId) {
    if (!auth || auth.until <= Date.now()) {
      const access = await call(paypalBase+"/v1/oauth2/token",{method:"POST",
        headers:{"Content-Type":"application/x-www-form-urlencoded",Authorization:"Basic "+Buffer.from(paypalId+":"+paypalSecret).toString("base64")},
        body:"grant_type=client_credentials"});
      check(is(/^APP-[A-Za-z0-9_-]{5,64}$/, access.app_id) &&
        access.token_type === "Bearer" && typeof access.access_token === "string" && access.access_token);
      paypalApp=access.app_id;
      auth={token:access.access_token,until:Date.now()+Math.max(0,Number(access.expires_in)-60)*1000};
    }
    return call(paypalBase+path,{
      method:body?"POST":"GET",headers:{Authorization:"Bearer "+auth.token,"Content-Type":"application/json",
        Prefer:"return=representation",...(requestId?{"PayPal-Request-Id":requestId}:{})},
      ...(body?{body:JSON.stringify(body)}:{})
    });
  }
  async function verify(method) {
    if (method === "stripe") {
      preflight(is(/^whsec_[a-zA-Z0-9_]{8,}$/,stripeHook),"webhook_config");
      const a=await card("account");
      preflight(a.id===mdStripeAccount,"merchant_mismatch");
      preflight(a.charges_enabled===true,a.charges_enabled===false?"charges_disabled":"charges_unconfirmed");
      // Check read scope on the CRM key without retrieving any customer subscriptions.
      const page=await card("subscriptions?limit=1&created%5Blt%5D=1");
      preflight(Array.isArray(page.data),"subscription_list_unconfirmed");
      return a.id;
    }
    check(method === "paypal" && paypalId && paypalSecret && is(/^[A-Za-z0-9-]{6,64}$/,paypalHook));
    const h=await paypal("/v1/notifications/webhooks/"+paypalHook);
    const events=new Set(h.event_types?.map(e=>e.name));
    check(h.id===paypalHook && h.url===cfg.mdOrigin+"/payments/webhooks/paypal" &&
      (events.has("*") || (events.has("BILLING.SUBSCRIPTION.ACTIVATED") && events.has("PAYMENT.SALE.COMPLETED"))));
    check(Array.isArray((await paypal("/v1/billing/plans?page_size=1")).plans));
    return paypalApp;
  }

  async function create(o) {
    const suite=!!o.plan_id;
    const host="https://suite.flowgeniq.io";
    const back=suite?host+"/suite?checkout=processing":returnOrigin+"/billing?crm=processing#crm-subscriptions";
    const cancel=suite?host+"/shop/review/plan-"+o.plan_id:returnOrigin+"/billing?crm=cancelled#crm-subscriptions";
    if (o.provider === "stripe") {
      const b = new URLSearchParams({
        mode:"subscription",client_reference_id:o.id,success_url:back,cancel_url:cancel,
        "adaptive_pricing[enabled]":"false","payment_method_types[0]":"card",
        "line_items[0][quantity]":"1","line_items[0][price_data][currency]":"usd",
        "line_items[0][price_data][unit_amount]":String(o.amount),
        "line_items[0][price_data][recurring][interval]":interval(o),
        "line_items[0][price_data][product_data][name]":o.name,
        "metadata[md_crm]":o.id,"subscription_data[metadata][md_crm]":o.id
      });
      if(suite){
        for(const k of [...b.keys()])if(k.startsWith("line_items[0][price_data]"))b.delete(k);
        b.set("line_items[0][price]",o.price);
        b.set("expires_at",String((o.created||Math.floor(Date.now()/1000))+3600));
      }
      const s=await card("checkout/sessions",b,"md-crm:"+o.id);
      check(s.client_reference_id===o.id && s.metadata?.md_crm===o.id && s.livemode===true &&
        s.mode==="subscription" && s.amount_total===o.amount && s.currency==="usd" && s.status==="open");
      return {id:s.id,url:approval(s.url,o.provider,s.id)};
    }
    const product=await paypal("/v1/catalogs/products",{name:o.name,type:"SERVICE"},token("prod-",o.id));
    check(is(/^PROD-[A-Za-z0-9]{8,45}$/,product.id));
    const p=await paypal("/v1/billing/plans",{
      product_id:product.id,name:o.name,status:"ACTIVE",
      billing_cycles:[{frequency:{interval_unit:interval(o).toUpperCase(),interval_count:1},tenure_type:"REGULAR",
        sequence:1,total_cycles:0,pricing_scheme:{fixed_price:{value:(o.amount/100).toFixed(2),currency_code:"USD"}}}],
      payment_preferences:{auto_bill_outstanding:false,payment_failure_threshold:2}
    },token("plan-",o.id));
    check(is(/^P-[A-Z0-9]{20,30}$/,p.id));
    checkPlan(await paypal("/v1/billing/plans/"+p.id),{...o,plan:p.id,product:product.id});
    const sub=await paypal("/v1/billing/subscriptions",{
      plan_id:p.id,custom_id:o.id,application_context:{brand_name:suite?"FlowGenIQ Suite":"FlowGenIQ CRM",shipping_preference:"NO_SHIPPING",
        user_action:"SUBSCRIBE_NOW",return_url:back,cancel_url:cancel}
    },token("sub-",o.id));
    check(sub.status==="APPROVAL_PENDING" && subscriptionId(sub.id) &&
      (!sub.plan_id || sub.plan_id===p.id) && (!sub.custom_id || sub.custom_id===o.id));
    return {id:sub.id,plan:p.id,product:product.id,url:approval(sub.links?.find(l=>l.rel==="approve")?.href,o.provider,sub.id)};
  }
  async function cardState(o) {
    check(is(/^cs_live_[a-zA-Z0-9_]{8,200}$/,o.checkout.id));
    const sess=await card("checkout/sessions/"+o.checkout.id);
    check(sess.id===o.checkout.id && sess.livemode===true && sess.mode==="subscription" &&
      sess.currency==="usd" && sess.amount_total===o.amount && sess.client_reference_id===o.id && sess.metadata?.md_crm===o.id);
    if(sess.status==="expired" && !sess.subscription) return {status:"expired"};
    if(sess.status==="open" && !sess.subscription) return {status:"pending"};
    const subId=id(sess.subscription);
    check(sess.status==="complete" && is(/^sub_[A-Za-z0-9_]{5,100}$/,subId) && sess.customer);
    const sub=await card("subscriptions/"+subId+"?expand[]=latest_invoice.charge");
    check(sub.id===subId && sub.livemode===true && sub.metadata?.md_crm===o.id && id(sub.customer)===id(sess.customer));
    if(["canceled","incomplete_expired"].includes(sub.status))return {status:"canceled",subscription:subId};
    if(["past_due","unpaid"].includes(sub.status))return {status:"past_due",subscription:subId};
    if(sub.status!=="active" || sess.payment_status!=="paid")return {status:"awaiting_payment",subscription:subId};
    const item=sub.items?.data?.[0], price=item?.price, inv=sub.latest_invoice;
    const start=item?.current_period_start??sub.current_period_start, end=item?.current_period_end??sub.current_period_end;
    check(sub.items.data.length===1 && !sub.items.has_more && item.quantity===1 &&
      (!o.plan_id || price?.id===o.price) && price?.unit_amount===o.amount && price.currency==="usd" && price.recurring?.interval===interval(o) &&
      price.recurring.interval_count===1 && inv?.id && inv.status==="paid" && inv.livemode===true &&
      inv.amount_paid===o.amount && inv.currency==="usd" && id(inv.subscription)===subId &&
      id(inv.customer)===id(sess.customer) && !inv.paid_out_of_band);
    const charge=inv.charge;
    check(charge?.id && charge.paid===true && charge.captured===true && charge.livemode===true &&
      charge.amount===o.amount && charge.currency==="usd" && id(charge.invoice)===inv.id);
    if (charge.amount_refunded!==0 || charge.refunded || charge.disputed) return {status:"review",subscription:subId};
    return {status:"active",subscription:subId,receipt:inv.id,start,end,ending:!!sub.cancel_at_period_end};
  }
  async function paypalState(o) {
    check(subscriptionId(o.checkout.id));
    const path="/v1/billing/subscriptions/"+o.checkout.id;
    const sub=await paypal(path);
    check(sub.id===o.checkout.id && sub.custom_id===o.id && sub.plan_id===o.checkout.plan &&
      !sub.plan_overridden && (!sub.quantity || sub.quantity==="1") && zero(sub.shipping_amount));
    const ref={subscription:sub.id};
    if(["CANCELLED","EXPIRED"].includes(sub.status))return {...ref,status:"canceled"};
    if(sub.status==="SUSPENDED")return {...ref,status:"past_due"};
    if(sub.status==="APPROVAL_PENDING")return {...ref,status:"pending"};
    if(sub.status!=="ACTIVE")return {...ref,status:"awaiting_payment"};
    checkPlan(await paypal("/v1/billing/plans/"+o.checkout.plan),{...o.checkout,term:o.term,amount:o.amount});
    const info=sub.billing_info, last=info?.last_payment;
    if (!last || !info.next_billing_time) return {...ref,status:"awaiting_payment"};
    if (Number(info.failed_payments_count)>0 || !zero(info.outstanding_balance)) return {...ref,status:"past_due"};
    const start=Date.parse(last.time), end=Date.parse(info.next_billing_time);
    check(paid(last.amount,o.amount) && Number.isFinite(start) && start<=Date.now()+60000 && Number.isFinite(end));
    const q=new URLSearchParams({start_time:new Date(start-86400000).toISOString(),end_time:new Date(Math.min(Date.now(),start+86400000)).toISOString()});
    const list=await paypal(path+"/transactions?"+q);
    check(!list.links?.some(l=>l.rel==="next") && !(list.total_pages>1) && Array.isArray(list.transactions));
    const tx=list.transactions.filter(t=>Math.abs(Date.parse(t.time)-start)<=300000);
    if (!tx.length)return {...ref,status:"awaiting_payment"};
    if (tx.length!==1 || list.transactions.some(t=>t.status!=="COMPLETED")) return {...ref,status:"review"};
    check(tx[0].id && paid(tx[0].amount_with_breakdown?.gross_amount,o.amount));
    return {...ref,status:"active",start:Math.floor(start/1000),end:Math.floor(end/1000),receipt:tx[0].id,ending:false};
  }
  return {verify,create,read:o=>o.provider==="stripe"?cardState(o):paypalState(o),paypal,card};
}
