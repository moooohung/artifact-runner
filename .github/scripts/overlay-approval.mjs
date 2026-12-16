import assert from 'node:assert/strict';

const environment = 'renderer-publish';
const numericId = /^[1-9][0-9]{0,15}$/;
const validRepo = /^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/;

export function goodId(id) {
  const value = String(id);
  return numericId.test(value) && Number.isSafeInteger(Number(value));
}

function readClient({repo,token,request}){
  assert.ok(validRepo.test(repo)&&!['.','..'].includes(repo.split('/')[1]),'invalid protected repository identity');
  assert.ok(typeof token==='string'&&token.length>0,'missing scoped GitHub authentication');
  const api='https://api.github.com/repos/'+repo;
  const headers={Accept:'application/vnd.github+json',Authorization:'Bearer '+token,'X-GitHub-Api-Version':'2022-11-28'};
  return async(path)=>{
    const response=await request(api+path,{method:'GET',headers,redirect:'manual',signal:AbortSignal.timeout(8000)});
    assert.ok(response.ok,'GitHub could not verify the protected publication environment or its review');
    return response.json();
  };
}

async function readEnvironment(get){
  const state=await get('/environments/'+environment);
  assert.ok(state?.name===environment&&goodId(state.id),'existing named publication environment required');
  const rules=state.protection_rules;
  assert.ok(Array.isArray(rules),'publication protection rules could not be verified');
  const reviewers=rules.filter(rule=>rule?.type==='required_reviewers');
  assert.ok(reviewers.length===1&&reviewers[0].prevent_self_review===true,'publication requires reviewers and must forbid self review');
  const configured=reviewers[0].reviewers;
  assert.ok(Array.isArray(configured)&&configured.length>0,'explicit publication reviewers required');
  // An individual reviewer is independently verifiable from GitHub's receipt.
  // Never assume a team-only rule or an administrator bypass is equivalent.
  const users=new Set(configured.filter(r=>r?.type==='User'&&goodId(r.reviewer?.id)).map(r=>String(r.reviewer.id)));
  assert.ok(users.size>0,'at least one individually configured publication reviewer is required');
  return {id:String(state.id),users};
}

export async function preflight({repo,token,request=fetch}){
  return (await readEnvironment(readClient({repo,token,request}))).id;
}

export function checkRun(run){
  assert.ok(goodId(run?.id)&&goodId(run?.actor)&&goodId(run?.environmentId),'missing current protected run identity');
  // GitHub returns approval history by run id, not by run attempt.
  assert.equal(String(run.attempt),'1','a new reviewed dispatch is required instead of rerunning publication');
  assert.equal(run.event,'workflow_dispatch','publication requires a reviewed manual dispatch');
}

export async function requireApproval({repo,token,run,request=fetch}){
  checkRun(run);
  const get=readClient({repo,token,request});
  const protectedState=await readEnvironment(get);
  assert.equal(String(run.environmentId),protectedState.id,'publication environment changed after preflight');
  const history=await get('/actions/runs/'+String(run.id)+'/approvals');
  assert.ok(Array.isArray(history),'no verifiable publication review history');
  const scoped=history.filter(review=>Array.isArray(review?.environments)&&review.environments
    .some(env=>env?.name===environment&&String(env.id)===protectedState.id));
  assert.ok(scoped.length>0&&scoped.every(review=>review.state==='approved'),'this run has no unambiguous approval for the protected environment');
  assert.ok(scoped.some(review=>goodId(review.user?.id)
    &&String(review.user.id)!==String(run.actor)
    &&protectedState.users.has(String(review.user.id))),'no independent individually configured reviewer approved this run');
}
