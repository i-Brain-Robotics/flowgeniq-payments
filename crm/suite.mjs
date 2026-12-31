/** Only signed Suite Admin orders can use this monthly catalog. */
import shop from "../catalog.json" with {type:"json"};

export const scope="suite-monthly-v1";
const prices={
  growth:"price_1U4yyYL1Plpg2s7b5q337MLC",
  scale:"price_1TrQXLL1Plpg2s7bP3NbX9ks",
  enterprise:"price_1TrQXSL1Plpg2s7byhUMdjFa"
};
export const memberships=shop.items.filter(p=>Object.hasOwn(prices,p.id) && p.planId &&
  p.monthly>0 && p.credits>0 && !p.once && p.kind==="digital").map(p=>({
    offer:"suite-monthly-"+p.id,name:p.name,plan_id:p.planId,
    amount:p.monthly,credits:p.credits,term:"monthly",price:prices[p.id]
  }));

// Stripe's registered price must agree with the catalog and the live MD merchant.
export async function checkSuiteStripe(client,origin) {
  const hooks=await client.card("webhook_endpoints?limit=100");
  if(!hooks.data?.some(h=>h.url===origin+"/payments/webhooks/stripe" && h.livemode===true &&
    h.status==="enabled" && (h.enabled_events?.includes("*") || h.enabled_events?.includes("checkout.session.completed"))))
    throw Object.assign(Error("MD destination unverified"),{reason:"destination_unverified"});
  await Promise.all(memberships.map(async plan=>{
    const p=await client.card("prices/"+plan.price);
    if(p.id!==plan.price || p.active!==true || p.livemode!==true || p.currency!=="usd" ||
       p.unit_amount!==plan.amount || p.recurring?.interval!=="month" || p.recurring.interval_count!==1)
      throw Object.assign(Error("Unconfirmed Suite price"),{reason:"suite_price_unverified"});
  }));
}
