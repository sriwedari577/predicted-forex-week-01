// Sandbox entrypoint: copy the bind receipt file to the output directory.
// Live forex trading runs outside the sandbox (runner.mjs); no network here.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
