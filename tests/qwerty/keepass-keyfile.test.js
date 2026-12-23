'use strict';

// KeePass XML keyfile generation (generateKeePassXmlKeyfile).
//
// The keyfile IKM is `CRYPTOMATRIX-CARD-SEED-V3:{seedNum}`. Numeric seeds
// are handled as numbers everywhere in this app, so '007' and '7' must
// produce the same keyfile (007 ≡ 7 for this path; the strict raw-string
// paths such as Vault/TimeLock are a separate, intentional behaviour).
//
// That equivalence used to hold only because every caller happened to run
// parseSeedValue first. Passing the raw string '007' directly silently
// produced a different keyfile. These tests pin the equivalence as a
// guarantee of generateKeePassXmlKeyfile itself, and pin the exact output
// with golden values computed independently of the shipped code
// (SHA-256 of the IKM string; hashHex is the first 4 bytes of
// SHA-256(combinedKey)), so an IKM format change is detected as a
// different keyfile instead of passing silently.
//
// index.js is a browser script, not a module, so the two functions under
// test are extracted from the shipped source and evaluated in a vm,
// the same approach as service-worker-redirect.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repoRoot = path.resolve(__dirname, '../..');
const indexJsPath = path.join(repoRoot, 'contents/qwerty/index.js');
const source = fs.readFileSync(indexJsPath, 'utf8');

// Extract a top-level function declaration by name, brace-matching from
// its opening brace. Strings/comments inside these two functions contain
// no unbalanced braces.
function extractFunction(src, name) {
  const start = src.search(new RegExp('(?:async\\s+)?function\\s+' + name + '\\s*\\('));
  assert.ok(start >= 0, 'function not found in index.js: ' + name);
  // Skip the parameter list first: it may itself contain braces
  // (destructured parameters).
  let parenDepth = 0;
  let open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parenDepth++;
    else if (src[i] === ')') {
      parenDepth--;
      if (parenDepth === 0) { open = src.indexOf('{', i); break; }
    }
  }
  assert.ok(open >= 0, 'function body not found in index.js: ' + name);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced braces extracting ' + name);
}

const sandbox = {
  TextEncoder,
  crypto: globalThis.crypto,
  btoa: globalThis.btoa,
  console,
};
vm.createContext(sandbox);
vm.runInContext(
  extractFunction(source, 'parseSeedValue') + '\n' +
  extractFunction(source, 'generateKeePassXmlKeyfile') + '\n' +
  'this.generateKeePassXmlKeyfile = generateKeePassXmlKeyfile;',
  sandbox
);
const generateKeePassXmlKeyfile = sandbox.generateKeePassXmlKeyfile;
assert.equal(typeof generateKeePassXmlKeyfile, 'function');

// Golden values, computed independently (Python hashlib):
//   combinedKey = SHA-256("CRYPTOMATRIX-CARD-SEED-V3:{seed}")
//   hashHex     = SHA-256(combinedKey)[0:4] as uppercase hex
const GOLDEN = {
  7: {
    hexFull: 'FF7D83B98F0A59373E401FC3F9C48F0AAB41ADB9559BFD3358A62AFB19C9B4A4',
    hashHex: '5D3B0AD7',
  },
  84920173: {
    hexFull: 'BD6DF62540E69CE2CA3238459B4A34F6BC51CA659AA5AEFBDA78E3405893815F',
    hashHex: '3F496341',
  },
};

test('keyfile output matches independent golden values', async () => {
  for (const [seed, golden] of Object.entries(GOLDEN)) {
    const result = await generateKeePassXmlKeyfile({ seedNum: Number(seed) });
    assert.equal(result.hexFull, golden.hexFull, 'hexFull for seed ' + seed);
    assert.equal(result.hashHex, golden.hashHex, 'hashHex for seed ' + seed);
    assert.ok(result.xml.includes('<Data Hash="' + golden.hashHex + '">'),
      'xml Data Hash for seed ' + seed);
    assert.ok(result.xml.includes('<Version>2.0</Version>'),
      'xml Version for seed ' + seed);
  }
});

test("'007', '7' and 7 produce the identical keyfile (007 ≡ 7)", async () => {
  const fromNumber = await generateKeePassXmlKeyfile({ seedNum: 7 });
  const fromString = await generateKeePassXmlKeyfile({ seedNum: '7' });
  const fromPadded = await generateKeePassXmlKeyfile({ seedNum: '007' });
  assert.equal(fromString.hexFull, GOLDEN[7].hexFull);
  assert.equal(fromPadded.hexFull, GOLDEN[7].hexFull);
  assert.equal(fromPadded.hashHex, GOLDEN[7].hashHex);
  assert.equal(fromPadded.xml, fromNumber.xml);
  assert.equal(fromString.xml, fromNumber.xml);
});

test('existing numeric callers keep the same output', async () => {
  // Every internal caller already passes a parsed number; the entrance
  // normalization must be a no-op for them (parseSeedValue is idempotent
  // on numbers).
  const result = await generateKeePassXmlKeyfile({ seedNum: 84920173 });
  assert.equal(result.hexFull, GOLDEN[84920173].hexFull);
  assert.equal(result.hashHex, GOLDEN[84920173].hashHex);
});
