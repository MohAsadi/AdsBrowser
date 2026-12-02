import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { uiJs } from './ui-support.js';

const pub = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'ui', 'public');
const js = uiJs();
const html = readFileSync(join(pub, 'index.html'), 'utf8');

describe('desktop-embedded UI', () => {
  it('consumes the token from the URL fragment and scrubs it, without prompting when present', () => {
    expect(js).toMatch(/saveToken\(decodeURIComponent\(m\[1\]\)\)/);
    expect(html).toMatch(/<section id="login" hidden>/);
    expect(js).toMatch(/enter\(\) : showLogin\(\)/);
  });
  it('every id the script looks up exists in the markup', () => {
    const ids = new Set([...js.matchAll(/\$\('([a-z0-9-]+)'\)/g)].map((m) => m[1]));
    // ids are either static markup in index.html or created by a module (el(..., { id: 'x' }) / createDialog / domId)
    for (const id of ids) {
      const created = new RegExp(`(?:id|domId): '${id}'`).test(js) || js.includes(`'${id}-title'`);
      expect(html.includes(`id="${id}"`) || created, id).toBe(true);
    }
  });
});
