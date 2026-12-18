import test from 'node:test';import assert from 'node:assert/strict';import {parseCutoff} from '../assets/settings.js';
test('custom sampling cutoff accepts positive integer and rejects invalid inputs',()=>{
 for(const n of [1,2000,5000,6500,15000,20000])assert.equal(parseCutoff(String(n)),n);
 for(const n of ['', '0','-1','5.5','Infinity','foo','1e3','9007199254740992'])assert.throws(()=>parseCutoff(n),/positive whole number/);
});
