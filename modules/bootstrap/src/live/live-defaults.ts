import { MS_PER_SECOND } from "@4x-engine/core";

/** Sockets one session may hold on one server unless configured: a phone and a browser tab. */
export const DEFAULT_LIVE_CONNECTIONS_PER_SESSION = 2;

/** How often every live socket is pinged unless configured. */
export const DEFAULT_LIVE_PING_INTERVAL_MS = 30 * MS_PER_SECOND;
