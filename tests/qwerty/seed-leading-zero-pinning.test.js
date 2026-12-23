'use strict';

// Leading-zero seed behaviour pinning (docs/seed-handling.md).
//
// The browser suite already pins encrypted-backup / Shamir round-trips and
// TimeLock / TimeSecret seed strictness. This file pins the remaining
// paths at the function level, using the real functions extracted from
// contents/qwerty/index.js and evaluated in a vm (index.js is a browser
// script, not a module):
//
// 1. KeeWeb transfer: the seed text "007" is carried verbatim into the
//    pending entry (notes / URL fragment), never canonicalised to "7".
//    The board is generated from the raw string, so the entry must keep
//    the original text to reproduce it.
// 2. Vault (CMA1, 'Vault' domain): packed with "007" it opens with "007"
//    only; "7" (and "0007") fail AES-GCM authentication. 007 != 7 here.
// 3. Legacy fallback: a non-CMA1 body is returned as-is by
//    unpackAppBound / unpackBackupBody whatever seed notation is given.
//    The seed has no effect on legacy bodies; that itself is pinned.
//
// These tests pin existing behaviour only; no production code changes.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const INDEX_SOURCE = fs.readFileSync(
  path.join(ROOT, 'contents', 'qwerty', 'index.js'), 'utf8');

// Extract a top-level function declaration (or const arrow function) from
// the browser script by balanced-brace scanning that skips strings,
// template literals, comments and regex literals well enough for this file.
function extractFunction(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'function not found in index.js: ' + marker);
  const bodyOpen = source.indexOf('{', start);
  assert.ok(bodyOpen > start, 'function body not found: ' + marker);
  let depth = 0;
  let i = bodyOpen;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      assert.ok(end >= 0, 'unterminated comment in ' + marker);
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i++;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '`') {
      i++;
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '$' && source[i + 1] === '{') {
          // Skip the ${ ... } interpolation with its own brace balance.
          let inner = 1;
          i += 2;
          while (i < source.length && inner > 0) {
            if (source[i] === '{') inner++;
            else if (source[i] === '}') inner--;
            i++;
          }
          continue;
        }
        i++;
      }
      i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
    i++;
  }
  assert.fail('unbalanced braces in ' + marker);
}

function loadAppBoundFunctions() {
  const peppers = INDEX_SOURCE.match(
    /const CM_APP_DOMAIN_PEPPER[\s\S]*?const CM_TIMESECRET_DOMAIN_PEPPER = '[^']*';/);
  assert.ok(peppers, 'CMA1 pepper constants not found');
  const code = [
    peppers[0],
    extractFunction(INDEX_SOURCE, 'function parseSeedValue('),
    extractFunction(INDEX_SOURCE, 'function bytesToHex('),
    extractFunction(INDEX_SOURCE, 'async function deriveAppDomainKey('),
    extractFunction(INDEX_SOURCE, 'function canonicalBackupSeed('),
    extractFunction(INDEX_SOURCE, 'async function unpackBackupBody('),
    extractFunction(INDEX_SOURCE, 'async function packAppBound('),
    extractFunction(INDEX_SOURCE, 'async function unpackAppBound('),
    '({ parseSeedValue, deriveAppDomainKey, canonicalBackupSeed,',
    '   unpackBackupBody, packAppBound, unpackAppBound })'
  ].join('\n');
  const sandbox = {
    console,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    crypto: globalThis.crypto,
    enc: new TextEncoder(),
    cryptoAPI: () => globalThis.crypto.subtle,
    sha: async (a) => new Uint8Array(
      await globalThis.crypto.subtle.digest('SHA-256', a)),
    window: {}
  };
  sandbox.globalThis = sandbox;
  return vm.runInNewContext(code, sandbox);
}

const appBound = loadAppBoundFunctions();
const plain64 = new TextEncoder().encode('vault seed-zero pinning test payload 0123456789 abcdefghijklmnop');

// ---------------------------------------------------------------- Vault

test('Vault CMA1: "007" opens with "007" only, "7" fails authentication', async () => {
  const packed = await appBound.packAppBound('Vault', plain64, '007');
  assert.equal(String.fromCharCode(...packed.subarray(0, 4)), 'CMA1');

  const opened = await appBound.unpackAppBound('Vault', packed, '007');
  assert.deepEqual(Buffer.from(opened), Buffer.from(plain64));

  // The canonical/numeric notation is a different key in the Vault domain.
  await assert.rejects(
    () => appBound.unpackAppBound('Vault', packed, '7'),
    /一致しません/,
    'Vault packed with "007" must not open with "7"');
  await assert.rejects(
    () => appBound.unpackAppBound('Vault', packed, '0007'),
    /一致しません/,
    'Vault packed with "007" must not open with "0007"');
  await assert.rejects(
    () => appBound.unpackAppBound('Vault', packed, 7),
    /一致しません/,
    'Vault packed with "007" must not open with numeric 7');
});

test('Vault CMA1: packed with "7" it does not open with "007" either', async () => {
  const packed = await appBound.packAppBound('Vault', plain64, '7');
  const opened = await appBound.unpackAppBound('Vault', packed, '7');
  assert.deepEqual(Buffer.from(opened), Buffer.from(plain64));
  await assert.rejects(
    () => appBound.unpackAppBound('Vault', packed, '007'),
    /一致しません/);
});

// ------------------------------------------------------- legacy fallback

test('legacy fallback: non-CMA1 body passes through for any seed notation', async () => {
  // A pre-CMA1 body: >= 32 bytes, no CMA1 magic. The seed must have no
  // effect at all on such bodies (that is the behaviour being pinned).
  const legacyBody = new Uint8Array(64);
  legacyBody.set(new TextEncoder().encode('CMV1-legacy-body-'), 0);
  for (let i = 17; i < legacyBody.length; i++) legacyBody[i] = i;

  for (const seed of ['007', '7', '0007', '0', '84920173', 'Ab3dEf7hJk2m', '']) {
    const out = await appBound.unpackAppBound('Vault', legacyBody, seed);
    assert.equal(out, legacyBody,
      'legacy body must be returned as-is for seed ' + JSON.stringify(seed));
    const backup = await appBound.unpackBackupBody(legacyBody, seed);
    assert.equal(backup.plain, legacyBody,
      'unpackBackupBody must return legacy body as-is for seed ' +
      JSON.stringify(seed));
    assert.equal(backup.legacySeedFallback, false,
      'legacy body must not trigger the numeric-seed fallback');
  }
});

test('legacy fallback: short body (< 32 bytes) passes through untouched', async () => {
  const short = new TextEncoder().encode('CMA1-but-too-short');
  assert.ok(short.length < 32);
  for (const seed of ['007', '7']) {
    assert.equal(await appBound.unpackAppBound('Vault', short, seed), short);
  }
});

// ------------------------------------------------------- KeeWeb transfer

function loadTransferHandlers() {
  const fields = {
    'sim-output-pw': { textContent: 'TestPw!234' },
    'sim-site': { value: 'EXAMPLE' },
    'sim-secret': { value: 'K7' },
    'input-seed-number': { value: '007' },
    'btn-transfer-to-keeweb': null,
    'btn-sticky-transfer': null
  };
  const pending = [];
  const persistedSeeds = [];
  const sandbox = {
    console,
    TextEncoder,
    setTimeout: () => 0,
    clearTimeout: () => {},
    alert: (msg) => { throw new Error('unexpected alert: ' + msg); },
    document: { getElementById: (id) => fields[id] ?? null },
    localStorage: { setItem: () => {} },
    saveStateToStorage: () => {},
    updateTransferButtonsUI: () => {},
    transferFeedbackTimer: null,
    setPendingKeeWebTransfer: (key, data) => {
      pending.push([key, data]);
      return 'transfer-id';
    },
    openKeeWeb: () => true,
    window: {
      location: { href: 'https://example.test/contents/qwerty/index.html' },
      CMPersistSeed: (seed) => persistedSeeds.push(seed),
      setPendingKeeWebTransfer: (key, data) => {
        pending.push([key, data]);
        return 'transfer-id';
      },
      openKeeWeb: () => true
    }
  };
  sandbox.$ = (id) => fields[id] ?? null;
  sandbox.globalThis = sandbox;
  const code = [
    'let _sec1TransferCooldownUntil = 0;',
    extractFunction(INDEX_SOURCE, 'function transferGeneratedPasswordToKeeWeb('),
    extractFunction(INDEX_SOURCE, 'const transferVisiblePasswordToKeeWeb = (event) => {'),
    '({ transferGeneratedPasswordToKeeWeb, transferVisiblePasswordToKeeWeb })'
  ].join('\n');
  const handlers = vm.runInNewContext(code, sandbox);
  return { handlers, pending, persistedSeeds, fields };
}

test('KeeWeb transfer (generated password): seed "007" stays verbatim', () => {
  const { handlers, pending, persistedSeeds } = loadTransferHandlers();
  handlers.transferGeneratedPasswordToKeeWeb(null);

  assert.deepEqual(persistedSeeds, ['007'],
    'persisted active seed must keep the original "007" text');
  assert.equal(pending.length, 1);
  const [key, entry] = pending[0];
  assert.equal(key, 'cm_pending_entry');
  assert.ok(entry.url.includes('#seed=007'),
    'entry URL must carry #seed=007 verbatim, got: ' + entry.url);
  assert.ok(!entry.url.includes('#seed=7&') && !entry.url.endsWith('#seed=7'),
    'entry URL must not canonicalise the seed to 7: ' + entry.url);
});

test('KeeWeb transfer (visible password): seed "007" stays verbatim', () => {
  const { handlers, pending, persistedSeeds } = loadTransferHandlers();
  handlers.transferVisiblePasswordToKeeWeb({
    preventDefault: () => {},
    stopImmediatePropagation: () => {}
  });

  assert.deepEqual(persistedSeeds, ['007']);
  assert.equal(pending.length, 1);
  const [key, entry] = pending[0];
  assert.equal(key, 'cm_pending_entry');
  assert.ok(entry.notes.includes('カード配列シード番号: #007'),
    'entry notes must show #007 verbatim, got:\n' + entry.notes);
  assert.ok(entry.url.includes('#seed=007'),
    'entry URL must carry #seed=007 verbatim, got: ' + entry.url);
});

test('KeeWeb transfer (recipe, section 2): raw seed text is used verbatim', () => {
  // The section-2 recipe transfer handler is an anonymous async closure
  // with many DOM dependencies, so pin its seed handling at the source
  // level: the seed is read raw from the input and interpolated verbatim
  // into title/notes/username/URL/attachment filename, while only the
  // KeePass keyfile derivation canonicalises it via parseSeedValue
  // (007 == 7 for the keyfile, 007 verbatim everywhere else).
  const start = INDEX_SOURCE.indexOf("$('btn-sec2-transfer-keeweb')?.addEventListener");
  assert.ok(start >= 0, 'section-2 KeeWeb transfer handler not found');
  const handler = INDEX_SOURCE.slice(start, start + 6000);

  assert.ok(handler.includes("const seedNum=$('input-seed-number')?.value||'0';"),
    'recipe transfer must read the seed text raw');
  assert.ok(handler.includes('generateKeePassXmlKeyfile({seedNum:parseSeedValue(seedNum)'),
    'keyfile derivation canonicalises the seed (007 == 7 there)');
  for (const fragment of [
    'filename:`matrix-card-${seedNum}.key`',
    '■ カード配列シード番号 (seed): #${seedNum}',
    'username:`CryptoMatrix-Seed#${seedNum}`',
    'url:isHttp ? `${baseAppUrl}#seed=${seedNum}'
  ]) {
    assert.ok(handler.includes(fragment),
      'recipe transfer must interpolate the raw seed verbatim: ' + fragment);
  }
  assert.ok(!/seedNum\s*=\s*String\(parseSeedValue/.test(handler),
    'recipe transfer must not canonicalise seedNum itself');
});
