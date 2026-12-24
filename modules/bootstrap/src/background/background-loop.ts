import { DomainError } from "@4x-engine/core";
import type { FastifyBaseLogger } from "fastify";

export type LoopOptions = {
    /** What the loop does, as its log lines name it: "maintenance". */
    name: string;
    intervalMs: number;
    /**
     * Aborted when the loop must stop, such as when the server stops. A pass gets it, and starts no
     * other unit of work once it is aborted; and no pass starts after it.
     */
    stopping: AbortSignal;
};

/** One round of a loop's work. It logs what it did itself; the loop logs only a failure. */
export type LoopPass = (stopping: AbortSignal) => Promise<void>;

/**
 * Runs `pass` every `intervalMs` until `stopping` is aborted or the returned function is called,
 * which waits for a pass in progress to end. Passes never overlap: one still running when the next
 * is due takes its place. A pass that fails is logged as one line, and the next one runs as usual;
 * one that ends because the loop stops is logged as that, with the reason when it isn't the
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

    const runPass = async () => {
        try {
            await pass(stopping);
        } catch (error) {
            if (stopping.aborted && error === stopping.reason) {
                log.info({ loop: name }, `${name} stopped ${stopReason(error)}`);
            } else {
                log.error({ err: error, loop: name }, `${name} failed`);
            }
        }
    };
    const timer = setInterval(() => {
        running ??= runPass().finally(() => (running = undefined));
    }, intervalMs);
    timer.unref();
    stopping.addEventListener("abort", () => clearInterval(timer), { once: true });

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
