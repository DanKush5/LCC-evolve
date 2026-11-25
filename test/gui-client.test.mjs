// Static regression checks for the browser client (never loaded in a real browser by the unit tests).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const guiDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'gui');
const jsFiles = fs.readdirSync(guiDir).filter(f => f.endsWith('.js'));

describe('gui client scripts', () => {
  it('has the expected scripts', () => {
    assert.ok(jsFiles.includes('app.js') && jsFiles.includes('calib.js'));
  });
  for (const f of jsFiles) {
    it(`${f} parses`, () => {
      assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(guiDir, f), 'utf8'), { filename: f }));
    });
  }
  it('api() sends the token on every request (GET included)', () => {
    const src = fs.readFileSync(path.join(guiDir, 'app.js'), 'utf8');
    const m = src.match(/async function api\([^)]*\)\s*\{[\s\S]*?\n\}/);
    assert.ok(m, 'api() found');
    assert.match(m[0], /x-lc-token/);
    assert.ok(m[0].indexOf('x-lc-token') < m[0].indexOf("!== 'GET'"), 'token set before the method branch');
    assert.match(m[0], /throw err/);
  });
  it('app.js never assigns to a const optText / joins elements as strings', () => {
    const src = fs.readFileSync(path.join(guiDir, 'app.js'), 'utf8');
    assert.doesNotMatch(src, /\)\.join\(''\)\)/);
  });
});
