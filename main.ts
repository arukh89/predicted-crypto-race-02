// Sandbox entrypoint (Node 22, standard library only, no network, no secrets).
// Copies PREDICTED.json from the repository root to /output/PREDICTED.json.
// The live Harborline Macro bot runs outside the sandbox: node/bot.mjs.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
