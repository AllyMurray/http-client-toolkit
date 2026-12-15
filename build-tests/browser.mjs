import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build, createLogger } from 'vite';

export async function testBrowser(consumer) {
  const entry = join(consumer, 'browser.js');
  writeFileSync(
    entry,
    `
    import { HttpClient } from '@http-client-toolkit/core';
    globalThis.result = new HttpClient({ name: 'browser' }).get('https://example.test/data');
  `,
  );
  const logger = createLogger('warn');
  logger.warn = logger.warnOnce = (message) => {
    throw new Error(message);
  };
  const { output } = await build({
    root: consumer,
    configFile: false,
    customLogger: logger,
    build: {
      target: 'es2015',
      write: false,
      minify: false,
      rolldownOptions: {
        input: entry,
        output: { format: 'iife' },
        onwarn(warning) {
          throw new Error(warning.message);
        },
      },
    },
  });
  assert.equal(output.length, 1);
  const [chunk] = output;
  assert.deepEqual(chunk.imports, []);
  assert.deepEqual(chunk.dynamicImports, []);
  assert.doesNotMatch(
    chunk.code,
    /browser-external|["']crypto["']|node:crypto/,
  );
  assert.ok(!chunk.moduleIds.some((id) => id.includes('browser-external')));

  const requests = [];
  const browser = {
    Headers,
    Response,
    TextEncoder,
    URL,
    URLSearchParams,
    fetch: async (url, init) => {
      requests.push([String(url), init.method ?? 'GET']);
      return Response.json({ ok: true });
    },
  };
  runInNewContext(chunk.code, browser);
  assert.deepEqual(structuredClone(await browser.result), { ok: true });
  assert.deepEqual(requests, [['https://example.test/data', 'GET']]);
}
