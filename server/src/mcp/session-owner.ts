/** A live row in the shared `mcp_owners` table. */
export interface McpOwnerLease {
  readonly sessionId: string;
  readonly grantId: string;
  readonly grantFingerprint: string;
  readonly ownerPodUid: string;
  readonly expiresAtMs: bigint;
}

export interface McpOwnerLeases {
  /** Atomically insert the session and reserve capacity within both limits. Use database time for expiry and capacity checks. */
  reserve(
    session: Omit<McpOwnerLease, "expiresAtMs">,
    ttlMs: number,
    limits: { perGrant: number; total: number },
  ): Promise<McpOwnerLease | undefined>;
  /** Read the session from the writable primary. Return undefined for an absent or expired row. */
  lookup(sessionId: string): Promise<McpOwnerLease | undefined>;
  /** Extend a live lease only if the stored row still matches the supplied lease. */
  renew(lease: McpOwnerLease, ttlMs: number): Promise<McpOwnerLease | undefined>;
  /** Delete the row only if it still matches the supplied lease. */
  release(lease: McpOwnerLease): Promise<void>;
  /** Delete the pod's leases after it stops accepting sessions. */
  releaseOwner(ownerPodUid: string): Promise<void>;
}

export interface McpSessionDispatcher {
  /**
   * Send one MCP request to the verified pod UID on the fixed MCP port.
   * Authenticate both workloads and pass the bearer to the owner for validation.
   * Ignore the request authority. Follow zero redirects and make zero extra forwarding hops.
   * Return the MCP session-not-found response if the owner is unavailable.
   */
  dispatch(lease: McpOwnerLease, request: Request): Promise<Response>;
}
