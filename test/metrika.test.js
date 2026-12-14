import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {recordMetrikaView,startMetrika,stopMetrika,analyticsChoice,defaultAnalyticsToDenied} from '../src/metrika.js';

test('only an opted-in public view creates an opaque analytics frame',()=>{
 const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
 assert.ok(!html.includes('mc.yandex.ru'));
 let choice=null;
 const inserted=[];
 global.localStorage={getItem:()=>choice};
 const site='https://xn--80ataleboo.xn--p1ai';
 global.window={location:new URL(site)};
 global.document={
   createElement:tag=>({tag,setAttribute(k,v){this[k]=v},remove(){this.removed=true}}),
   body:{append:node=>inserted.push(node)}
 };
 try{
   startMetrika();
   assert.equal(inserted.length,0);
   choice=JSON.stringify({choice:'allowed'});
   for(const path of ['/admin','/#/sign/id/secret','/#/owner/id/secret']){
     window.location=new URL(site+path);
     startMetrika();
     assert.equal(inserted.length,0);
   }
   window.location=new URL(site+'/?utm_source=private&payment_return=secret');
   recordMetrikaView('home');
   startMetrika();
   assert.equal(inserted.length,1);
   const frame=inserted[0];
   assert.equal(frame.tag,'iframe');
   assert.equal(frame.sandbox,'allow-scripts');
   assert.equal(frame.referrerPolicy,'no-referrer');
   assert.equal(frame.src,'/analytics-frame.html#home');
   assert.equal(window.ym,undefined);
   recordMetrikaView('editor');
   startMetrika();
   assert.ok(frame.removed);
   recordMetrikaView('unknown');
   assert.equal(inserted.length,1);
   recordMetrikaView('policy');
   assert.equal(inserted[1].src,'/analytics-frame.html#policy');
   stopMetrika();
   assert.ok(inserted[1].removed);
 }finally{stopMetrika();delete global.window;delete global.document;delete global.localStorage}
});

test('login defaults an unset analytics choice to denied without overriding a prior choice',()=>{
 let value=null;global.window={};global.localStorage={getItem:()=>value,setItem:(_key,next)=>{value=next}};
 try{assert.equal(defaultAnalyticsToDenied(),true);assert.equal(analyticsChoice().choice,'denied');value=JSON.stringify({choice:'allowed',id:'existing'});assert.equal(defaultAnalyticsToDenied(),false);assert.equal(analyticsChoice().choice,'allowed');value=JSON.stringify({choice:'denied'});assert.equal(defaultAnalyticsToDenied(),false);
  global.localStorage={getItem:()=>{throw Error('blocked')},setItem:()=>{throw Error('blocked')}};assert.equal(defaultAnalyticsToDenied(),true);assert.equal(analyticsChoice().choice,'denied');
 }finally{delete global.window;delete global.localStorage}
});
