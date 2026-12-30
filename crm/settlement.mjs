// One-time, owner-approved usage invoice. No stored payment method or recurring component.
import {approval} from './clients.mjs';
const check = ok=>{if(!ok)throw Error("Usage payment evidence mismatch")};
const usd=o=>({currency_code:'USD',value:(o.amount/100).toFixed(2)});
const paid=(a,o)=>a?.currency_code==='USD' && a.value===usd(o).value;
const payerUrl=(href,id)=>{
  const u=new URL(href);
  check(u.origin==='https://www.paypal.com'&&!u.username&&!u.password&&u.pathname==='/checkoutnow'&&
    u.searchParams.getAll('token').length===1&&u.searchParams.get('token')===id);
  return u.href;
};
const stripeRef=o=>'crm-usage-'+o.id.slice(4);
const back='https://crm.flowgeniq.io/billing?crm=processing#crm-subscriptions';
const cancel='https://crm.flowgeniq.io/billing?crm=cancelled#crm-subscriptions';
export async function createUsage(o,client){
  const name='FlowGenIQ CRM monthly usage · '+o.invoice.slice(0,12);
  if(o.provider==='stripe'){
    const b=new URLSearchParams({mode:'payment',client_reference_id:o.id,success_url:back,cancel_url:cancel,
      'adaptive_pricing[enabled]':'false','payment_method_types[0]':'card','line_items[0][quantity]':'1',
      'line_items[0][price_data][currency]':'usd','line_items[0][price_data][unit_amount]':String(o.amount),
      'line_items[0][price_data][product_data][name]':name,'metadata[md_crm]':o.id,
      'payment_intent_data[metadata][md_crm]':o.id});
    const s=await client.card('checkout/sessions',b,stripeRef(o));
    check(s.client_reference_id===o.id&&s.livemode===true&&s.mode==='payment'&&s.amount_total===o.amount&&
      s.currency==='usd'&&s.status==='open'&&s.metadata?.md_crm===o.id);
    return {id:s.id,url:approval(s.url,'stripe',s.id)};
  }
  const p=await client.paypal('/v2/checkout/orders',{intent:'CAPTURE',
    purchase_units:[{custom_id:o.id,invoice_id:'CRM-'+o.invoice,description:name,amount:usd(o)}],
    application_context:{shipping_preference:'NO_SHIPPING',user_action:'PAY_NOW',return_url:back,cancel_url:cancel}},
    o.id.slice(4));
  check(/^[A-Z0-9]{10,30}$/.test(p.id)&&p.status==='CREATED');
  return {id:p.id,url:payerUrl(p.links?.find(l=>l.rel==='approve')?.href,p.id)};
}
export async function readUsage(o,client) {
  const id=o.checkout.id;
  if(o.provider==='stripe'){
    check(/^cs_live_[a-zA-Z0-9_]{8,200}$/.test(id));
    const s=await client.card('checkout/sessions/'+id+'?expand[]=payment_intent.latest_charge');
    check(s.id===id&&s.mode==='payment'&&s.livemode===true&&s.metadata?.md_crm===o.id&&
      s.client_reference_id===o.id&&s.currency==='usd'&&s.amount_total===o.amount);
    if(s.status==='expired'&&s.payment_status==='unpaid')return {status:'expired'};
    if(s.status==='open')return {status:'pending'};
    const p=s.payment_intent,c=p?.latest_charge;
    check(s.status==='complete'&&s.payment_status==='paid'&&p?.livemode===true&&p.status==='succeeded'&&
      p.metadata?.md_crm===o.id&&p.amount_received===o.amount&&p.currency==='usd'&&
      c?.id&&c.paid&&c.captured&&c.livemode&&c.amount===o.amount&&c.currency==='usd');
    if(c.refunded||c.amount_refunded!==0||c.disputed)return {status:'review'};
    return {status:'paid',receipt:c.id};
  }
  check(/^[A-Z0-9]{10,30}$/.test(id));
  const path='/v2/checkout/orders/'+id;
  const unit=p=>{
    const u=p.purchase_units?.[0];
    check(p.id===id&&p.intent==='CAPTURE'&&p.purchase_units?.length===1&&u.custom_id===o.id&&
      u.invoice_id==='CRM-'+o.invoice&&paid(u.amount,o)&&u.payee?.merchant_id);
    return u;
  };
  let p=await client.paypal(path),u=unit(p);
  if(p.status==='CREATED'||p.status==='PAYER_ACTION_REQUIRED')return {status:'pending'};
  if(p.status==='VOIDED')return {status:'expired'};
  if(p.status==='APPROVED'&&!u.payments?.captures?.length){
    // The owner selected Pay Now. Verify the order before capture and retrieve it again after.
    await client.paypal(path+'/capture',{},'cap-'+id);
    p=await client.paypal(path); u=unit(p);
  }
  const c=u.payments?.captures?.[0];
  if(!c||c.status==='PENDING')return {status:'awaiting_payment'};
  if(p.status!=='COMPLETED'||u.payments.captures.length!==1||u.payments.refunds?.length||
       !c.id||c.status!=='COMPLETED'||!paid(c.amount,o))return {status:'review'};
  return {status:'paid',receipt:c.id};
}
