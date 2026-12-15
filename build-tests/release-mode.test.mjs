import assert from 'node:assert/strict';
import test from 'node:test';
import { releaseMode } from '../scripts/release-mode.mjs';

const unchanged = { previous: '5.0.2', current: '5.0.2', pending: false };

test('prepare a PR for changesets and skip unrelated pushes', () => {
  assert.equal(releaseMode({ ...unchanged, pending: true }), 'prepare');
  assert.equal(releaseMode(unchanged), 'skip');
});

test('publish after the version lands and the changesets are consumed', () => {
  const merged = { ...unchanged, current: '5.0.3' };
  assert.equal(releaseMode(merged), 'publish');
  assert.throws(() => releaseMode({ ...merged, pending: true }), /pending changesets/);
});

test('keep the major version gate after the changeset is removed', () => {
  const major = { ...unchanged, current: '6.0.0' };
  assert.throws(() => releaseMode(major), /ALLOW_MAJOR_VERSION/);
  assert.equal(releaseMode({ ...major, allowMajor: true }), 'publish');
});

test('manual recovery never bumps a pending version', () => {
  const recovery = { ...unchanged, recovery: true };
  assert.equal(releaseMode(recovery), 'publish-existing');
  assert.throws(() => releaseMode({ ...recovery, pending: true }), /pending changesets/);
});
