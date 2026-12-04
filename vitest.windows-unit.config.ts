import { defineConfig } from 'vitest/config';
import { createUnitTestConfig } from './vitest.config';

// Only the Windows unit jobs opt into the reviewed file partitions.
export default defineConfig(({ mode }) => createUnitTestConfig(mode));
