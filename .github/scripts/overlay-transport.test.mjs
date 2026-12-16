import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {transport,entry} from './overlay-transport.mjs';

const payload=Buffer.from('age-encryption.org/v1\nNOT REAL DATA (offline transport fixture)');
const digest=createHash('sha256').update(payload).digest('hex'), now=41999;
const name='overlay-'+digest+'.age';
const model={id:83,name,size:payload.length,digest:'sha256:'+digest,state:'uploaded'};
const policy={version:1,approved:[{bytes:payload.length,sha256:digest,expires:now+1000}]};
const candidates={tag_name:'overlay-candidates',assets:[model]};
const release={id:9,tag_name:'overlays',draft:false,assets:[]};
function world(actions={}){
  const requests=[];
  const conf={repo:'fixture/renderer',ref:'refs/heads/main',token:'test-token',digest,policy,now,
    request:async(url,opts)=>{
      const pathname=new URL(url).pathname, method=opts.method??'GET';
      requests.push({pathname,method,headers:opts.headers??{}});
      assert.equal(opts.redirect,'manual');
      if(pathname.endsWith('/tags/overlay-candidates'))return Response.json(actions.candidates??candidates);
      if(pathname.endsWith('/assets/83')){
        if(actions.redirect)return new Response(null,{status:302,headers:{location:actions.redirect}});
        return new Response(actions.payload??payload);
      }
      if(pathname==='/fixture')return new Response(actions.payload??payload);
      if(pathname.endsWith('/tags/overlays'))return Response.json(actions.release??release);
      if(pathname.endsWith('/releases/9/assets')&&method==='POST'){
        assert.equal(new URL(url).searchParams.get('name'),name);
        assert.deepEqual(opts.body,payload);
        return Response.json(actions.posted??model);
      }
      assert.fail('unexpected transfer');
    }};
  return {requests,conf};
}
test('dry run reads only the selected sealed bytes and never fetches or publishes source',async()=>{
  const {requests,conf}=world();
  assert.deepEqual(await transport(conf),{verified:true,published:false,bytes:payload.length});
  assert.equal(requests.length,2);
  assert.ok(requests.every(r=>r.method==='GET'));
});
test('strict content pin, branch, expiration and independent publication environment',async()=>{
  const {requests,conf}=world();
  await assert.rejects(transport({...conf,ref:'refs/heads/some-branch'}),/official protected branch/);
  await assert.rejects(transport({...conf,digest:'1'.repeat(64)}),/no unique protected approval/);
  await assert.rejects(transport({...conf,publish:true,approvedEnvDigest:''}),/publication environment/);
  assert.throws(()=>entry(policy,digest,now+2000),/approved expiration/);
  assert.equal(requests.length,0);
});
test('wrong age bytes and directory redirects fail, correct CDN receives no authentication',async()=>{
  let x=world({redirect:'https://release-assets.githubusercontent.com/fixture'});
  await transport(x.conf);
  assert.deepEqual(x.requests[2].headers,{});
  x=world({redirect:'https://another.invalid/fixture'});
  await assert.rejects(transport(x.conf),/untrusted download redirect/);
  assert.equal(x.requests.length,2);
  x=world({payload:Buffer.concat([payload.subarray(0,-1),Buffer.from('x')])});
  await assert.rejects(transport(x.conf),/differ from the review pin/);
  x=world({payload:Buffer.alloc(payload.length,42)});
  await assert.rejects(transport(x.conf),/not plaintext/);
  x=world({payload:Buffer.alloc(payload.length+1,42)});
  await assert.rejects(transport(x.conf),/length exceeds approval/);
});
test('write only the immutable overlay target and verify the official upload response',async()=>{
  const {conf,requests}=world();
  const result=await transport({...conf,publish:true,approvedEnvDigest:digest});
  assert.ok(result.published);
  assert.deepEqual(requests.filter(x=>x.method!=='GET').map(x=>x.pathname),['/repos/fixture/renderer/releases/9/assets']);
  const stale=world({posted:{...model,digest:'sha256:'+'x'.repeat(64)}});
  await assert.rejects(transport({...stale.conf,publish:true,approvedEnvDigest:digest}),/inspect the release before retry/);
  assert.equal(stale.requests.filter(x=>x.method==='POST').length,1);
});
test('check existing immutable delivery and never overwrite conflicting bytes or another release',async()=>{
  const exact=world({release:{...release,assets:[model]}});
  assert.equal((await transport({...exact.conf,publish:true,approvedEnvDigest:digest})).alreadyPresent,true);
  assert.ok(exact.requests.every(r=>r.method==='GET'));
  const conflicting=world({release:{...release,assets:[{...model,digest:'sha256:'+'a'.repeat(64)}]}});
  await assert.rejects(transport({...conflicting.conf,publish:true,approvedEnvDigest:digest}),/conflicting/);
  assert.ok(conflicting.requests.every(r=>r.method==='GET'));
  const wrong=world({release:{...release,tag_name:'site'}});
  await assert.rejects(transport({...wrong.conf,publish:true,approvedEnvDigest:digest}),/not the delivery release/);
});
