import { DomainError } from "@4x-engine/core";
import type { FastifyBaseLogger } from "fastify";

export type LoopOptions = {
    /** What the loop does, as its log lines name it: "maintenance". */
    name: string;
    intervalMs: number;
    /**
     * The signal of now, aborted while the loop must not work: for good, such as when the server
     * stops, or for a while (see WorkPause). A pass gets the one of its start, and starts no other
     * unit of work once it is aborted.
     */
    stopping: () => AbortSignal;
};

/** One round of a loop's work. It logs what it did itself; the loop logs only a failure. */
export type LoopPass = (stopping: AbortSignal) => Promise<void>;

/**
 * Runs `pass` every `intervalMs` until the returned function is called, which waits for a pass in
 * progress to end. While `stopping` gives an aborted signal, passes are skipped without a word.
 * Passes never overlap: one still running when the next is due takes its place, also one that a
 * pause has cut short. A pass that fails is logged as one line, and the next one runs as usual; one
 * that ends because the loop must stop is logged as that, with the reason when it isn't the
 * server's shutdown. The timer is unref'd, so it never holds the process open.
 *
 * Give its pass the `background` services, which share one database connection (see oneAtATime). A
 * loop of short steps that can't wait behind maintenance uses the prompt lane, as arrivals and push
 * notifications do (see "Connections" in docs/conventions.md).
 */
export function startLoop(
    log: FastifyBaseLogger,
    { name, intervalMs, stopping }: LoopOptions,
    pass: LoopPass
): () => Promise<void> {
    let running: Promise<void> | undefined;

    const runPass = async (signal: AbortSignal) => {
        try {
            await pass(signal);
        } catch (error) {
            // Its next unit of work may be refused for what stops the server by now.
            const reasons: Array<unknown> = [signal.reason, stopping().reason];
            if (signal.aborted && reasons.includes(error)) {
                log.info({ loop: name }, `${name} stopped ${stopReason(error)}`);
            } else {
                log.error({ err: error, loop: name }, `${name} failed`);
            }
        }
    };
    const timer = setInterval(() => {
        const signal = stopping();
        if (!signal.aborted) {
            running ??= runPass(signal).finally(() => (running = undefined));
        }
    }, intervalMs);
    timer.unref();

    return async () => {
        clearInterval(timer);
        await running;
    };
}

/** "for shutdown", or the code of whatever else stopped the loop. */
function stopReason(reason: unknown): string {
    if (reason instanceof DomainError && reason.code !== "SERVER_STOPPING") {
        return `(${reason.code})`;
    }

    return "for shutdown";
}
