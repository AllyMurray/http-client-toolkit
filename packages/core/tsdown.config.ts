import { defineConfig } from 'tsdown';
import { sharedTsdownConfig } from '@repo/tsdown-config';

export default defineConfig({
  ...sharedTsdownConfig,
  // Early Node 22 releases cannot require ESM-only dependencies.
  deps: {
    ...sharedTsdownConfig.deps,
    alwaysBundle: [/^@noble\/hashes\//],
    onlyBundle: ['@noble/hashes'],
  },
  copy: [
    {
      from: 'node_modules/@noble/hashes/LICENSE',
      rename: 'LICENSE.noble-hashes',
    },
  ],
});
