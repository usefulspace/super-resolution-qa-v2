import test from 'node:test';
import assert from 'node:assert/strict';
import {coverage,coverageTotals} from '../assets/coverage.js';
import {makeReport} from '../assets/report.js';
const geo={GTModelTypeGeoKey:1,ProjectedCSTypeGeoKey:32647};
test('nominal coverage uses pixel count and affine determinant, not bands',()=>{
 const a=coverage({w:1000,h:2000,n:4,geo,fd:{ModelPixelScale:[2,3,0],ModelTiepoint:[0,0,0,0,0,0]}});
 assert.equal(a.pixels,2e6);assert.equal(a.areaKm2,12);
 const b=coverage({w:1000,h:2000,geo,fd:{ModelTransformation:[2,1,0,0,1,3,0,0,0,0,1,0,0,0,0,1]}});
 assert.equal(b.areaKm2,10);
 const c=coverage({w:10,h:10,geo:{GTModelTypeGeoKey:2},fd:{ModelPixelScale:[.01,.01],ModelTiepoint:[0,0,0,0,0,0]}});
 assert.equal(c.areaKm2,null);assert.equal(c.pixels,100);
 assert.deepEqual(coverageTotals([a,b,c]),{pixels:4000100,pixelKnown:3,areaKm2:22,areaKnown:2,count:3});
});
test('report options, independent language, escaped title/file, known subtotal',()=>{
 const row={name:'<img onerror=bad>',w:1000,h:1000,pixels:1000000,areaKm2:4,crs:32647,values:[5,40,30],flags:[true,true,true],passed:3,status:'PASS',seconds:1.2,method:'Full scene',errors:['SECRET'],settings:{thresholds:[5.5,45,40],seed:1,bands:[1,2,3],cutoff:5000}};
 let html=makeReport([row],{title:'A < B',date:'2026-12-11',lang:'TH',coverage:true,summary:true,results:true,time:false,method:false,guidance:false});
 assert.match(html,/lang="th"/);assert.match(html,/A &lt; B/);assert.match(html,/1,000,000/);assert.match(html,/4.000000/);assert.doesNotMatch(html,/SECRET|<img onerror|ข้อแนะนำการตรวจทาน|เวลา \(วินาที\)/);
 html=makeReport([row],{lang:'EN',method:true,time:true,sign:true});assert.match(html,/SECRET/);assert.match(html,/Processing time/);assert.match(html,/Review and approval/);
});
