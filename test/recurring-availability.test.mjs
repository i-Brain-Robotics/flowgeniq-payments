import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import {signatures,suite} from '../crm/signatures.mjs';

test('Simultaneous Suite and CRM checks use the refreshed public key after idle periods',async t=>{
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  let clock=Date.now(),requests=0,overlap=false,blocked=false,release;
  t.mock.method(Date,'now',()=>clock);
  const signer=signatures(randomBytes(32).toString('hex'),async (url,opts)=>{
    assert.equal(url,suite+'/api/v1/crm/signing-key');
    assert.equal(opts.redirect,'error');
    requests++;
    if(blocked)throw Error('Suite workers busy');
    if(overlap)await new Promise(r=>{release=r});
    return Response.json({key:publicKey.export({format:'jwk'}).x});
  });
  const accept=async(body,corrupt=false)=>{
    const stamp=String(Math.floor(clock/1000));
    const raw=Buffer.from(JSON.stringify(body));
    const sig=sign(null,Buffer.concat([Buffer.from('suite-crm-v1.providers.'+stamp+'.'),raw]),privateKey);
    if(corrupt)sig[0]^=1;
    return signer.accept('providers',raw,{'x-suite-time':stamp,'x-suite-signature':sig.toString('base64url')});
  };
  const both=async()=>assert.deepEqual(await Promise.all([accept({}),accept({scope:'suite-monthly-v1'})]),[true,true]);
  await Promise.all([signer.refreshPeer(),signer.refreshPeer()]);
  assert.equal(requests,1);
  clock+=30000;await signer.refreshPeer();
  assert.equal(requests,1);
  clock+=30000;overlap=true;
  const refresh=signer.refreshPeer();
  await both();
  release();await refresh;
  overlap=false;blocked=true;
  clock+=61000;
  await both();
  assert.equal(requests,2);
  assert.equal(await accept({},true),false);
  await assert.rejects(signer.refreshPeer(),/busy/);
  await both();
  clock+=60000;
  await assert.rejects(accept({}),/busy/);
  blocked=false;
  await signer.refreshPeer();
  await both();
});
