import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

// The public packages form one fixed Changesets group. Compare the push's
// endpoints so merge commits, squash merges and rebases behave identically.
export function releaseMode({ pending, previous, current, recovery, allowMajor }) {
  if (recovery) {
    if (pending) throw new Error('Resolve pending changesets before recovery');
    return 'publish-existing';
  }
  if (previous === current) return pending ? 'prepare' : 'skip';
  if (pending) throw new Error('Release PR must consume all pending changesets');
  if (!allowMajor && current.split('.')[0] !== previous.split('.')[0]) {
    throw new Error('Major release requires ALLOW_MAJOR_VERSION');
  }
  return 'publish';
}

if (import.meta.main) {
  const { BEFORE, PUBLISH_EXISTING, ALLOW_MAJOR_VERSION } = process.env;
  const manifest = 'packages/core/package.json';
  const current = JSON.parse(readFileSync(manifest)).version;
  const previous = BEFORE
    ? JSON.parse(execFileSync('git', ['show', `${BEFORE}:${manifest}`])).version
    : current;
  const pending = readdirSync('.changeset').some(
    (name) => name.endsWith('.md') && name !== 'README.md',
  );
  console.log(releaseMode({
    pending,
    previous,
    current,
    recovery: PUBLISH_EXISTING === 'true',
    allowMajor: ALLOW_MAJOR_VERSION === 'true',
  }));
}
