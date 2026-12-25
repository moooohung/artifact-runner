import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const bash = process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\bin\\bash.exe') ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
const script = fileURLToPath(new URL('./release-upload.sh', import.meta.url));
const sha = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');

const FAKE_GH = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const statePath = process.env.FAKE_GH_STATE;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
const args = process.argv.slice(2);
state.calls.push(args);

const sha256 = (buf) => 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');

function matchFault(op, asset, targetName) {
  const list = state.faults || [];
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (f.remaining !== undefined && f.remaining <= 0) continue;
    if (f.op !== op) continue;
    if (f.id !== undefined && f.id !== asset.id) continue;
    if (f.name !== undefined && f.name !== asset.name) continue;
    if (f.nameIncludes !== undefined && !asset.name.includes(f.nameIncludes)) continue;
    if (f.to !== undefined && f.to !== targetName) continue;
    if (f.toIncludes !== undefined && !(targetName || '').includes(f.toIncludes)) continue;
    if (f.remaining !== undefined) f.remaining--;
    return f;
  }
  return null;
}

if (args[0] === 'api') {
  let method = 'GET';
  let url = '';
  const fields = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '-X') { method = args[++i]; }
    else if (args[i] === '-f') { const kv = args[++i]; const eq = kv.indexOf('='); fields[kv.slice(0, eq)] = kv.slice(eq + 1); }
    else if (!url) { url = args[i]; }
  }
  if (method === 'GET' && url.includes('/releases/tags/')) {
    console.log(JSON.stringify({ id: state.releaseId, assets: state.assets }));
    save(); process.exit(0);
  }
  if (method === 'GET' && url.includes('/assets?')) {
    console.log(JSON.stringify(state.assets));
    save(); process.exit(0);
  }
  if (method === 'DELETE' && /\\/assets\\/(\\d+)$/.test(url)) {
    const id = Number(url.match(/\\/assets\\/(\\d+)$/)[1]);
    const a = state.assets.find((x) => x.id === id);
    if (!a) { console.error('HTTP 404: Not Found'); save(); process.exit(1); }
    const fault = matchFault('DELETE', a);
    if (fault && fault.lost) {
      state.assets = state.assets.filter((x) => x.id !== id);
      console.error(fault.error || 'HTTP 502: Bad Gateway');
      save(); process.exit(1);
    }
    if (fault) {
      console.error(fault.error || 'HTTP 403: Forbidden');
      save(); process.exit(1);
    }
    state.assets = state.assets.filter((x) => x.id !== id);
    save(); process.exit(0);
  }
  if (method === 'PATCH' && /\\/assets\\/(\\d+)$/.test(url)) {
    const id = Number(url.match(/\\/assets\\/(\\d+)$/)[1]);
    const a = state.assets.find((x) => x.id === id);
    if (!a) { console.error('HTTP 404: Not Found'); save(); process.exit(1); }
    const fault = matchFault('PATCH', a, fields.name);
    if (fault && fault.lost) {
      if (fields.name) a.name = fields.name;
      console.error(fault.error || 'HTTP 502: Bad Gateway');
      save(); process.exit(1);
    }
    if (fault) {
      console.error(fault.error || 'HTTP 403: Forbidden');
      save(); process.exit(1);
    }
    if (fields.name) a.name = fields.name;
    console.log(JSON.stringify(a));
    save(); process.exit(0);
  }
  console.error('unexpected gh api:', args.join(' '));
  save(); process.exit(1);
}

if (args[0] === 'release' && args[1] === 'upload') {
  const file = args[3];
  const name = path.basename(file);
  const plan = state.uploadResults.shift() || { ok: true };
  if (!plan.ok) {
    if (plan.partial) {
      const buf = Buffer.from('partial');
      state.assets.push({ id: state.nextId++, name, size: buf.length, state: 'starter', digest: sha256(buf) });
    }
    console.error(plan.error || 'HTTP 408: Upload body timed out');
    save(); process.exit(1);
  }
  const buf = fs.readFileSync(file);
  const digest = plan.badDigest ? 'sha256:0000' : sha256(buf);
  state.assets.push({ id: state.nextId++, name, size: buf.length, state: 'uploaded', digest });
  save(); process.exit(0);
}

console.error('unexpected gh:', args.join(' '));
save(); process.exit(1);
`;

async function setup(t, initialAssets, uploadResults, faults = []) {
  const dir = await mkdtemp(join(tmpdir(), 'release-upload-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ghPath = join(dir, 'gh');
  await writeFile(ghPath, FAKE_GH, 'utf8');
  await chmod(ghPath, 0o755);
  const statePath = join(dir, 'state.json');
  await writeFile(statePath, JSON.stringify({ releaseId: 10, nextId: 100, assets: initialAssets, uploadResults, faults, calls: [] }));
  const p1 = join(dir, 'part-1.tar.gz.age');
  const p2 = join(dir, 'part-2.tar.gz.age');
  const b1 = Buffer.from('new-part-1');
  const b2 = Buffer.from('new-part-2');
  await writeFile(p1, b1);
  await writeFile(p2, b2);
  const run = (...files) => spawnSync(bash, [script, 'site', ...files], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_REPO: 'fixture/repo',
      FAKE_GH_STATE: statePath,
      UPLOAD_MAX_ATTEMPTS: '3',
      UPLOAD_RETRY_DELAY: '0',
    },
  });
  const state = async () => JSON.parse(await readFile(statePath, 'utf8'));
  const clearFaults = async () => {
    const st = await state();
    st.faults = [];
    await writeFile(statePath, JSON.stringify(st, null, 2));
  };
  return { dir, p1, p2, b1, b2, run, state, clearFaults };
}

test('cut upload keeps old pair intact and leaves no temp assets', async (t) => {
  const old1 = { id: 1, name: 'part-1.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
  const old2 = { id: 2, name: 'part-2.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-2')) };
  const fx = await setup(t, [old1, old2], [
    { ok: true },
    { ok: false, partial: true, error: 'HTTP 408: Upload body timed out' },
    { ok: false, error: 'HTTP 502: Bad Gateway' },
    { ok: false, error: 'HTTP 408: Upload body timed out' },
  ]);
  const res = fx.run(fx.p1, fx.p2);
  assert.notEqual(res.status, 0);
  const st = await fx.state();
  assert.deepEqual(st.assets.map((a) => [a.id, a.name]), [[1, 'part-1.tar.gz.age'], [2, 'part-2.tar.gz.age']]);
});

test('transient failure retries and swaps both assets, cleaning leftovers', async (t) => {
  const old1 = { id: 1, name: 'part-1.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
  const old2 = { id: 2, name: 'part-2.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-2')) };
  const leftover = { id: 9, name: 'part-1.tar.gz.age.tmp-999-1-1-1', size: 3, state: 'starter', digest: '' };
  const fx = await setup(t, [old1, old2, leftover], [
    { ok: false, error: 'HTTP 408: Upload body timed out' },
    { ok: true },
    { ok: true, badDigest: true },
    { ok: true },
  ]);
  const res = fx.run(fx.p1, fx.p2);
  assert.equal(res.status, 0, res.stderr);
  const st = await fx.state();
  assert.deepEqual(st.assets.map((a) => a.name).sort(), ['part-1.tar.gz.age', 'part-2.tar.gz.age']);
  assert.equal(st.assets.find((a) => a.name === 'part-1.tar.gz.age').digest, sha(fx.b1));
  assert.equal(st.assets.find((a) => a.name === 'part-2.tar.gz.age').digest, sha(fx.b2));
});

test('permanent error fails immediately without retrying', async (t) => {
  const old1 = { id: 1, name: 'part-1.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
  const fx = await setup(t, [old1], [
    { ok: false, error: 'HTTP 422: Validation Failed' },
  ]);
  const res = fx.run(fx.p1);
  assert.notEqual(res.status, 0);
  const st = await fx.state();
  assert.equal(st.calls.filter((c) => c[0] === 'release' && c[1] === 'upload').length, 1);
  assert.deepEqual(st.assets.map((a) => [a.id, a.name]), [[1, 'part-1.tar.gz.age']]);
});

const SWAP_CASES = [
  { label: 'backup part-1', fault: { op: 'PATCH', id: 1, toIncludes: 'part-1.tar.gz.age.bak-' }, expectNew: false },
  { label: 'backup part-2', fault: { op: 'PATCH', id: 2, toIncludes: 'part-2.tar.gz.age.bak-' }, expectNew: false },
  { label: 'promote part-1', fault: { op: 'PATCH', nameIncludes: 'part-1.tar.gz.age.tmp-', to: 'part-1.tar.gz.age' }, expectNew: false },
  { label: 'promote part-2', fault: { op: 'PATCH', nameIncludes: 'part-2.tar.gz.age.tmp-', to: 'part-2.tar.gz.age' }, expectNew: false },
  { label: 'delete backup part-1', fault: { op: 'DELETE', id: 1 }, expectNew: true },
  { label: 'delete backup part-2', fault: { op: 'DELETE', id: 2 }, expectNew: true },
];

for (const c of SWAP_CASES) {
  test(`swap failure at ${c.label} keeps matching pair and next run ends clean`, async (t) => {
    const old1 = { id: 1, name: 'part-1.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
    const old2 = { id: 2, name: 'part-2.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-2')) };
    const fx = await setup(t, [old1, old2], [{ ok: true }, { ok: true }], [{ ...c.fault, error: 'HTTP 403: Forbidden' }]);
    const res1 = fx.run(fx.p1, fx.p2);
    assert.notEqual(res1.status, 0);
    const st1 = await fx.state();
    const a1 = st1.assets.find((a) => a.name === 'part-1.tar.gz.age');
    const a2 = st1.assets.find((a) => a.name === 'part-2.tar.gz.age');
    assert.ok(a1 && a2, `expected both final names after ${c.label} failure`);
    if (c.expectNew) {
      assert.equal(a1.digest, sha(fx.b1));
      assert.equal(a2.digest, sha(fx.b2));
    } else {
      assert.equal(a1.digest, old1.digest);
      assert.equal(a2.digest, old2.digest);
    }
    await fx.clearFaults();
    const res2 = fx.run(fx.p1, fx.p2);
    assert.equal(res2.status, 0, res2.stderr);
    const st2 = await fx.state();
    assert.deepEqual(st2.assets.map((a) => a.name).sort(), ['part-1.tar.gz.age', 'part-2.tar.gz.age']);
    assert.equal(st2.assets.find((a) => a.name === 'part-1.tar.gz.age').digest, sha(fx.b1));
    assert.equal(st2.assets.find((a) => a.name === 'part-2.tar.gz.age').digest, sha(fx.b2));
  });

  test(`swap lost answer at ${c.label} finishes cleanly with matching pair`, async (t) => {
    const old1 = { id: 1, name: 'part-1.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
    const old2 = { id: 2, name: 'part-2.tar.gz.age', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-2')) };
    const fx = await setup(t, [old1, old2], [{ ok: true }, { ok: true }], [{ ...c.fault, lost: true, remaining: 1 }]);
    const res = fx.run(fx.p1, fx.p2);
    assert.equal(res.status, 0, res.stderr);
    const st = await fx.state();
    assert.deepEqual(st.assets.map((a) => a.name).sort(), ['part-1.tar.gz.age', 'part-2.tar.gz.age']);
    assert.equal(st.assets.find((a) => a.name === 'part-1.tar.gz.age').digest, sha(fx.b1));
    assert.equal(st.assets.find((a) => a.name === 'part-2.tar.gz.age').digest, sha(fx.b2));
  });
}

test('next run recovers missing final asset from backup before cleaning leftovers', async (t) => {
  const bak = { id: 7, name: 'part-1.tar.gz.age.bak-123-1-1', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
  const fx = await setup(t, [bak], [{ ok: false, error: 'HTTP 422: Validation Failed' }]);
  const res = fx.run(fx.p1);
  assert.notEqual(res.status, 0);
  const st = await fx.state();
  assert.deepEqual(st.assets.map((a) => [a.id, a.name]), [[7, 'part-1.tar.gz.age']]);
});

test('next run recovers missing final asset from verified temp before cleaning leftovers', async (t) => {
  const tmp = { id: 8, name: 'part-1.tar.gz.age.tmp-123-1-1', size: 5, state: 'uploaded', digest: sha(Buffer.from('old-1')) };
  const fx = await setup(t, [tmp], [{ ok: false, error: 'HTTP 422: Validation Failed' }]);
  const res = fx.run(fx.p1);
  assert.notEqual(res.status, 0);
  const st = await fx.state();
  assert.deepEqual(st.assets.map((a) => [a.id, a.name]), [[8, 'part-1.tar.gz.age']]);
});
