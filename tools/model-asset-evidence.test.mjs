import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { inspectModels } from './model-asset-evidence.mjs';

const tool = fileURLToPath(new URL('./model-asset-evidence.mjs', import.meta.url));
const filename = i => `${String(i).padStart(8, '0')}.bin`;
const cli = (...args) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, count = 14) {
  const root = resolve(tmpdir());
  const folder = resolve(await mkdtemp(join(root, 'model-evidence-')));
  assert.equal(dirname(folder), root);
  assert.match(basename(folder), /^model-evidence-[A-Za-z0-9]+$/);
  t.after(() => rm(folder, { recursive: true, force: true }));
  const assets = join(folder, 'assets');
  await mkdir(assets);
  for (let i = count - 1; i >= 0; --i) await writeFile(join(assets, filename(i)), Buffer.from([i, i + 1]));
  return { folder, assets };
}

test('legacy inventory stays at 14 entries with stable names, byte counts and digests', async (t) => {
  const { assets } = await fixture(t);
  await writeFile(join(assets, 'ignore.css'), 'Not a model');
  const report = await inspectModels(assets);
  assert.equal(report.preflightPass, true);
  assert.equal(report.matchesExpected, null);
  assert.equal(report.modelCount, 14);
  assert.equal(report.bytes, 28);
  assert.equal(report.maxBytes, 2);
  assert.deepEqual(report.inventory.models[0], { name: filename(0), bytes: 2, sha256: sha(Buffer.from([0, 1])) });
  assert.equal(report.inventorySha256, sha(JSON.stringify(report.inventory)));
  assert.equal((await inspectModels(assets, report.inventorySha256)).matchesExpected, true);
});

test('matching bytes and names are not inferred from the count or sizes alone', async (t) => {
  const { assets } = await fixture(t);
  const approved = await inspectModels(assets);
  await writeFile(join(assets, filename(1)), Buffer.from([90, 91]));
  const report = await inspectModels(assets, approved.inventorySha256);
  assert.equal(report.bytes, approved.bytes);
  assert.equal(report.modelCount, approved.modelCount);
  assert.equal(report.legacyFileLimitsPass, true);
  assert.equal(report.matchesExpected, false);
  assert.equal(report.preflightPass, false);
});

test('renaming identical content is also detected against the independent pin', async (t) => {
  const { assets } = await fixture(t);
  const baseline = await inspectModels(assets);
  await rm(join(assets, filename(7)));
  await writeFile(join(assets, 'New_Name.bin'), Buffer.from([7, 8]));
  const report = await inspectModels(assets, baseline.inventorySha256);
  assert.equal(report.bytes, baseline.bytes);
  assert.equal(report.matchesExpected, false);
  assert.equal(report.preflightPass, false);
});

test('exactly 307200 bytes passes and one extra byte does not', async (t) => {
  const { assets } = await fixture(t);
  await writeFile(join(assets, filename(2)), Buffer.alloc(307_200));
  assert.equal((await inspectModels(assets)).preflightPass, true);
  await writeFile(join(assets, filename(2)), Buffer.alloc(307_201));
  const report = await inspectModels(assets);
  assert.equal(report.oversized, 1);
  assert.equal(report.maxBytes, 307_201);
  assert.equal(report.preflightPass, false);
});

test('even an exact supplied pin never grants a 30-model exception', async (t) => {
  const { assets } = await fixture(t, 30);
  const actual = await inspectModels(assets);
  assert.equal(actual.oversized, 0);
  const result = cli(assets, '--expect', actual.inventorySha256);
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.matchesExpected, true);
  assert.equal(report.legacyFileLimitsPass, false);
});

test('a missing model, an empty file and duplicate content fail separately', async (t) => {
  const { assets } = await fixture(t);
  await writeFile(join(assets, filename(3)), '');
  assert.equal((await inspectModels(assets)).empty, 1);
  assert.equal((await inspectModels(assets)).preflightPass, false);
  await writeFile(join(assets, filename(3)), Buffer.from([2, 3]));
  const duplicate = await inspectModels(assets);
  assert.equal(duplicate.sameContent, 1);
  assert.equal(duplicate.preflightPass, false);
  await rm(join(assets, filename(3)));
  const missing = await inspectModels(assets);
  assert.equal(missing.modelCount, 13);
  assert.equal(missing.preflightPass, false);
});

test('unhashed and uppercase extension filenames are rejected', async (t) => {
  const { assets } = await fixture(t);
  await writeFile(join(assets, 'descriptive-name.bin'), 'Not a valid filename');
  await assert.rejects(inspectModels(assets), /Non-hashed name/);
  await rm(join(assets, 'descriptive-name.bin'));
  await writeFile(join(assets, 'ABCDEFGH.BIN'), 'Unexpected case');
  await assert.rejects(inspectModels(assets), /Non-hashed name/);
});

test('regular-file checks exclude directories', async (t) => {
  const { assets } = await fixture(t);
  const object = join(assets, filename(3));
  await rm(object);
  await mkdir(object);
  await assert.rejects(inspectModels(assets), /not a regular file/);
  await rmdir(object);
});

test('file symlinks are rejected when the host permits creating one', async (t) => {
  const { assets } = await fixture(t);
  const object = join(assets, filename(3));
  await rm(object);
  try {
    await symlink(join(assets, filename(0)), object, 'file');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) {
      return t.skip('creating file symlinks requires privileges on this Windows host');
    }
    throw error;
  }
  await assert.rejects(inspectModels(assets), /not a regular file/);
});

test('directory symlinks and Windows junctions are rejected at the inventory root', async (t) => {
  const { folder, assets } = await fixture(t);
  const alias = join(folder, 'alias');
  await symlink(assets, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(inspectModels(alias), /regular assets directory/);
});

test('invalid arguments and unreadable inventories fail without a partial report', async (t) => {
  const { folder, assets } = await fixture(t);
  for (const args of [
    [], [assets, '--expect'], [assets, '--expect', 'a'.repeat(63)],
    [assets, '--expect', 'a'.repeat(64), 'extra'], [join(folder, 'missing')],
  ]) {
    const result = cli(...args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
  }
});

test('the CLI names the path that could not be inspected', async (t) => {
  const { folder } = await fixture(t);
  const missing = join(folder, 'missing-assets');
  const result = cli(missing);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.ok(result.stderr.includes(missing));
});
