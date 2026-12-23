import type { UnitOfWork, Work } from "@4x-engine/core";

/** Starts each piece of work once the one queued before it has ended, failed or not. */
export type Queue = <T>(start: () => Promise<T>) => Promise<T>;

export function queue(): Queue {
    let last: Promise<unknown> = Promise.resolve();

    return <T>(start: () => Promise<T>) => {
        const next = last.then(start);
        last = next.catch(() => undefined);

        return next;
    };
}

/**
 * The server's background work: `unitOfWork`, but each unit waits until the one before it has
 * ended, whichever loop started it. So the loops that share it hold at most one database connection
 * together, and the rest of the pool is left for requests. Work that shares `inTurn` waits in the
 * same line.
 *
 * Never start a unit inside another here: it would wait for itself.
 */
export function oneAtATime(unitOfWork: UnitOfWork, inTurn = queue()): UnitOfWork {
    return {
        run: <T>(work: Work<T>) => inTurn(() => unitOfWork.run(work)),
        runWithoutWorkLock: <T>(work: Work<T>) => inTurn(() => unitOfWork.runWithoutWorkLock(work)),
        runLong: <T>(work: Work<T>) => inTurn(() => unitOfWork.runLong(work)),
        runAlone: <T>(work: Work<T>) => inTurn(() => unitOfWork.runAlone(work)),
        tryAlone: <T>(work: Work<T>) => inTurn(() => unitOfWork.tryAlone(work)),
    };
}
