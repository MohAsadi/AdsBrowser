import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const pub = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'public');
const js = readFileSync(join(pub, 'app.js'), 'utf8');
const html = readFileSync(join(pub, 'index.html'), 'utf8');

describe('desktop-embedded UI', () => {
  it('consumes the token from the URL fragment and scrubs it, without prompting when present', () => {
    expect(js).toMatch(/saveToken\(decodeURIComponent\(m\[1\]\)\)/);
    expect(html).toMatch(/<section id="login" hidden>/);
    expect(js).toMatch(/enter\(\) : showLogin\(\)/);
  });
  it('every id the script looks up exists in the markup', () => {
    const ids = new Set([...js.matchAll(/\$\('([a-z0-9-]+)'\)/g)].map((m) => m[1]));
    const dynamic = new Set(['tab-']); // $('tab-' + t) is concatenated, not matched here
    for (const id of ids) {
      if (dynamic.has(id)) continue;
      expect(html, id).toContain(`id="${id}"`);
    }
  });
});
