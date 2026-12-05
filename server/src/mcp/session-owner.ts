// HA item 3 defines the lease columns once in the store schema. Grant ID,
// expiry, owner pod UID and grant fingerprint must match docs/hub-ha.md.
export interface McpSessionDispatcher {
  /**
   * Send one MCP request to the verified pod UID on the fixed MCP port.
   * Authenticate both workloads and pass the bearer to the owner for validation.
   * Ignore the request authority. Follow zero redirects and make zero extra forwarding hops.
   * Return the MCP session-not-found response if the owner is unavailable.
   */
  dispatch(ownerPodUid: string, request: Request): Promise<Response>;
}
