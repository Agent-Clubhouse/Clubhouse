import { vi } from 'vitest';
import { resolveOrchestrator } from '../agent-system';

// These suites supply a provider catalog through their agent-system mock.
// Direct readers of the registry need the same catalog and the real agent map.
vi.mock('../agent-registry', async original => ({
  ...await original<typeof import('../agent-registry')>(),
  resolveOrchestrator,
}));
