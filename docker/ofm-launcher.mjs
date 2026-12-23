#!/usr/bin/env node
/**
 * ofm-launcher.mjs — Container CLI & supervisord wrapper for optional Our Free
 * Model (`dsh-our-free-model`) standalone gateway enablement (`ENABLE_OFM=1`).
 *
 * Modes:
 *   1. `node /opt/agent/ofm-launcher.mjs --print-env`
 *      Used by container `entrypoint.sh` when `ENABLE_OFM=1`: pre-seeds
 *      `/data/ofm/settings.json` (`0600`, `distribution: "managed"`, loopback
 *      only) and outputs POSIX-safe `export KEY='...'` lines so `MODEL_BASE_URL`,
 *      `MODEL_ID`, and `MODEL_API_KEY` are populated without printing secrets
 *      to container logs.
 *
 *   2. `node /opt/agent/ofm-launcher.mjs --serve` (default under supervisord)
 *      When `ENABLE_OFM` is off, sleeps indefinitely at zero CPU/network cost
 *      so `supervisorctl status` reports `RUNNING` (keeping Observatory `/health`
 *      green). When `ENABLE_OFM=1` and `/opt/ofm/packages/standalone/cli.mjs`
 *      is installed (`ARG WITH_OFM=1`, default), spawns the loopback standalone
 *      gateway on `127.0.0.1:$OFM_PORT` (`18900`) and forwards signals cleanly.
 */
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  DEFAULT_OFM_CLI,
  ensureOfmSettings,
  isOfmEnabled,
  resolveOfmHome,
  resolveOfmModelEnv,
  resolveOfmPort,
} from './ofm-core.mjs';

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

const args = process.argv.slice(2);

if (args.includes('--print-env')) {
  const resolved = resolveOfmModelEnv(process.env);
  if (resolved.enabled) {
    for (const [key, val] of Object.entries(resolved.envPatch)) {
      if (typeof val === 'string' && val.length > 0) {
        process.stdout.write(`export ${key}=${shellSingleQuote(val)}\n`);
      }
    }
  }
  process.exit(0);
}

// `--serve` (default): supervised daemon mode.
if (!isOfmEnabled(process.env)) {
  // Dormant when ENABLE_OFM is unset/0: zero network, zero timers, clean SIGTERM exit.
  const idle = setInterval(() => {}, 24 * 60 * 60 * 1000);
  const stop = () => {
    clearInterval(idle);
    process.exit(0);
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
} else {
  const cliPath = String(process.env.OFM_CLI_PATH ?? '').trim() || DEFAULT_OFM_CLI;
  if (!existsSync(cliPath)) {
    process.stderr.write(
      `ofm-launcher: ENABLE_OFM=1 was requested, but ${cliPath} is not installed in this image (built with WITH_OFM=0).\n`,
    );
    process.exit(1);
  }

  const port = resolveOfmPort(process.env);
  const dataDir = resolveOfmHome(process.env);
  ensureOfmSettings(dataDir, { port, defaultModelId: process.env.OFM_MODEL_ID });

  const cliArgs = [cliPath, '--port', String(port), '--data-dir', dataDir, '--no-lan'];
  if (String(process.env.OFM_NO_REFRESH ?? '').trim() === '1') {
    cliArgs.push('--no-refresh');
  }

  const child = spawn(process.execPath, cliArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      OFM_HOME: dataDir,
    },
  });

  // Redact one-time management bootstrap tokens from container logs while keeping
  // operational status lines visible in /data/logs/ofm.log.
  child.stdout.on('data', chunk => {
    const redacted = chunk
      .toString('utf8')
      .replace(/(http:\/\/127\.0\.0\.1:\d+\/)#[^\r\n]*/g, '$1#<redacted-local-token>');
    process.stdout.write(redacted);
  });
  child.stderr.on('data', chunk => {
    process.stderr.write(chunk);
  });

  const forwardSignal = sig => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(sig);
    }
  };
  process.once('SIGTERM', () => forwardSignal('SIGTERM'));
  process.once('SIGINT', () => forwardSignal('SIGINT'));

  child.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}
