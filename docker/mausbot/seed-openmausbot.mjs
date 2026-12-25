#!/usr/bin/env node
/** Entry point for seed-openmausbot-core.mjs — run by entrypoint.sh, never imported. */
import { seedOpenMausBotConfig, writeModelEnv } from './seed-openmausbot-core.mjs';

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log([
    'seed-openmausbot — First-boot seeder & idempotent fleet reconciler for OpenMausBot config.json',
    '',
    'Usage:',
    '  node /opt/agent/seed-openmausbot.mjs [--reconcile-fleet] [OMB_DATA_DIR]',
    '  node /opt/agent/seed-openmausbot.mjs --write-model-env [path]',
    '  node /opt/agent/seed-openmausbot.mjs --help',
    '',
    'Options:',
    '  --reconcile-fleet       Add missing dsh-<domain> instances and haven-player MCP without clobbering edits',
    '  --write-model-env [out] Persist MODEL_* / ENABLE_OFM / DEEPSEEK_API_KEY into 0600 shell file (default: /data/keys/model.env)',
    '  -h, --help              Show this help message and exit',
  ].join('\n'));
  process.exit(0);
}

const mode = args[0];
if (mode === '--write-model-env') {
  const target = args[1] || '/data/keys/model.env';
  writeModelEnv(target, process.env);
} else {
  const reconcileFleet = args.includes('--reconcile-fleet');
  const positional = args.find((a) => !a.startsWith('--'));
  const dataDir = positional || process.env.OMB_DATA_DIR || '/data/openmausbot';
  const res = seedOpenMausBotConfig(dataDir, process.env, { reconcileFleet });
  console.log(JSON.stringify(res));
}
