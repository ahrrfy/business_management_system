export async function requestWorkOrderDesignApproval(
  _input: Record<string, unknown>,
  _actor?: unknown,
) {
  return { approval: { id: 1, status: "PENDING" as const }, idempotentReplay: false };
}

export async function decideWorkOrderDesignApproval(
  _input: Record<string, unknown>,
  _actor?: unknown,
) {
  return { approval: { id: 1, status: "APPROVED" as const }, idempotentReplay: false };
}
