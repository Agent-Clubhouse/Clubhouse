/** Git/delete receipts describe the original attempt, never permission to repeat it. */
export const OPERATION_CAPABILITIES_PATH = '/api/v1/operations/capabilities';
export const OPERATION_RECEIPT_PATH = '/api/v1/operations/receipt';
export const OPERATION_RECEIPT_FIELD = '_operationReceipt';
export const OPERATION_REFUSAL_HEADER = 'x-clubhouse-operation-refusal';
export interface OperationReceiptClaim { version: 1; epoch: string; intentId: string }
export interface OperationReply { status: number; body: unknown; notDispatched?: boolean; refusalProof?: unknown }
export interface OperationReceiptWire extends OperationReceiptClaim {
  state: 'pending' | 'completed' | 'unknown';
  intentHash: string;
  response?: OperationReply;
}
export interface OperationOutcome {
  ok: false;
  message: string;
  operationReceipt: {
    id: string;
    host: string;
    state: 'not-sent' | 'pending' | 'unknown';
    lookup: 'available' | 'unavailable';
  };
}
export function isOperationOutcome(value: unknown): value is OperationOutcome {
  if (!value || typeof value !== 'object') return false;
  const ref = (value as OperationOutcome).operationReceipt;
  return (value as OperationOutcome).ok === false && typeof (value as OperationOutcome).message === 'string'
    && !!ref && typeof ref.id === 'string' && typeof ref.host === 'string'
    && ['not-sent', 'pending', 'unknown'].includes(ref.state)
    && ['available', 'unavailable'].includes(ref.lookup);
}
export function isOperationReceipt(value: unknown, claim: OperationReceiptClaim, intentHash: string): value is OperationReceiptWire {
  if (!value || typeof value !== 'object') return false;
  const receipt = value as OperationReceiptWire;
  return receipt.version === 1 && receipt.epoch === claim.epoch && receipt.intentId === claim.intentId
    && receipt.intentHash === intentHash && ['pending', 'completed', 'unknown'].includes(receipt.state)
    && (receipt.state !== 'completed' || (!!receipt.response && Number.isInteger(receipt.response.status)
      && receipt.response.status >= 200 && receipt.response.status <= 599 && 'body' in receipt.response));
}

/** A refusal proof names this exact attempt and intent. HTTP status alone is never proof. */
export function operationRefusalProof(value: unknown, claim: OperationReceiptClaim, intentHash: string): boolean {
  if (!value || typeof value !== 'object') return false;
  const proof = value as OperationReceiptClaim & { intentHash?: unknown; notDispatched?: unknown };
  return proof.version === 1 && proof.intentId === claim.intentId && proof.epoch === claim.epoch
    && proof.intentHash === intentHash && proof.notDispatched === true;
}
