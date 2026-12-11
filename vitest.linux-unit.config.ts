import { defineConfig, mergeConfig } from 'vitest/config';
import config from './vitest.config';
import LinuxUnitSequencer from './scripts/ci/linux-unit-sequencer';

// Linux Validate only; Windows/macOS retain their existing shard assignments.
export default mergeConfig(config, defineConfig({
  test: { sequence: { sequencer: LinuxUnitSequencer } },
}));
