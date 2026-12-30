import {test} from 'node:test';
import assert from 'node:assert/strict';
import catalog from '../catalog.json' with {type:'json'};
import {quote,validateCatalog} from '../catalog.mjs';

test('website credit packs retain their original routes, identifiers and one-time prices',()=>{
  validateCatalog(catalog);
  for (const [sku,cents,credits,planId] of [
    ['credits-6000',50000,7500,'ca455ab7-e97f-4af4-a8ee-ba526245d597'],
    ['credits-12500',100000,18000,'a866eca6-1ed1-46cb-9146-144ecd2da9b6'],
    ['credits-32500',250000,50000,'7700672a-ed41-4867-9e10-5fd9d5fe793a']]) {
    const q=quote(catalog,{sku});
    assert.deepEqual([q.amount,q.monthly,q.credits,q.planId,q.name],[cents,0,credits,planId,credits.toLocaleString('en-US')+' Credits Top-Up']);
    assert.throws(()=>quote(catalog,{sku,credits:1}));
    assert.throws(()=>quote(catalog,{sku,quantity:2}));
  }
});
test('Suite monthly prices and grants remain unchanged and standalone plans stay separate',()=>{
  assert.deepEqual(catalog.items.filter(x=>x.monthly).map(x=>[x.id,x.monthly,x.credits]),
    [['growth',24900,2500],['scale',49900,6000],['enterprise',89900,11000]]);
  for(const sku of ['starter','pro','business','plus','agency','reseller','resellerPlus'])assert.throws(()=>quote(catalog,{sku}));
});
