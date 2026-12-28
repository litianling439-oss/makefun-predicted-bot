// Sandbox entrypoint (Node 22, standard library only, no network).
// The make.fun grader runs this file twice and expects a byte-identical
// /output/PREDICTED.json each time, so it does exactly one deterministic
// thing: copy the bind-by-receipt file from the repository root to /output.
// All live trading happens outside the sandbox in node/bot.mjs, which reads
// its predicted.gg API key from the environment and never from this repo.

import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Fail loudly in the sandbox rather than emit a malformed bind file: the
// receipt must at least parse and carry handle, order and receipt fields.
const source = join(botDir, 'PREDICTED.json');
const parsed = JSON.parse(readFileSync(source, 'utf8'));
for (const field of ['handle', 'order', 'receipt']) {
  if (!(field in parsed)) throw new Error(`PREDICTED.json is missing ${field}`);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log('PREDICTED.json copied to output');
