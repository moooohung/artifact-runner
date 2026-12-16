// Transport reviewed sealed bytes only. No App checkout, execution, or keys.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFile,readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {checkRun,preflight,requireApproval} from './overlay-approval.mjs';

const pin=/^[0-9a-f]{64}$/;
const cap=34*1024**2;
const redistributors=new Set([
 'release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com',
]);
const hash=b=>createHash('sha256').update(b).digest('hex');
const age=Buffer.from('age-encryption.org/v1\n');

export function entry(policy,digest,now){
  assert.ok(pin.test(digest)&&Number.isSafeInteger(now),'bad overlay identity');
  assert.deepEqual(Object.keys(policy).sort(),['approved','version']);
  assert.equal(policy.version,1);
  assert.ok(Array.isArray(policy.approved)&&policy.approved.length<=16,'approval table must be bounded');
  const choices=policy.approved.filter(e=>e.sha256===digest);
  assert.equal(choices.length,1,'no unique protected approval for this digest');
  const p=choices[0];
  assert.deepEqual(Object.keys(p).sort(),['bytes','expires','sha256']);
  assert.ok(Number.isSafeInteger(p.bytes)&&p.bytes>age.length&&p.bytes<=cap,'invalid approved size');
  assert.ok(Number.isSafeInteger(p.expires)&&p.expires>now&&p.expires-now<=31*86400,'invalid approved expiration');
  return p;
}
async function bytes(response,limit){
  assert.ok(response.ok&&response.body,'release transfer failed');
  const out=[];let size=0;
  const reader=response.body.getReader();
  try{
    while(true){
      const {done,value}=await reader.read(); if(done)break;
      size+=value.length;
      assert.ok(size<=limit,'encrypted asset length exceeds approval');
      out.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(out,size);
}
export async function transport({repo,ref,token,digest,policy,publish=false,run,now=Math.floor(Date.now()/1000),request=fetch}) {
  assert.equal(ref,'refs/heads/main','official protected branch required');
  assert.ok(/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(repo),'bad repository identity');
  assert.ok(typeof token==='string'&&token.length>0,'no scoped repository token');
  const approval=entry(policy,digest,now);
  if(publish)checkRun(run);
  const file='overlay-'+digest+'.age';
  const api='https://api.github.com/repos/'+repo;
  const headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'};
  const ask=(url,options={})=>request(url,{...options,redirect:'manual',signal:AbortSignal.timeout(25000)});
  async function json(url,options={}){
    const r=await ask(url,{...options,headers:{...headers,...options.headers}});
    assert.ok(r.ok,'GitHub release metadata request failed');
    return r.json();
  }
  const candidates=await json(api+'/releases/tags/overlay-candidates');
  assert.equal(candidates.tag_name,'overlay-candidates','not the staging release');
  assert.ok(Array.isArray(candidates.assets),'no staged assets');
  const list=candidates.assets.filter(a=>a.name===file);
  assert.equal(list.length,1,'exact staged asset unavailable');
  const a=list[0];
  assert.ok(Number.isSafeInteger(a.id)&&a.id>0&&a.size===approval.bytes&&a.state==='uploaded','staged sealed asset missing or wrong size');
  if(a.digest!=null)assert.equal(a.digest,'sha256:'+digest,'GitHub staged digest differs');
  let r=await ask(api+'/releases/assets/'+a.id,{headers:{...headers,Accept:'application/octet-stream'}});
  if(r.status===301||r.status===302||r.status===303||r.status===307||r.status===308){
    const u=new URL(r.headers.get('location'));
    assert.ok(u.protocol==='https:'&&redistributors.has(u.hostname)&&!u.username&&!u.password&&!u.port,'untrusted download redirect');
    // A CDN redirect does not inherit the repository token.
    r=await ask(u);
  }
  const data=await bytes(r,approval.bytes);
  assert.equal(data.length,approval.bytes,'staged size changed');
  assert.deepEqual(data.subarray(0,age.length),age,'staged payload must be sealed, not plaintext');
  assert.equal(hash(data),digest,'staged bytes differ from the review pin');
  if(!publish)return {verified:true,published:false,bytes:data.length};
  // Pin both the exact reviewed bytes and a receipt for this specific run.
  await requireApproval({repo,token,run,request});
  const delivery=await json(api+'/releases/tags/overlays');
  assert.equal(delivery.tag_name,'overlays','not the delivery release');
  assert.ok(!delivery.draft&&Number.isSafeInteger(delivery.id)&&delivery.id>0&&Array.isArray(delivery.assets),'existing delivery release required');
  const old=delivery.assets.filter(x=>x.name===file);
  if(old.length){
    assert.equal(old.length,1,'duplicate delivery asset');
    assert.ok(old[0].digest==='sha256:'+digest&&old[0].size===data.length&&old[0].state==='uploaded','conflicting existing delivery asset');
    return {verified:true,published:true,alreadyPresent:true,bytes:data.length};
  }
  // Recheck after the transfer and release lookup before the only write.
  await requireApproval({repo,token,run,request});
  const posted=await json('https://uploads.github.com/repos/'+repo+'/releases/'+delivery.id+'/assets?name='+file,{
    method:'POST',headers:{'Content-Type':'application/octet-stream'},body:data,
  });
  assert.ok(posted.name===file&&posted.digest==='sha256:'+digest&&posted.size===data.length&&posted.state==='uploaded','upload result did not verify; inspect the release before retry');
  return {verified:true,published:true,bytes:data.length};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try {
    const policy=JSON.parse(await readFile(new URL('../approved-overlays.json',import.meta.url),'utf8'));
    const env=process.env;
    const conf={repo:env.GITHUB_REPOSITORY,ref:env.GITHUB_REF,token:env.GH_TOKEN,digest:env.OVERLAY_DIGEST,policy};
    if(process.argv.includes('--preflight')){
      assert.equal(conf.ref,'refs/heads/main','official protected branch required');
      assert.equal(env.GITHUB_EVENT_NAME,'workflow_dispatch','publication requires a reviewed manual dispatch');
      assert.equal(env.GITHUB_RUN_ATTEMPT,'1','a new reviewed dispatch is required instead of rerunning publication');
      entry(policy,conf.digest,Math.floor(Date.now()/1000));
      const id=await preflight(conf);
      assert.ok(env.GITHUB_OUTPUT,'no workflow output target');
      await appendFile(env.GITHUB_OUTPUT,'environment_id='+id+'\n');
      console.log('Existing reviewed publication environment verified.');
    }else{
      const result=await transport({...conf,publish:process.argv.includes('--publish'),run:{
        id:env.GITHUB_RUN_ID,attempt:env.GITHUB_RUN_ATTEMPT,event:env.GITHUB_EVENT_NAME,
        actor:env.GITHUB_ACTOR_ID,environmentId:env.OVERLAY_ENVIRONMENT_ID,
      }});
      console.log(JSON.stringify(result));
    }
  } catch(e){
    const reason=e?.code==='ERR_ASSERTION'?String(e.message).split('\n')[0]:'checked transfer or policy failed; verify release status';
    console.error('Overlay was not verified: '+reason);
    process.exitCode=1;
  }
}
