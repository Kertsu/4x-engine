import type { FailureNote, NotedWork, NotingUnitOfWork, Work } from "@4x-engine/core";

import { Slots } from "../shared/slots.js";

/** Starts each piece of work when it is its turn. */
export type Queue = <T>(start: () => Promise<T>) => Promise<T>;

/**
 * Starts each piece of work once the one queued before it has ended, failed or not. Whatever else
 * takes the one slot of `slot` waits in the same line.
 */
export function queue(slot = new Slots(1)): Queue {
    return (start) => slot.run(undefined, start);
}

/** `unitOfWork`, but each unit starts when it is its turn in `inTurn`. */
export function takingTurns(unitOfWork: NotingUnitOfWork, inTurn: Queue): NotingUnitOfWork {
    return {
        run: <T>(work: Work<T>) => inTurn(() => unitOfWork.run(work)),
        runNoting: <T>(work: NotedWork<T>, note: FailureNote<T>) =>
            inTurn(() => unitOfWork.runNoting(work, note)),
        runWithoutWorkLock: <T>(work: Work<T>) => inTurn(() => unitOfWork.runWithoutWorkLock(work)),
        runLong: <T>(work: Work<T>) => inTurn(() => unitOfWork.runLong(work)),
        runAlone: <T>(work: Work<T>) => inTurn(() => unitOfWork.runAlone(work)),
        tryAlone: <T>(work: Work<T>) => inTurn(() => unitOfWork.tryAlone(work)),
    };
}

/**
 * The server's background work: `unitOfWork`, but each unit waits until the one before it has
 * ended, whichever loop started it. So the loops that share it hold at most one database connection
 * together, and the rest of the pool is left for requests.
 *
 * Never start a unit inside another here: it would wait for itself.
 */
export function oneAtATime(unitOfWork: NotingUnitOfWork, slot?: Slots): NotingUnitOfWork {
    return takingTurns(unitOfWork, queue(slot));
}
