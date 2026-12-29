import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

// Vitest runs from ui-react/.
const read = (relative: string) => readFileSync(resolve(process.cwd(), relative), 'utf8');

const CSP = `add_header Content-Security-Policy "frame-ancestors 'self'" always;`;
const XFO = `add_header X-Frame-Options "SAMEORIGIN" always;`;

describe('frame protection', () => {
  const nginx = read('docker/nginx.conf').replace(/^\s*#.*$/gm, '');

  it('nginx sends both headers at server level', () => {
    const serverLevel = nginx.replace(/location[^{]*\{[^}]*\}/g, '');
    expect(serverLevel).toContain(CSP);
    expect(serverLevel).toContain(XFO);
  });

  it('every nginx location that sets its own add_header repeats both frame headers', () => {
    const blocks = [...nginx.matchAll(/location\s+([^{]*)\{([^}]*)\}/g)].map((m) => ({
      path: m[1]!.trim(),
      body: m[2]!,
    }));
    const own = blocks.filter((b) => b.body.includes('add_header'));
    expect(own.map((b) => b.path)).toEqual(
      expect.arrayContaining(['= /index.html', '/assets/', '= /env-config.js', '^~ /docs/']),
    );
    for (const block of own) {
      expect(block.body, block.path).toContain(CSP);
      expect(block.body, block.path).toContain(XFO);
    }
  });

  it('vercel.json sends both headers on every path and keeps the assets cache header', () => {
    const config = JSON.parse(read('vercel.json')) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const all = config.headers.find((h) => h.source === '/(.*)');
    expect(all?.headers).toEqual(
      expect.arrayContaining([
        { key: 'Content-Security-Policy', value: "frame-ancestors 'self'" },
        { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
      ]),
    );
    const assets = config.headers.find((h) => h.source === '/assets/(.*)');
    expect(assets?.headers[0]?.key).toBe('Cache-Control');
  });
});
