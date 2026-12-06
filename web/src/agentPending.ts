/**
 * The hub answers 503 `agent upgrade pending` when a machine's agent is too old to apply an account's access rules
 * (docs/node-access.md). The machine is up, so the text must not read as offline.
 */
export const AGENT_UPGRADE_PENDING = "agent upgrade pending";
export const AGENT_UPGRADE_TEXT = "This machine's agent is being upgraded. Try again soon.";

/** Whether a failed call is the hub's "agent upgrade pending" answer. */
export const isAgentUpgradePending = (status: number, message: string | undefined): boolean => status === 503 && message === AGENT_UPGRADE_PENDING;

/** The text to show for a failed call: the calm upgrade text for the answer above, else the hub's own message. */
export const apiErrorText = (status: number, message: string): string => (isAgentUpgradePending(status, message) ? AGENT_UPGRADE_TEXT : message);
