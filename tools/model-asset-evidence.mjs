import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MODEL_NAME = /^[A-Za-z0-9_-]{8}\.bin$/;
const SHA256 = /^[a-f0-9]{64}$/;
const LEGACY_COUNT = 14;
const LEGACY_MAX_MODEL_BYTES = 307_200;
const sameFile = (a, b) => a.isFile() && b.isFile() && a.ino === b.ino && a.dev === b.dev &&
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

async function hashRegularFile(path) {
  const beforeOpen = await lstat(path, { bigint: true });
  if (!beforeOpen.isFile()) throw new Error('Model is not a regular file');
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await fd.stat({ bigint: true });
    if (!sameFile(beforeOpen, before)) {
      throw new Error('Model changed before inspection');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const block of fd.createReadStream({ autoClose: false })) {
      hash.update(block);
      bytes += block.length;
    }
    const after = await fd.stat({ bigint: true });
    if (BigInt(bytes) !== before.size || !sameFile(before, after)) {
      throw new Error('Model changed during inspection');
    }
    return { stamp: after, bytes, sha256: hash.digest('hex') };
  } finally {
    await fd.close();
  }
}

const namesIn = async (assets) => (await readdir(assets)).filter(name => /\.bin$/i.test(name)).sort();

export async function inspectModels(assets, expectedDigest) {
  if (expectedDigest !== undefined && !SHA256.test(expectedDigest)) {
    throw new Error('Expected a pinned lowercase SHA-256 digest');
  }
  if (!(await lstat(assets)).isDirectory()) throw new Error('Expected a regular assets directory');
  const names = await namesIn(assets);
  if (names.some(name => !MODEL_NAME.test(name))) throw new Error('Non-hashed name among model files');

  const models = [], stamps = [];
  for (const name of names) {
    const { stamp, ...model } = await hashRegularFile(join(assets, name));
    models.push({ name, ...model }); stamps.push(stamp);
  }
  if (JSON.stringify(names) !== JSON.stringify(await namesIn(assets))) {
    throw new Error('Model inventory changed during inspection');
  }
  for (let i = 0; i < names.length; i++) {
    if (!sameFile(stamps[i], await lstat(join(assets, names[i]), { bigint: true }))) {
      throw new Error('Model inventory changed during inspection');
    }
  }
  const inventory = { version: 1, models };
  const inventorySha256 = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  const bytes = models.reduce((sum, model) => sum + model.bytes, 0);
  const maxBytes = models.reduce((max, model) => Math.max(max, model.bytes), 0);
  const empty = models.filter(model => model.bytes === 0).length;
  const oversized = models.filter(model => model.bytes > LEGACY_MAX_MODEL_BYTES).length;
  const sameContent = names.length - new Set(models.map(model => model.sha256)).size;
  const legacyFileLimitsPass = names.length === LEGACY_COUNT && empty === 0 && oversized === 0;
  const matchesExpected = expectedDigest === undefined ? null : inventorySha256 === expectedDigest;
  return {
    inventory, inventorySha256, modelCount: names.length, bytes, maxBytes, empty, oversized, sameContent,
    legacyFileLimitsPass, matchesExpected,
    // Matching an expected inventory never waives the legacy limits.
    preflightPass: legacyFileLimitsPass && sameContent === 0 && matchesExpected !== false,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , assets, flag, digest, ...extra] = process.argv;
  if (!assets || (flag !== undefined && (flag !== '--expect' || !digest)) || extra.length) {
    console.error('Usage: node tools/model-asset-evidence.mjs <assets-directory> [--expect sha256]');
    process.exitCode = 2;
  } else {
    try {
      const report = await inspectModels(assets, digest);
      console.log(JSON.stringify(report, null, 2));
      if (!report.preflightPass) process.exitCode = 1;
    } catch (error) {
      console.error('Model inventory is not inspectable:', error.path ?? assets, error.message);
      process.exitCode = 2;
    }
  }
}
