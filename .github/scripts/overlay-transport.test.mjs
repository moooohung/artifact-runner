import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {transport,entry} from './overlay-transport.mjs';
import {preflight} from './overlay-approval.mjs';

const payload=Buffer.from('age-encryption.org/v1\nNOT REAL DATA (offline transport fixture)');
const digest=createHash('sha256').update(payload).digest('hex'), now=41999;
const name='overlay-'+digest+'.age';
const model={id:83,name,size:payload.length,digest:'sha256:'+digest,state:'uploaded'};
const policy={version:1,approved:[{bytes:payload.length,sha256:digest,expires:now+1000}]};
const candidates={tag_name:'overlay-candidates',assets:[model]};
const release={id:9,tag_name:'overlays',draft:false,assets:[]};
const protection={id:71,name:'renderer-publish',protection_rules:[
  {type:'required_reviewers',prevent_self_review:true,reviewers:[
    {type:'User',reviewer:{id:91}},
  ]},
]};
const run={id:'839',environmentId:'71',actor:'117',attempt:'1',event:'workflow_dispatch'};
const approval={state:'approved',environments:[{id:71,name:'renderer-publish'}],user:{id:91}};
function world(actions={}){
  const requests=[];
  let checks=0;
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
      if(pathname.endsWith('/environments/renderer-publish')){
        if(actions.environmentStatus) return new Response(null,{status:actions.environmentStatus});
        if (++checks > 1 && actions.finalEnvironmentStatus) return new Response(null,{status:actions.finalEnvironmentStatus});
        return Response.json(actions.protection??protection);
      }
      if(pathname.endsWith('/actions/runs/839/approvals')){
        if(actions.approvalStatus) return new Response(null,{status:actions.approvalStatus});
        return Response.json(actions.approvals??[approval]);
      }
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
  await assert.rejects(transport({...conf,publish:true,approvedEnvDigest:digest}),/missing current protected run identity/);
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
  const result=await transport({...conf,publish:true,run});
  assert.ok(result.published);
  assert.deepEqual(requests.filter(x=>x.method!=='GET').map(x=>x.pathname),['/repos/fixture/renderer/releases/9/assets']);
  const stale=world({posted:{...model,digest:'sha256:'+'x'.repeat(64)}});
  await assert.rejects(transport({...stale.conf,publish:true,run}),/inspect the release before retry/);
  assert.equal(stale.requests.filter(x=>x.method==='POST').length,1);
});
test('check existing immutable delivery and never overwrite conflicting bytes or another release',async()=>{
  const exact=world({release:{...release,assets:[model]}});
  assert.equal((await transport({...exact.conf,publish:true,run})).alreadyPresent,true);
  assert.ok(exact.requests.every(r=>r.method==='GET'));
  const conflicting=world({release:{...release,assets:[{...model,digest:'sha256:'+'a'.repeat(64)}]}});
  await assert.rejects(transport({...conflicting.conf,publish:true,run}),/conflicting/);
  assert.ok(conflicting.requests.every(r=>r.method==='GET'));
  const wrong=world({release:{...release,tag_name:'site'}});
  await assert.rejects(transport({...wrong.conf,publish:true,run}),/not the delivery release/);
});

test('preflight only reads an existing protected environment and never implicitly accepts an empty one',async()=>{
  const safe=world();
  assert.equal(await preflight(safe.conf),'71');
  assert.deepEqual(safe.requests.map(x=>[x.method,x.pathname]),[['GET','/repos/fixture/renderer/environments/renderer-publish']]);
  for(const variant of [
    {environmentStatus:404},
    {environmentStatus:403},
    {environmentStatus:302},
    {protection:{...protection,protection_rules:[]}},
    {protection:{...protection,protection_rules:[{...protection.protection_rules[0],prevent_self_review:false}]}},
    {protection:{...protection,protection_rules:[{...protection.protection_rules[0],reviewers:[{type:'Team',reviewer:{id:91}}]}]}},
  ]){
    const blocked=world(variant);
    await assert.rejects(preflight(blocked.conf),/GitHub could not verify|forbid self review|individually configured/);
    assert.ok(blocked.requests.every(r=>r.method==='GET'));
  }
});

test('publication fails before a delivery request when the protection or this run approval cannot be proven',async()=>{
  for(const variant of [
    {environmentStatus:404},
    {protection:{...protection,id:72}},
    {protection:{...protection,protection_rules:[]}},
    {approvalStatus:404},
    {approvalStatus:302},
    {approvals:[]},
    {approvals:[{...approval,environment:undefined,environments:[{id:72,name:'renderer-publish'}]}]},
    {approvals:[{...approval,environments:[{id:71,name:'other'}]}]},
    {approvals:[{...approval,user:{id:117}}]},
    {approvals:[{...approval,user:{id:93}}]},
    {approvals:[approval,{...approval,state:'rejected'}]},
  ]){
    const blocked=world(variant);
    await assert.rejects(transport({...blocked.conf,publish:true,run}),/did not verify|could not verify|changed after preflight|forbid self review|no unambiguous approval|no independent/);
    assert.ok(blocked.requests.every(r=>r.method==='GET'&&!r.pathname.endsWith('/tags/overlays')));
  }
  for(const invalid of [{...run,attempt:'2'},{...run,event:'push'},{...run,id:'abc'},{...run,environmentId:'0'},{...run,actor:'9007199254740999'}]){
    const blocked=world();
    await assert.rejects(transport({...blocked.conf,publish:true,run:invalid}),/new reviewed dispatch|requires a reviewed manual dispatch|missing current protected run/);
    assert.equal(blocked.requests.length,0);
  }
});

test('protection removal or unreadability before upload cannot race the final write check',async()=>{
  const blocked=world({finalEnvironmentStatus:404});
  await assert.rejects(transport({...blocked.conf,publish:true,run}),/could not verify/);
  assert.equal(blocked.requests.filter(r=>r.pathname.endsWith('/environments/renderer-publish')).length,2);
  assert.ok(blocked.requests.every(r=>r.method==='GET'));
});

test('a configured direct reviewer is independent of the dispatcher',async()=>{
  const reserved=world({
    protection:{...protection,protection_rules:[{...protection.protection_rules[0],reviewers:[{type:'User',reviewer:{id:117}}]}]},
    approvals:[{...approval,user:{id:117}}],
  });
  await assert.rejects(transport({...reserved.conf,publish:true,run}),/no independent/);
  assert.ok(reserved.requests.every(r=>r.method==='GET'));
});

test('the workflow schedules protected writes only after a verified preflight identity, not vars fallback', async()=>{
  const y=await readFile(new URL('../workflows/overlay.yml',import.meta.url),'utf8');
  assert.match(y,/^on:\s*\r?\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(y,/^ {2}(push|pull_request|pull_request_target|workflow_run|schedule|repository_dispatch):/m);
  assert.doesNotMatch(y,/\bvars\.|OVERLAY_APPROVED_SHA256/);
  assert.match(y,/id: protection[\s\S]{0,120} --preflight/);
  const publish=y.slice(y.search(/^  publish:\s*\r?\n {4}needs: verify/m));
  assert.match(publish,/needs\.verify\.outputs\.environment_id != ''/);
  assert.match(publish,/github\.run_attempt == '1'/);
  assert.match(publish,/environment: renderer-publish/);
});
