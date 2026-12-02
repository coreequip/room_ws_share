import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shortCommit, loadVersion } from '../js/version.js';

// version.json is rendered by the GitHub Pages build, which fills in the
// commit it deploys. Served raw (local dev) it still holds the Liquid tag.
test('shortCommit keeps the first 8 characters of a full commit hash', () => {
  assert.equal(shortCommit('2220571abcdef0123456789abcdef0123456789a'), '2220571a');
});

test('shortCommit reports dev for anything that is not a commit hash', () => {
  assert.equal(shortCommit('{{ site.github.build_revision }}'), 'dev');
  assert.equal(shortCommit(''), 'dev');
  assert.equal(shortCommit(undefined), 'dev');
});

test('loadVersion reads the commit from version.json without the browser cache', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: true, text: async () => '{"commit": "2220571abcdef0123456789abcdef0123456789a"}' };
  };

  assert.equal(await loadVersion(fetchImpl), '2220571a');
  assert.equal(calls[0].options.cache, 'no-store');
});

test('loadVersion reports dev for an unrendered version.json', async () => {
  const raw = '---\nlayout: null\n---\n{"commit": "{{ site.github.build_revision }}"}\n';
  assert.equal(await loadVersion(async () => ({ ok: true, text: async () => raw })), 'dev');
});

test('loadVersion falls back to unknown when version.json cannot be read', async () => {
  assert.equal(await loadVersion(async () => { throw new Error('offline'); }), 'unknown');
  assert.equal(await loadVersion(async () => ({ ok: false })), 'unknown');
});
