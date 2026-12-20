import { executionPlanDigest, type ExecutionPlanDigest } from '../../../shared/managed-agents-types';
import { createHash } from 'crypto';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) => [key, canonical(record[key])]),
    );
  }
  return value;
}

/** A value's hash, whatever order its keys were written in. Array order counts. */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** Callers supply the complete admitted plan, including all inventory bytes/modes and host bindings. */
export function digestExecutionPlan(plan: unknown): ExecutionPlanDigest {
  return executionPlanDigest(canonicalHash({ domain: 'clubhouse.execution-plan', version: 1, plan }));
}
