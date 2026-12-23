import {
    ArrivalPending,
    endOf,
    type Clock,
    type Repositories,
    type UnitOfWork,
    type Work,
} from "@4x-engine/core";

import { ArrivalGuard, CatchUpNeeded } from "./arrival-guard.js";
import type { ArrivalKind } from "./arrival-kinds.js";
import { CATCH_UP_LIMIT, type ArrivalService } from "./arrival-service.js";

/** What catchingUp needs. */
export type CatchUpDependencies = {
    clock: Clock;
    kinds: ReadonlyArray<ArrivalKind>;
    /** Processes the arrivals, on a unit of work that isn't guarded itself. */
    arrivals: Pick<ArrivalService, "catchUp">;
};

/**
 * `unitOfWork`, such that no work it runs reads or saves a base past an arrival involving it that
 * is still on the list (decision 6 of the on-time arrivals). Each base the work loads is checked
 * against now, and each it saves against the time it is settled to (see ArrivalGuard). When one
 * isn't caught up, the work saves nothing; the arrivals are processed, each in a transaction of
 * its own, outside the work's locks and while it holds no connection, and the work runs again from
 * the start, as for RetryWork. So every service built on it catches its bases up, also the
 * listeners of its domain events, event freezes and maintenance.
 *
 * One call processes at most CATCH_UP_LIMIT arrivals, and starts the work at most that often.
 * Throws `ARRIVAL_PENDING` when that isn't enough, or an arrival can't be processed now (see
 * ArrivalService.catchUp); nothing of the work is saved then.
 */
export function catchingUp(
    unitOfWork: UnitOfWork,
    { clock, kinds, arrivals }: CatchUpDependencies
): UnitOfWork {
    const guarded = <T>(work: Work<T>): Work<T> => {
        return (repositories: Repositories) => {
            const guard = new ArrivalGuard(
                kinds,
                repositories,
                () => endOf(clock.now()),
                (base) => endOf(base.resourcesAt)
            );
            return work(guard.guard(repositories));
        };
    };

    async function attempt<T, Result>(
        start: (work: Work<T>) => Promise<Result>,
        work: Work<T>
    ): Promise<Result> {
        const budget = { left: CATCH_UP_LIMIT };
        for (let round = 1; ; round++) {
            try {
                return await start(guarded(work));
            } catch (error) {
                if (!(error instanceof CatchUpNeeded)) {
                    throw error;
                }
                try {
                    if (round >= CATCH_UP_LIMIT) {
                        throw new ArrivalPending(1);
                    }
                    await arrivals.catchUp([error.baseId], error.before, budget);
                } catch (pending) {
                    if (pending instanceof ArrivalPending) {
                        pending.baseId ??= error.baseId;
                    }
                    throw pending;
                }
            }
        }
    }

    return {
        run: (work) => attempt((each) => unitOfWork.run(each), work),
        runWithoutWorkLock: (work) => attempt((each) => unitOfWork.runWithoutWorkLock(each), work),
        runLong: (work) => attempt((each) => unitOfWork.runLong(each), work),
        runAlone: (work) => attempt((each) => unitOfWork.runAlone(each), work),
        tryAlone: (work) => attempt((each) => unitOfWork.tryAlone(each), work),
    };
}
