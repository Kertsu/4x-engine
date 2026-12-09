import type { Clock } from "@4x-engine/core";

/** The server's own clock; tests pass a fake one instead. */
export const systemClock: Clock = { now: () => new Date() };
