import { VENDORS, type Adapter, type Vendor } from '../core/types.js';
import { runAgy } from './agy.js';
import { runClaude } from './claude.js';
import { runCodex } from './codex.js';
import { runCli, type CliAdapterOptions } from './process.js';

export type { CliAdapterOptions } from './process.js';
const runners = { codex: runCodex, agy: runAgy, claude: runClaude };

export function listAdapters(): Vendor[] {
  return [...VENDORS];
}

export function createAdapter(vendor: Vendor, opts: CliAdapterOptions = {}): Adapter {
  return {
    vendor,
    capabilities: { observable: vendor === 'codex', askable: false, approvable: false, interruptible: true, resumable: true },
    async isAvailable() {
      const proc = await runCli(vendor, opts, ['--help']);
      return proc.exitCode === 0 && !proc.timedOut;
    },
    run(input) { return runners[vendor](input, opts); },
  };
}
