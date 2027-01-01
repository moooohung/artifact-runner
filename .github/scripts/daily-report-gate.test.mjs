import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const workflow=await readFile(new URL('../workflows/daily-report.yml',import.meta.url),'utf8');

test('a failed probe job never starts a crawl on a requested daily run', () => {
  const gates=workflow.split('\n').filter(line=>line.includes('inputs.daily') && line.includes('needs.probe.result'));
  assert.deepEqual(gates,[]);
});

// the script of a step, as the runner hands it to bash
function script(name){
  const step=workflow.replaceAll('\r\n','\n').split(`      - name: ${name}\n`)[1].split('\n      - ')[0].split('\n      #')[0];
  return step.split('        run: |\n')[1].split('\n').map(line=>line.slice(10)).join('\n');
}

test('a composed set without acts is counted, and only where the acts library is installed', async () => {
  const root=await mkdtemp(join(tmpdir(),'acts-'));
  try{
    const sets=join(root,'dist/assets/motions'), env=join(root,'env');
    for(const [set,names] of [['whole',['acts.json','acts.webp','deeds.webp']],['bare',['sheet.webp']]]){
      await mkdir(join(sets,set),{recursive:true});
      for(const name of names) await writeFile(join(sets,set,name),'x');
    }
    await writeFile(join(sets,'index.json'),'{}');
    await writeFile(join(root,'check.sh'),script('Check the acts of the composed sets'));
    const check=async ()=>{
      await writeFile(env,'');
      const ran=spawnSync('bash',['-e','check.sh'],{cwd:root,encoding:'utf8',env:{...process.env,GITHUB_ENV:'env'}});
      assert.equal(ran.status,0,ran.stderr);
      return [ran.stdout,await readFile(env,'utf8')];
    };
    assert.deepEqual(await check(),['no acts library; no set has acts\n','']);
    await mkdir(join(root,'.cache/lib/acts'),{recursive:true});
    await writeFile(join(root,'.cache/lib/acts/library.json.gz'),'x');
    const [said,set]=await check();
    assert.match(said,/^1 of 2 sets have acts\n::warning::1 of 2 sets/);
    assert.equal(set,'SETS_WITHOUT_ACTS=1\n');
    await rm(join(sets,'bare'),{recursive:true});
    assert.deepEqual(await check(),['1 of 1 sets have acts\n','']);
  }finally{
    await rm(root,{recursive:true,force:true});
  }
});
