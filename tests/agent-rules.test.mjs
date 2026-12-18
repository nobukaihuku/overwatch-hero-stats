import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const AGENTS_MD_MAX_BYTES = 20_000;

test('AGENTS.md stays within 20,000 bytes (below Antigravity 24,000B truncation limit)', () => {
  const size = statSync(resolve(ROOT, 'AGENTS.md')).size;
  assert.ok(
    size <= AGENTS_MD_MAX_BYTES,
    `AGENTS.md is ${size} bytes (max ${AGENTS_MD_MAX_BYTES} bytes)`
  );
});

test('CLAUDE.md delegates to AGENTS.md as the single source of truth', () => {
  const firstLine = readFileSync(resolve(ROOT, 'CLAUDE.md'), 'utf8').split(/\r?\n/)[0].trim();
  assert.equal(firstLine, '@AGENTS.md');
});
