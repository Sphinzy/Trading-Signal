#!/usr/bin/env node
'use strict';

/**
 * Node 18+ compatible test runner (avoids Node 21+ quoted glob expansion
 * and Node 19.8+ `--test-concurrency` flags in `node --test`).
 * Runs each `*.test.js` file sequentially so SQLite/HTTP tests never contend.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function collect(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collect(full, out);
    else if (entry.isFile() && entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const roots = process.argv.slice(2);
const targets = roots.length ? roots : ['tests'];
const files = targets.flatMap((t) => {
  const full = path.resolve(t);
  return fs.existsSync(full) && fs.statSync(full).isFile() ? [full] : collect(full);
}).sort();

if (!files.length) {
  console.error('No test files found.');
  process.exit(1);
}

let failed = 0;
for (const file of files) {
  const rel = path.relative(process.cwd(), file);
  const res = spawnSync(process.execPath, ['--test', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`FAILED: ${rel} (exit ${res.status})`);
    failed++;
  }
}

console.log(`\nTest files: ${files.length}, Passed: ${files.length - failed}, Failed: ${failed}`);
process.exit(failed ? 1 : 0);
