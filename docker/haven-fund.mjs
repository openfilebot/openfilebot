#!/usr/bin/env node
/**
 * haven-fund.mjs — Operator CLI for inspecting and dispersing funds from the
 * Index-0 Treasury Inbox wallet (`/data/keys/evm-treasury.key`) to every
 * isolated domain specialist wallet (`/data/keys/evm-<domain>.address`).
 *
 * Commands:
 *   haven-fund addresses [--keys-dir /data/keys]
 *   haven-fund status    [--keys-dir /data/keys] [--chain <slug>]
 *   haven-fund disperse  [--keys-dir /data/keys] [--chain <slug>] [--reserve-gas 0.002] [--dry-run]
 *   haven-fund --help
 *
 * Security invariant:
 *   - Reads `evm-treasury.key` only when signing `disperse` transactions.
 *   - NEVER prints private keys or mnemonics.
 *   - Testnet chains only (Sepolia, Base Sepolia, Filecoin Calibration).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FUND_CHAINS = Object.freeze({
  sepolia: Object.freeze({
    slug: 'sepolia',
    chainId: 11155111,
    name: 'Ethereum Sepolia',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    defaultGasReserve: '0.002',
    rpcUrls: [
      'https://ethereum-sepolia-rpc.publicnode.com',
      'https://sepolia.drpc.org',
    ],
    tokens: [
      { symbol: 'USDC', address: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', decimals: 6 },
    ],
  }),
  'base-sepolia': Object.freeze({
    slug: 'base-sepolia',
    chainId: 84532,
    name: 'Base Sepolia',
    nativeSymbol: 'ETH',
    nativeDecimals: 18,
    defaultGasReserve: '0.001',
    rpcUrls: ['https://sepolia.base.org'],
    tokens: [],
  }),
  'filecoin-calibration': Object.freeze({
    slug: 'filecoin-calibration',
    chainId: 314159,
    name: 'Filecoin Calibration',
    nativeSymbol: 'tFIL',
    nativeDecimals: 18,
    defaultGasReserve: '0.05',
    rpcUrls: ['https://api.calibration.node.glif.io/rpc/v1'],
    tokens: [
      { symbol: 'USDFC', address: '0xb3042734b608a1B16e9e86B374A3f3e389B4cDf0', decimals: 18 },
    ],
  }),
});

const ERC20_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'transfer',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
];

export function formatHavenFundHelp() {
  const chains = Object.keys(FUND_CHAINS).join(', ');
  return [
    'haven-fund — Inspect & disperse testnet funds from Treasury Inbox (index 0) to specialist wallets',
    '',
    'Usage:',
    '  haven-fund addresses [--keys-dir <dir>]',
    '  haven-fund status    [--keys-dir <dir>] [--chain <slug>]',
    '  haven-fund disperse  [--keys-dir <dir>] [--chain <slug>] [--reserve-gas <amount>] [--dry-run]',
    '  haven-fund --help',
    '',
    'Commands:',
    '  addresses    Print public Treasury Inbox, ICP principal, and specialist addresses (default)',
    '  status       Query on-chain native & ERC-20 testnet balances across treasury + specialist wallets',
    '  disperse     Split treasury token + native balances evenly to every specialist wallet',
    '',
    'Options:',
    '  --keys-dir <dir>       Wallet directory (default: $HAVEN_KEYS_DIR or /data/keys)',
    `  --chain <slug>         Limit to one testnet chain (${chains})`,
    '  --reserve-gas <amount> Native gas held back in Treasury Inbox before splitting (e.g. 0.002)',
    '  --dry-run              Preview disperse splits without signing or broadcasting transactions',
    '  -h, --help             Show this help message and exit',
    '',
    'Examples:',
    '  haven-fund addresses',
    '  haven-fund status --chain filecoin-calibration',
    '  haven-fund disperse --chain sepolia --dry-run',
    '',
    'Security: Reads evm-treasury.key only when signing disperse; never prints private keys or mnemonics.',
  ].join('\n');
}

export function parseHavenFundArgs(argv = [], env = process.env) {
  let cmd = '';
  let keysDir = env.HAVEN_KEYS_DIR || '/data/keys';
  let chainFilter = '';
  let reserveGas = '';
  let dryRun = false;
  let help = false;

  const takeValue = (flag, idx) => {
    const val = argv[idx + 1];
    if (!val || val.startsWith('-')) {
      throw new Error(`Option "${flag}" requires a value. Fix: run 'haven-fund --help' for examples.`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help' || (i === 0 && arg === 'help')) {
      help = true;
    } else if (arg === '--keys-dir') {
      keysDir = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--keys-dir=')) {
      keysDir = arg.slice('--keys-dir='.length);
      if (!keysDir) throw new Error('Option "--keys-dir=" requires a non-empty path.');
    } else if (arg === '--chain') {
      chainFilter = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--chain=')) {
      chainFilter = arg.slice('--chain='.length);
      if (!chainFilter) throw new Error(`Option "--chain=" requires a chain slug (${Object.keys(FUND_CHAINS).join(', ')}).`);
    } else if (arg === '--reserve-gas') {
      reserveGas = takeValue(arg, i);
      i += 1;
    } else if (arg.startsWith('--reserve-gas=')) {
      reserveGas = arg.slice('--reserve-gas='.length);
      if (!reserveGas) throw new Error('Option "--reserve-gas=" requires a decimal amount (e.g. 0.002).');
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Fix: run 'haven-fund --help' to see supported flags.`);
    } else if (!cmd) {
      cmd = arg;
    } else {
      throw new Error(`Unexpected argument "${arg}". Fix: usage is 'haven-fund <addresses|status|disperse> [options]'.`);
    }
  }

  return {
    cmd: cmd || 'addresses',
    keysDir,
    chainFilter,
    reserveGas,
    dryRun,
    help,
  };
}

/**
 * Load public fleet wallet directory from `<keysDir>/fleet-wallets.json`.
 */
export function loadFleetDirectory(keysDir = '/data/keys') {
  const manifestPath = join(keysDir, 'fleet-wallets.json');
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Fleet wallet manifest not found at ${manifestPath}. `
      + 'Fix: wait for first boot to finish, pass --keys-dir <dir> (or set HAVEN_KEYS_DIR), '
      + 'or instantiate fleet wallets with: node /opt/agent/keys.mjs --no-xmtp --domains music,movies,tv,games,stepmania <dir>',
    );
  }
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const domains = Object.values(parsed.domains ?? {}).map((entry) => ({
    domain: String(entry.domain),
    address: String(entry.address),
    hdIndex: Number(entry.hdIndex ?? 0),
  }));
  return {
    treasuryAddress: String(parsed.treasuryAddress),
    icpPrincipal: String(parsed.icpPrincipal ?? ''),
    domains,
  };
}

/**
 * Pure split calculation: divides `totalBalance` evenly across `recipientCount`
 * domain wallets after holding back `reserveAmount` in the Treasury Inbox.
 */
export function computeEvenSplit(totalBalance, recipientCount, reserveAmount = 0n) {
  if (recipientCount <= 0) return { perRecipient: 0n, totalDispersed: 0n, remainder: totalBalance };
  const distributable = totalBalance > reserveAmount ? totalBalance - reserveAmount : 0n;
  const count = BigInt(recipientCount);
  const perRecipient = distributable / count;
  const totalDispersed = perRecipient * count;
  return {
    perRecipient,
    totalDispersed,
    remainder: totalBalance - totalDispersed,
  };
}

export function parseUnitsDecimal(human, decimals = 18) {
  const clean = String(human ?? '0').trim();
  if (!/^\d+(?:\.\d+)?$/.test(clean)) {
    throw new Error(`Invalid decimal quantity "${human}". Fix: pass a non-negative decimal number such as 0.002.`);
  }
  const [whole, frac = ''] = clean.split('.');
  const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(padded || '0');
}

export function formatUnitsDecimal(raw, decimals = 18) {
  const val = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = val / base;
  const frac = (val % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac.slice(0, 6)}` : `${whole}`;
}

async function makeViemClients(chainSpec, treasuryPrivKey = null) {
  const { createPublicClient, createWalletClient, defineChain, fallback, http } = await import('viem');
  const { privateKeyToAccount } = await import('viem/accounts');
  const viemChain = defineChain({
    id: chainSpec.chainId,
    name: chainSpec.name,
    nativeCurrency: {
      name: chainSpec.nativeSymbol,
      symbol: chainSpec.nativeSymbol,
      decimals: chainSpec.nativeDecimals,
    },
    rpcUrls: {
      default: { http: chainSpec.rpcUrls },
    },
  });
  const transport = fallback(chainSpec.rpcUrls.map((u) => http(u, { timeout: 10_000 })));
  const publicClient = createPublicClient({ chain: viemChain, transport });
  const account = treasuryPrivKey ? privateKeyToAccount(treasuryPrivKey) : null;
  const walletClient = account ? createWalletClient({ account, chain: viemChain, transport }) : null;
  return { publicClient, walletClient, account };
}

async function cmdAddresses(keysDir) {
  const fleet = loadFleetDirectory(keysDir);
  console.log('Haven Multi-Domain Wallet Directory');
  console.log('===================================');
  console.log(`Treasury Inbox (index 0): ${fleet.treasuryAddress}`);
  if (fleet.icpPrincipal) console.log(`ICP Principal:            ${fleet.icpPrincipal}`);
  console.log('\nDomain Specialist Wallets:');
  for (const d of fleet.domains) {
    console.log(`  - ${d.domain.padEnd(11)} (index ${d.hdIndex}): ${d.address}`);
  }
  console.log('\nNext steps (testnet only):');
  console.log('  1. Send Sepolia ETH/USDC or Filecoin Calibration tFIL/USDFC to the Treasury Inbox above.');
  console.log('  2. Check balances:   haven-fund status');
  console.log('  3. Preview fan-out:  haven-fund disperse --dry-run');
}

async function cmdStatus(keysDir, chainFilter) {
  const fleet = loadFleetDirectory(keysDir);
  const chains = chainFilter ? [FUND_CHAINS[chainFilter]].filter(Boolean) : Object.values(FUND_CHAINS);
  if (chains.length === 0) {
    throw new Error(`Unknown chain "${chainFilter}". Fix: pass --chain with one of: ${Object.keys(FUND_CHAINS).join(', ')}`);
  }
  const rows = [
    { role: 'treasury', address: fleet.treasuryAddress },
    ...fleet.domains.map((d) => ({ role: d.domain, address: d.address })),
  ];

  for (const chain of chains) {
    console.log(`\n[${chain.name} (${chain.slug}, chainId ${chain.chainId})]`);
    const { publicClient } = await makeViemClients(chain);
    for (const row of rows) {
      const parts = [];
      try {
        const bal = await publicClient.getBalance({ address: row.address });
        parts.push(`${formatUnitsDecimal(bal, chain.nativeDecimals)} ${chain.nativeSymbol}`);
      } catch (e) {
        parts.push(`${chain.nativeSymbol}=<rpc-err: ${e.message.slice(0, 40)}>`);
      }
      for (const tok of chain.tokens) {
        try {
          const tbal = await publicClient.readContract({
            address: tok.address,
            abi: ERC20_ABI,
            functionName: 'balanceOf',
            args: [row.address],
          });
          parts.push(`${formatUnitsDecimal(tbal, tok.decimals)} ${tok.symbol}`);
        } catch {
          parts.push(`${tok.symbol}=<err>`);
        }
      }
      console.log(`  ${row.role.padEnd(11)} ${row.address} -> ${parts.join(', ')}`);
    }
  }
}

async function cmdDisperse(keysDir, chainFilter, reserveOverride, dryRun) {
  const fleet = loadFleetDirectory(keysDir);
  if (fleet.domains.length === 0) {
    console.log('No domain wallets registered; nothing to disperse.');
    return;
  }
  const treasuryKeyPath = join(keysDir, 'evm-treasury.key');
  if (!existsSync(treasuryKeyPath)) {
    throw new Error(
      `Treasury private key missing at ${treasuryKeyPath}. `
      + 'Fix: pass --keys-dir <dir> pointing to the container /data/keys directory, or run inside the container: docker exec <container> haven-fund disperse --dry-run',
    );
  }
  const treasuryPrivKey = readFileSync(treasuryKeyPath, 'utf8').trim();
  const chains = chainFilter ? [FUND_CHAINS[chainFilter]].filter(Boolean) : Object.values(FUND_CHAINS);
  if (chains.length === 0) {
    throw new Error(`Unknown chain "${chainFilter}". Fix: pass --chain with one of: ${Object.keys(FUND_CHAINS).join(', ')}`);
  }

  for (const chain of chains) {
    console.log(`\n[${chain.name} (${chain.slug})]${dryRun ? ' (DRY RUN)' : ''}`);
    const { publicClient, walletClient, account } = await makeViemClients(chain, treasuryPrivKey);
    const nativeBal = await publicClient.getBalance({ address: account.address });
    const reserveWei = parseUnitsDecimal(reserveOverride || chain.defaultGasReserve, chain.nativeDecimals);

    // 1. Disperse ERC-20 tokens first (uses gas from treasury native balance).
    for (const tok of chain.tokens) {
      const tokBal = await publicClient.readContract({
        address: tok.address,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [account.address],
      });
      const { perRecipient } = computeEvenSplit(tokBal, fleet.domains.length, 0n);
      if (perRecipient === 0n) {
        console.log(`  ${tok.symbol}: 0 balance in treasury — skipping`);
        continue;
      }
      console.log(`  ${tok.symbol}: dispersing ${formatUnitsDecimal(perRecipient, tok.decimals)} ${tok.symbol} to each of ${fleet.domains.length} domains`);
      if (!dryRun) {
        for (const d of fleet.domains) {
          const hash = await walletClient.writeContract({
            address: tok.address,
            abi: ERC20_ABI,
            functionName: 'transfer',
            args: [d.address, perRecipient],
          });
          await publicClient.waitForTransactionReceipt({ hash });
          console.log(`    -> ${d.domain} (${d.address}): tx ${hash}`);
        }
      }
    }

    // 2. Re-read native balance after ERC-20 transfers and disperse native gas.
    const postTokenNative = dryRun ? nativeBal : await publicClient.getBalance({ address: account.address });
    const { perRecipient: nativePerDomain } = computeEvenSplit(postTokenNative, fleet.domains.length, reserveWei);
    if (nativePerDomain === 0n) {
      console.log(`  ${chain.nativeSymbol}: treasury balance ${formatUnitsDecimal(postTokenNative, chain.nativeDecimals)} <= gas reserve ${formatUnitsDecimal(reserveWei, chain.nativeDecimals)} — skipping`);
      continue;
    }
    console.log(`  ${chain.nativeSymbol}: dispersing ${formatUnitsDecimal(nativePerDomain, chain.nativeDecimals)} ${chain.nativeSymbol} to each of ${fleet.domains.length} domains (reserve ${formatUnitsDecimal(reserveWei, chain.nativeDecimals)})`);
    if (!dryRun) {
      for (const d of fleet.domains) {
        const hash = await walletClient.sendTransaction({
          to: d.address,
          value: nativePerDomain,
        });
        await publicClient.waitForTransactionReceipt({ hash });
        console.log(`    -> ${d.domain} (${d.address}): tx ${hash}`);
      }
    }
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseHavenFundArgs(argv, process.env);
  } catch (err) {
    console.error(`haven-fund: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(formatHavenFundHelp());
    return;
  }

  if (opts.cmd === 'addresses') {
    await cmdAddresses(opts.keysDir);
  } else if (opts.cmd === 'status') {
    await cmdStatus(opts.keysDir, opts.chainFilter);
  } else if (opts.cmd === 'disperse') {
    await cmdDisperse(opts.keysDir, opts.chainFilter, opts.reserveGas, opts.dryRun);
  } else {
    console.error(`haven-fund: unknown command "${opts.cmd}".`);
    console.error('usage: haven-fund <addresses|status|disperse> [--keys-dir /data/keys] [--chain sepolia|base-sepolia|filecoin-calibration] [--reserve-gas 0.002] [--dry-run]');
    console.error("Run 'haven-fund --help' for details.");
    process.exit(2);
  }
}

const invokedAsMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsMain) {
  runCli().catch((err) => {
    console.error(`haven-fund: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
