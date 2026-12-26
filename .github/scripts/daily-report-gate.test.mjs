import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';

const workflow=await readFile(new URL('../workflows/daily-report.yml',import.meta.url),'utf8');

test('a failed probe job never starts a crawl on a requested daily run', () => {
  const gates=workflow.split('\n').filter(line=>line.includes('inputs.daily') && line.includes('needs.probe.result'));
  assert.deepEqual(gates,[]);
});
