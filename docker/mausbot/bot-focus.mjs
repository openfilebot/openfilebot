#!/usr/bin/env node
/** Entry point for bot-focus-core.mjs — run by supervisord, never imported. */
import { formatBotFocusHelp, inspectFleetPlan, main } from './bot-focus-core.mjs';

const args = process.argv.slice(2);
for (const arg of args) {
  if (arg !== '-h' && arg !== '--help' && arg !== '--dry-run' && arg !== '--check') {
    console.error(`bot-focus: unknown option "${arg}". Fix: run 'node /opt/agent/bot-focus.mjs --help' for usage.`);
    process.exit(2);
  }
}

if (args.includes('-h') || args.includes('--help')) {
  console.log(formatBotFocusHelp());
  process.exit(0);
}

if (args.includes('--dry-run') || args.includes('--check')) {
  try {
    const plan = inspectFleetPlan(process.env);
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
  } catch (e) {
    console.error('bot-focus: preflight failed:', e?.message || e);
    process.exit(1);
  }
}

main().catch(e => {
  console.log('bot-focus: fatal:', e?.message || e);
  process.exit(1);
});
