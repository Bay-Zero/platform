export const defaults = {
  messageBytes: 1048576,
  pending: 64,
  queueBytes: 4194304,
  totalBytes: 33554432,
  timeoutMs: 15000,
  maxTimeoutMs: 60000,
  heartbeatMs: 15000,
  reconnectMs: 100,
  maxReconnectMs: 5000,
};
export type Limits = typeof defaults;
export function limits(options: Partial<Limits> = {}) {
  const l = { ...defaults, ...options };
  if (
    !Object.values(l).every((n) => Number.isSafeInteger(n) && n > 0) ||
    l.timeoutMs > l.maxTimeoutMs ||
    l.reconnectMs > l.maxReconnectMs
  )
    throw Error("Invalid RPC limits");
  return l;
}
