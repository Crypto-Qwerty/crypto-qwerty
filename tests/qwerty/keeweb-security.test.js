'use strict';

// This suite intentionally pins the shipped KeeWeb helper's source shape,
// guard conditions, inline-block counts, and CSP hash set. When the vendored
// bundle or local helper changes, update these expectations together with
// contents/qwerty/keeweb/build.txt and the CSP hashes in index.html.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '../..');
const CONTENTS = path.join(ROOT, 'contents', 'qwerty');
const KEEWEB_FILE = path.join(CONTENTS, 'keeweb', 'index.html');
const KEEWEB_HTML = fs.readFileSync(KEEWEB_FILE, 'utf8');
const SW_SOURCE = fs.readFileSync(path.join(CONTENTS, 'sw.js'), 'utf8');
const BUILD_INFO = fs.readFileSync(path.join(CONTENTS, 'keeweb', 'build.txt'), 'utf8');

function readPolicy(html, file) {
  const tag = html.match(/<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i);
  assert.ok(tag, file + ': CSP meta element not found');
  const content = tag[0].match(/\bcontent\s*=\s*(["'])(.*?)\1/i);
  assert.ok(content, file + ': CSP content attribute not found');

  const directives = new Map();
  for (const raw of content[2].split(';')) {
    const parts = raw.trim().split(/\s+/).filter(Boolean);
    if (!parts.length) continue;
    const name = parts.shift().toLowerCase();
    assert.ok(!directives.has(name), file + ': duplicate CSP directive: ' + name);
    directives.set(name, parts);
  }
  return directives;
}

function requireDirective(directives, file, name, expected) {
  const actual = directives.get(name);
  assert.ok(actual, file + ': missing ' + name + ' directive');
  assert.deepEqual([...actual].sort(), [...expected].sort(),
    file + ': unexpected ' + name + ' policy');
}

function extractInlineBlocks(html) {
  const blocks = { script: [], style: [] };
  const openRe = /<(script|style)\b([^>]*)>/gi;
  let match;
  while ((match = openRe.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    const close = html.indexOf('</' + tag + '>', openRe.lastIndex);
    assert.ok(close >= 0, 'keeweb/index.html: unclosed <' + tag + '> block');
    assert.ok(!/\ssrc\s*=/i.test(match[2]),
      'keeweb/index.html: external <' + tag + ' src> is not covered by hash pinning');
    blocks[tag].push(html.slice(openRe.lastIndex, close));
    openRe.lastIndex = close + tag.length + 3;
  }

  // QWERTY's KeeWeb bundle has two HTML templates embedded in JavaScript
  // strings. Their style fragments are also pinned by the upstream CSP.
  const embeddedStyleRe = /<style>\\nbody\s*\{[\s\S]*?<\/style>/g;
  const embeddedStyles = [...html.matchAll(embeddedStyleRe)];
  assert.equal(embeddedStyles.length, 2,
    'KeeWeb bundle: expected the two CSP-pinned embedded HTML style templates');
  for (const item of embeddedStyles) {
    const bodyEnd = item[0].lastIndexOf('</style>');
    blocks.style.push(item[0].slice('<style>'.length, bodyEnd));
  }

  return blocks;
}

function checkKeeWebHashes(html) {
  const file = 'keeweb/index.html';
  const directives = readPolicy(html, file);
  const blocks = extractInlineBlocks(html);

  for (const [tag, directive] of [['script', 'script-src'], ['style', 'style-src']]) {
    const sources = directives.get(directive);
    assert.ok(sources, file + ': missing ' + directive + ' directive');
    assert.ok(!sources.includes("'unsafe-inline'"),
      file + ': ' + directive + " must pin hashes, not 'unsafe-inline'");

    const listed = [];
    for (const source of sources) {
      const parsed = /^'sha(\d+)-([A-Za-z0-9+/]+={0,2})'$/.exec(source);
      if (!parsed) {
        assert.ok(!/^'sha/.test(source),
          file + ': ' + directive + ' has a malformed hash source ' + source.slice(0, 24) + '...');
        continue;
      }
      assert.equal(parsed[1], '512',
        file + ': ' + directive + ' must use SHA-512 hashes only');
      const digest = Buffer.from(parsed[2], 'base64');
      assert.equal(parsed[2].length, 88,
        file + ': ' + directive + ' SHA-512 hash must be 88 Base64 characters');
      assert.equal(digest.length, 64,
        file + ': ' + directive + ' SHA-512 hash must decode to 64 bytes');
      assert.equal(digest.toString('base64'), parsed[2],
        file + ': ' + directive + ' hash must use canonical Base64');
      listed.push('sha512-' + parsed[2]);
    }

    listed.sort();
    const actual = blocks[tag]
      .map((body) => 'sha512-' + crypto.createHash('sha512').update(body, 'utf8').digest('base64'))
      .sort();
    assert.ok(actual.length, file + ': no inline <' + tag + '> blocks found');
    assert.deepEqual(listed, actual,
      file + ': ' + directive + ' hash set does not exactly match inline blocks');
  }

  return { scripts: blocks.script.length, styles: blocks.style.length };
}

function skipLiteral(source, index) {
  const character = source[index];
  if (character === "'" || character === '"' || character === String.fromCharCode(96)) {
    for (let i = index + 1; i < source.length; i++) {
      if (source[i] === '\\') i++;
      else if (source[i] === character) return i + 1;
    }
    return source.length;
  }
  if (character === '/' && source[index + 1] === '/') {
    const end = source.indexOf('\n', index);
    return end < 0 ? source.length : end + 1;
  }
  if (character === '/' && source[index + 1] === '*') {
    const end = source.indexOf('*/', index + 2);
    return end < 0 ? source.length : end + 2;
  }
  if (character === '/') {
    let inClass = false;
    for (let i = index + 1; i < source.length; i++) {
      if (source[i] === '\\') i++;
      else if (source[i] === '[') inClass = true;
      else if (source[i] === ']') inClass = false;
      else if (source[i] === '/' && !inClass) {
        let end = i + 1;
        while (end < source.length && /[a-z]/i.test(source[end])) end++;
        return end;
      } else if (source[i] === '\n') break;
    }
  }
  return index + 1;
}

function matchBalanced(source, openIndex) {
  const open = source[openIndex];
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  let previous = '';
  let previousWord = '';

  for (let i = openIndex; i < source.length; i++) {
    const character = source[i];
    if (character === "'" || character === '"' || character === String.fromCharCode(96) ||
        (character === '/' && (source[i + 1] === '/' || source[i + 1] === '*' ||
          '(:,=!&|?{;+-*%<>^~'.includes(previous) ||
          /^(return|typeof|case|delete|void|in|of|instanceof|new|yield|await|else|do)$/.test(previousWord)))) {
      i = skipLiteral(source, i) - 1;
      previous = 'x';
      previousWord = '';
      continue;
    }
    if (character === open) depth++;
    else if (character === close) {
      depth--;
      if (depth === 0) return i;
    }
    if (/[A-Za-z_$]/.test(character)) previousWord += character;
    else if (!/\s/.test(character)) previousWord = '';
    if (!/\s/.test(character)) previous = character;
  }
  return -1;
}

function ifBlocks(source) {
  const blocks = [];
  const re = /\bif\s*\(/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    const conditionOpen = source.indexOf('(', match.index);
    const conditionClose = matchBalanced(source, conditionOpen);
    if (conditionClose < 0) continue;
    let bodyOpen = conditionClose + 1;
    while (bodyOpen < source.length && /\s/.test(source[bodyOpen])) bodyOpen++;
    if (source[bodyOpen] !== '{') continue;
    const bodyClose = matchBalanced(source, bodyOpen);
    if (bodyClose < 0) continue;
    blocks.push({
      condition: source.slice(conditionOpen + 1, conditionClose),
      start: bodyOpen,
      end: bodyClose
    });
  }
  return blocks;
}

const squash = (value) => value.replace(/\s+/g, '');

function getHelperScript(html) {
  const marker = html.indexOf('CM_APPLY_GENERATED_PASSWORD');
  assert.ok(marker >= 0, 'KeeWeb helper: generated-password message not found');
  const open = html.lastIndexOf('<script', marker);
  const start = html.indexOf('>', open) + 1;
  const close = html.indexOf('</script>', marker);
  assert.ok(open >= 0 && start > 0 && close >= 0, 'KeeWeb helper script block not found');
  const script = html.slice(start, close);
  assert.ok(script.includes('KEEWEB_IMPORT_COMPLETE'),
    'KeeWeb helper: completion notification is not in the expected helper script');
  return script;
}

function assertOriginPinned(callSource) {
  const argsOpen = callSource.indexOf('(');
  const argsClose = matchBalanced(callSource, argsOpen);
  assert.ok(argsClose > argsOpen, 'postMessage arguments are unbalanced');
  assert.ok(squash(callSource.slice(argsOpen, argsClose + 1)).endsWith(',window.location.origin)'),
    'postMessage targetOrigin must be window.location.origin');
}

function assertTransferGuards(html) {
  const helper = getHelperScript(html);
  const blocks = ifBlocks(helper);
  const strictGuard = 'window.opener&&!window.opener.closed&&/^https?:$/.test(window.location.protocol)';
  const openerOnlyGuard = 'window.opener&&!window.opener.closed';
  const httpProtocolGuard = "window.location.protocol==='http:'||window.location.protocol==='https:'";

  // The generated-password payload is sensitive, so its opener state and HTTP(S)
  // protocol checks are pinned together in one strict guard. The existing
  // import-complete notification retains its original nested guard structure.
  const generatedMarkers = [...helper.matchAll(/CM_APPLY_GENERATED_PASSWORD/g)];
  assert.equal(generatedMarkers.length, 1,
    'generated-password opener message must appear exactly once');
  const generatedCall = helper.lastIndexOf('window.opener.postMessage(', generatedMarkers[0].index);
  assert.ok(generatedCall >= 0, 'generated-password message must use window.opener.postMessage');
  const generatedBlock = blocks.find((block) =>
    squash(block.condition) === strictGuard &&
    generatedCall > block.start && generatedCall < block.end);
  assert.ok(generatedBlock,
    'generated-password postMessage must be inside the exact opener/http(s) guard');
  assertOriginPinned(helper.slice(generatedCall));

  const completeMarker = helper.indexOf('KEEWEB_IMPORT_COMPLETE');
  const completeCall = helper.lastIndexOf('window.opener.postMessage(', completeMarker);
  assert.ok(completeCall >= 0, 'import-complete notification must use window.opener.postMessage');
  const completeOpenerBlock = blocks.find((block) =>
    squash(block.condition) === openerOnlyGuard &&
    completeCall > block.start && completeCall < block.end);
  const completeProtocolBlock = blocks.find((block) =>
    squash(block.condition) === httpProtocolGuard &&
    completeCall > block.start && completeCall < block.end);
  assert.ok(completeOpenerBlock && completeProtocolBlock,
    'import-complete message must remain guarded by opener state and explicit http(s) protocol checks');
  assertOriginPinned(helper.slice(completeCall));

  const openerCalls = [...helper.matchAll(/window\.opener\.postMessage\s*\(/g)];
  assert.equal(openerCalls.length, 2,
    'helper must contain only the import-complete and generated-password opener sends');
  const allPostMessages = [...helper.matchAll(/\bpostMessage\s*\(/g)];
  assert.equal(allPostMessages.length, 2,
    'helper must not contain any additional postMessage call');
  assert.ok(helper.includes("localStorage.setItem('cm_pending_generated_password', rawPayload)"),
    'localStorage fallback for generated-password delivery must remain');
  assert.ok(helper.includes('cm_generated_password_ack'),
    'generated-password acknowledgement flow must remain intact');
}

function replaceOnce(source, before, after) {
  const index = source.indexOf(before);
  assert.ok(index >= 0, 'mutation source fragment not found: ' + before.slice(0, 70));
  return source.slice(0, index) + after + source.slice(index + before.length);
}

function updateCsp(html, update) {
  const tag = html.match(/<meta\b[^>]*http-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>/i);
  assert.ok(tag, 'CSP meta element not found for mutation test');
  const content = tag[0].match(/\bcontent\s*=\s*(["'])(.*?)\1/i);
  assert.ok(content, 'CSP content attribute not found for mutation test');
  const changedTag = tag[0].replace(content[0], 'content="' + update(content[2]) + '"');
  return html.replace(tag[0], changedTag);
}

function getExpectedAppPolicy() {
  const app = readPolicy(fs.readFileSync(path.join(CONTENTS, 'index.html'), 'utf8'), 'qwerty/index.html');
  requireDirective(app, 'qwerty/index.html', 'script-src', ["'self'", "'wasm-unsafe-eval'"]);
  requireDirective(app, 'qwerty/index.html', 'style-src', ["'self'", "'unsafe-inline'"]);
  requireDirective(app, 'qwerty/index.html', 'worker-src', ["'self'"]);
  requireDirective(app, 'qwerty/index.html', 'frame-src', ["'none'"]);

  const recovery = readPolicy(
    fs.readFileSync(path.join(CONTENTS, 'timelock-recover.html'), 'utf8'),
    'qwerty/timelock-recover.html'
  );
  requireDirective(recovery, 'qwerty/timelock-recover.html', 'script-src', ["'self'", "'wasm-unsafe-eval'"]);
  requireDirective(recovery, 'qwerty/timelock-recover.html', 'style-src', ["'self'", "'unsafe-inline'"]);
}

test('QWERTY app and recovery pages retain their expected CSP directives', () => {
  getExpectedAppPolicy();
});

// Current KeeWeb 1.18.9 bundle: 4 real inline scripts and 2 real inline
// styles, plus 2 style blocks embedded in HTML template strings. If an
// upstream bundle changes these counts, update build.txt and CSP hashes too.
test('KeeWeb SHA-512 CSP hashes exactly match inline and embedded style blocks', () => {
  const counts = checkKeeWebHashes(KEEWEB_HTML);
  assert.equal(counts.scripts, 4);
  assert.equal(counts.styles, 4);
});

test('KeeWeb CSP checker rejects altered, missing, extra and unsafe hash sources', () => {
  // The local guard comment is a stable mutation target within the pinned helper.
  const changedScript = replaceOnce(
    KEEWEB_HTML,
    'This guard is intentional; see keeweb/build.txt.',
    'This guard is intentional; see the KeeWeb build notes.'
  );
  assert.throws(() => checkKeeWebHashes(changedScript), /hash set does not exactly match/);

  const changedStyle = replaceOnce(KEEWEB_HTML, '.open__icon-more', '.open__icon-morex');
  assert.throws(() => checkKeeWebHashes(changedStyle), /hash set does not exactly match/);

  const withoutHash = updateCsp(KEEWEB_HTML, (policy) =>
    policy.replace(/(script-src\s+)'sha512-[A-Za-z0-9+/]+=+'\s*/, '$1'));
  assert.throws(() => checkKeeWebHashes(withoutHash), /hash set does not exactly match/);

  const extraHash = updateCsp(KEEWEB_HTML, (policy) =>
    policy.replace(/(style-src\s+[^;]+)/, '$1 ' + "'sha512-" + Buffer.alloc(64).toString('base64') + "'"));
  assert.throws(() => checkKeeWebHashes(extraHash), /hash set does not exactly match/);

  const unsafeInline = updateCsp(KEEWEB_HTML, (policy) =>
    policy.replace(/(script-src\s+[^;]+)/, "$1 'unsafe-inline'"));
  assert.throws(() => checkKeeWebHashes(unsafeInline), /must pin hashes/);
});

test('KeeWeb opener messages use guarded http(s) and a fixed target origin', () => {
  assertTransferGuards(KEEWEB_HTML);
});

test('KeeWeb transfer guard checker rejects weakened conditions and extra sends', () => {
  const strict = "if (window.opener && !window.opener.closed && /^https?:$/.test(window.location.protocol)) {";

  const noProtocol = replaceOnce(KEEWEB_HTML, strict,
    'if (window.opener && !window.opener.closed) {');
  assert.throws(() => assertTransferGuards(noProtocol), /exact opener\/http\(s\) guard/);

  const weakenedOperator = replaceOnce(KEEWEB_HTML,
    '!window.opener.closed && /^https?:$/.test(window.location.protocol)',
    '!window.opener.closed || /^https?:$/.test(window.location.protocol)');
  assert.throws(() => assertTransferGuards(weakenedOperator), /exact opener\/http\(s\) guard/);

  const noClosedCheck = replaceOnce(KEEWEB_HTML,
    'window.opener && !window.opener.closed && /^https?:$/.test(window.location.protocol)',
    'window.opener && /^https?:$/.test(window.location.protocol)');
  assert.throws(() => assertTransferGuards(noClosedCheck), /exact opener\/http\(s\) guard/);

  const wildcard = KEEWEB_HTML.replace(/window\.location\.origin/g, "'*'");
  assert.throws(() => assertTransferGuards(wildcard), /targetOrigin must be window\.location\.origin/);

  const helper = getHelperScript(KEEWEB_HTML);
  const withExtraSend = replaceOnce(KEEWEB_HTML, helper + '</script>',
    helper + "\nwindow.opener.postMessage({}, '*');</script>");
  assert.throws(() => assertTransferGuards(withExtraSend), /helper must contain only/);
});

test('Service Worker cache version is bumped for the KeeWeb transfer fix', () => {
  const match = SW_SOURCE.match(/const VERSION\s*=\s*['"]([^'"]+)['"]/);
  assert.ok(match, 'QWERTY Service Worker VERSION not found');
  assert.equal(match[1], 'cm-qwerty-v1.3.3-keeweb-generated-pw-http-guard');
  assert.ok(!SW_SOURCE.includes('cm-qwerty-v1.3.2-keeweb-1.18.9-fix'));
  assert.match(BUILD_INFO, /generated-password message to the opener is also posted\s+only on http\(s\)/);
});
