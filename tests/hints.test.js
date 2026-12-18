import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {parameterHints} from '../assets/hints.js';
test('every labelled configuration input has nonempty bilingual contextual help',()=>{
 const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 const ids=[...html.matchAll(/<(input|select)\b[^>]*\bid="([^"]+)"[^>]*>/g)].filter(m=>!m[0].includes('type="file"')&&m[2]!=='lang').map(m=>m[2]);
 assert.deepEqual([...Object.keys(parameterHints)].sort(),ids.sort());
 for(const [id,strings] of Object.entries(parameterHints)){assert.equal(strings.length,2,id);assert.ok(strings.every(s=>typeof s==='string'&&s.length>15),id);assert.match(strings[1],/[\u0E00-\u0E7F]/,id)}
 assert.match(parameterHints.cutoff[0],/5,000/);assert.match(parameterHints.seed[0],/42/);
});
