import {test} from 'node:test';
import assert from 'node:assert/strict';
import catalog from '../catalog.json' with {type:'json'};
import {quote,validateCatalog} from '../catalog.mjs';

test('the shared checkout retains its Suite pack IDs and cannot accept standalone grant overrides',()=>{
  validateCatalog(catalog);
  for (const [sku,cents,planId] of [
    ['credits-6000',50000,'ca455ab7-e97f-4af4-a8ee-ba526245d597'],
    ['credits-12500',100000,'a866eca6-1ed1-46cb-9146-144ecd2da9b6'],
    ['credits-32500',250000,'7700672a-ed41-4867-9e10-5fd9d5fe793a']]) {
    const q=quote(catalog,{sku});
    assert.deepEqual([q.amount,q.monthly,q.planId],[cents,0,planId]);
    assert.equal(q.credits,catalog.items.find(item=>item.id===sku).credits);
    assert.throws(()=>quote(catalog,{sku,credits:1}));
    assert.throws(()=>quote(catalog,{sku,quantity:2}));
    assert.throws(()=>quote(catalog,{sku,org:'standalone-workspace'}));
  }
});
test('Suite monthly prices and grants remain unchanged and standalone plans stay separate',()=>{
  assert.deepEqual(catalog.items.filter(x=>x.monthly).map(x=>[x.id,x.monthly,x.credits]),
    [['growth',24900,2500],['scale',49900,6000],['enterprise',89900,11000]]);
  for(const sku of ['starter','pro','business','plus','agency','reseller','resellerPlus'])assert.throws(()=>quote(catalog,{sku}));
});
