import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createExternalRequest, ExternalError, retryAfterMs} from '../server/externalRequest.js';
import {createYooClient} from '../server/yookassa.js';

const provider='https://provider.example.test';
const shop={shopId:'123456',secret:'test_mock'};
function virtualTime() {
  let now=Date.UTC(2026,0,1);
  const waits=[];
  return {
    clock:()=>now, random:()=>0.5, waits,
    advance:ms=>{now+=ms},
    wait:async ms=>{waits.push(ms);now+=ms},
  };
}
const failed=status=>new Response('no debug information',{status});
const ok=()=>Response.json({ok:true});

test('transient transport failures use exponential full jitter and stop after three attempts',async()=>{
  const time=virtualTime();
  let calls=0;
  const request=createExternalRequest({...time,fetcher:async()=>{
    calls++;
    if(calls===1)throw new TypeError('fetch failed',{cause:{code:'ECONNRESET'}});
    if(calls===2)throw new DOMException('timeout','TimeoutError');
    return failed(502);
  }});
  await assert.rejects(request(provider),{status:502,uncertain:true});
  assert.equal(calls,3);
  assert.deepEqual(time.waits,[150,300]);
  // A slow first attempt cannot start another attempt outside the budget.
  const slow=createExternalRequest({...time,fetcher:async()=>{time.advance(950);return failed(503)}});
  await assert.rejects(slow(provider,{},{timeoutMs:1000}),{status:503});
  assert.deepEqual(time.waits,[150,300]);
});

test('Retry-After seconds and HTTP dates act as floors; long delays defer the next request',async()=>{
  const time=virtualTime();
  assert.equal(retryAfterMs('-2',time.clock()),0);
  assert.equal(retryAfterMs('bad',time.clock()),0);
  let calls=0;
  const request=createExternalRequest({...time,fetcher:async()=>{
    calls++;
    if(calls===1)return new Response(null,{status:429,headers:{'Retry-After':'2'}});
    if(calls===2)return new Response(null,{status:503,headers:{'Retry-After':new Date(time.clock()+2500).toUTCString()}});
    if(calls===3)return new Response(null,{status:503,headers:{'Retry-After':'120'}});
    return ok();
  }});
  await assert.rejects(request(provider),{status:503,retryAfter:120000});
  assert.deepEqual(time.waits,[2500,2800]);
  await assert.rejects(request(provider),{status:429,retryAfter:120000});
  assert.equal(calls,3);
  time.advance(120000);
  assert.deepEqual(await request(provider),{ok:true});
});

test('POST without explicit permission, PUT, hard HTTP errors, validation and cancellation never replay',async()=>{
  const time=virtualTime();
  let calls=0;
  const checks=[
    [{method:'PUT'},()=>failed(503)],
    [{method:'POST',headers:{'Idempotence-Key':'same'},body:'{}'},()=>failed(500)],
    [{},()=>failed(404)], [{},()=>failed(401)], [{},()=>failed(403)], [{},()=>failed(400)],
    [{},()=>new Response('invalid json')],
    [{},()=>{throw new TypeError('fetch failed',{cause:{code:'CERT_HAS_EXPIRED'}})}],
  ];
  for(const [options,result] of checks){
    const request=createExternalRequest({...time,fetcher:async()=>{calls++;return result()}});
    await assert.rejects(request(provider,options));
  }
  const controller=new AbortController();
  const canceled=createExternalRequest({...time,fetcher:async()=>{
    controller.abort();
    throw new TypeError('fetch failed');
  }});
  await assert.rejects(canceled(provider,{signal:controller.signal}),{name:'AbortError'});
  assert.equal(calls,checks.length);
  assert.deepEqual(time.waits,[]);
});

test('retry also covers interrupted GET bodies and validates each manual redirect again',async()=>{
  const time=virtualTime();
  const paths=[];
  const request=createExternalRequest({...time,fetcher:async url=>{
    paths.push(url);
    if(url===provider)return Response.redirect(provider+'/file');
    if(paths.length===2)return new Response(new ReadableStream({
      start(controller){controller.error(new TypeError('terminated',{cause:{code:'UND_ERR_SOCKET'}}))}
    }));
    return ok();
  }});
  const result=await request(provider,{},{redirectTo:target=>{
    assert.equal(new URL(target).origin,provider);
    return target;
  }});
  assert.deepEqual(result,{ok:true});
  assert.deepEqual(paths,[provider,provider+'/file',provider,provider+'/file']);
});

test('YooKassa retries a payment or receipt with the exact key and bytes, and shares concurrent work',async()=>{
  for(const path of ['/payments','/receipts']){
    const attempts=[];
    const client=createYooClient(shop,async(url,options)=>{
      attempts.push([url,options.headers['Idempotence-Key'],options.body]);
      if(attempts.length===1)return failed(500);
      if(attempts.length===2)throw new TypeError('fetch failed');
      return ok();
    },virtualTime());
    await assert.rejects(client(path,{method:'POST',body:{}}),/ключ/);
    assert.equal(attempts.length,0);
    const post={method:'POST',body:{value:'50.00'},idempotenceKey:'stable'};
    const a=client(path,post),b=client(path,post);
    post.body.value='99.00';
    assert.deepEqual(await Promise.all([a,b]),[{ok:true},{ok:true}]);
    assert.deepEqual(attempts,Array(3).fill(['https://api.yookassa.ru/v3'+path,'stable','{"value":"50.00"}']));
  }
  let reads=0;
  const client=createYooClient(shop,async()=>Response.json({version:++reads}),virtualTime());
  const path='/payments/example';
  await Promise.all([client(path),client(path)]);
  assert.equal(reads,1);
  assert.equal((await client(path)).version,2);
});

test('a later rejection does not classify an ambiguous payment attempt as a definite failure',async()=>{
  let calls=0;
  const client=createYooClient(shop,async()=>failed(++calls===1?500:400),virtualTime());
  await assert.rejects(client('/payments',{method:'POST',body:{},idempotenceKey:'same'}),
    e=>e instanceof ExternalError && e.status===400 && e.uncertain);
  assert.equal(calls,2);
});
