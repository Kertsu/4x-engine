import { PgLiveRelay } from "@4x-engine/persistence";
import { onTestFinished, vi } from "vitest";

/**
 * How late the live tests get every message, to see that they wait for what they expect and not
 * for the next message: `LIVE_MESSAGES_LATE_MS=100 pnpm vitest run test/live-alliance.int.test.ts`.
 */
const LATE_MS = Number(process.env.LIVE_MESSAGES_LATE_MS ?? 0);

/** Private, but where a notification comes in: only after it is decided who has subscribed. */
const relay: { deliver: (payload: string) => void } = Object.getPrototypeOf(
    new PgLiveRelay("", { timeoutMs: 0, onProblem: () => {} })
);
const { deliver } = relay;

/**
 * Has every relay of this process, of servers and of tests, get its messages and its notices of
 * missed ones `LATE_MS` late, still in their order, as on a busy machine. For one test, which
 * calls it before it starts a server.
 */
export function delayLiveMessages() {
    if (LATE_MS === 0) {
        return;
    }

    vi.spyOn(relay, "deliver").mockImplementation(function (this: PgLiveRelay, payload) {
        setTimeout(() => deliver.call(this, payload), LATE_MS);
    });
    onTestFinished(() => vi.restoreAllMocks());
}
