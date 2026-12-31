// Each service signs with its own domain-separated key. Fetch public keys only from the
// pinned HTTPS peer, never a caller-supplied issuer. All writes are idempotent by order.
import {createPrivateKey,createPublicKey,hkdfSync,sign,verify} from 'node:crypto';
export const suite='https://admin.flowgeniq.io';
export const origin='https://flowgeniq-payments.onrender.com';
export function signatures(secret,fetcher){
  if(typeof secret!=='string'||secret.length<32)throw Error('MD signing not configured');
  const seed=hkdfSync('sha256',secret,'flowgeniq-crm-v1','md-event',32);
  const key=createPrivateKey({key:Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(seed)]),format:'der',type:'pkcs8'});
  const publicKey=createPublicKey(key).export({format:'jwk'}).x;
  let trusted,until=0,pending;
  async function suiteKey(renewBefore=0){
    // An in-progress refresh must not block requests with a still-current key.
    if(trusted&&until>Date.now()+renewBefore)return trusted;
    if(pending)return pending;
    pending=(async()=>{
      const r=await fetcher(suite+'/api/v1/crm/signing-key',{redirect:'error',signal:AbortSignal.timeout(5000)});
      const x=(await r.json()).key;
      if(!r.ok||!(/^[\w-]{43}$/.test(x)))throw Error('Suite verification unavailable');
      trusted=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x}});
      until=Date.now()+120000;return trusted;
    })();
    try{return await pending}finally{pending=null}
  }
  return {publicKey,
    // Load from the existing pinned HTTPS endpoint between requests. Never
    // lengthen the two-minute trust window on timeout or failed validation.
    async refreshPeer(){await suiteKey(75000)},
    async accept(action,raw,h){
      const stamp=h['x-suite-time'],sig=h['x-suite-signature'];
      if(!/^\d{10}$/.test(stamp)||Math.abs(Date.now()/1000-Number(stamp))>90||
        !/^[a-zA-Z0-9_-]{86}$/.test(sig))return false;
      const data=Buffer.concat([Buffer.from('suite-crm-v1.'+action+'.'+stamp+'.'),raw]);
      return verify(null,data,await suiteKey(),Buffer.from(sig,'base64url'));
    },
    notice(payload,stamp){
      return sign(null,Buffer.from('md-crm-v1.'+stamp+'.'+payload),key).toString('base64url');
    }
  };
}
