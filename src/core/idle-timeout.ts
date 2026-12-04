/** Limits for security.sessionTimeout, the idle sign-out, in minutes. */
export const IDLE_TIMEOUT_MINUTES = { default: 15, min: 5, max: 240 } as const;
