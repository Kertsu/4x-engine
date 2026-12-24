import type { UnitOfWork, Work } from "@4x-engine/core";

/**
 * `unitOfWork`, but each unit first asks `refusal`, once it has its connection, and throws the
 * error it gives instead of doing the work. So a request or a loop that was waiting when the server
 * stopped taking requests starts nothing after that. A unit that runs already finishes as usual.
 *
 * With `pauseSignal` (see WorkPause), a unit asked for before or during a pause is refused after it
 * too, with the reason of the pause: it may hold a time that was read before. So wrap the lane a
 * unit waits in, not what the lane runs, or the wait counts as before the unit was asked for.
 */
export function refuseWork(
    unitOfWork: UnitOfWork,
    refusal: () => Error | undefined,
    pauseSignal?: () => AbortSignal
): UnitOfWork {
    const unlessRefused = <T>(work: Work<T>): Work<T> => {
        const paused = pauseSignal?.();
        return async (repositories) => {
            const error = refusal() ?? (paused?.aborted ? paused.reason : undefined);
            if (error) {
                throw error;
            }

            return work(repositories);
        };
    };

    return {
        run: (work) => unitOfWork.run(unlessRefused(work)),
        runWithoutWorkLock: (work) => unitOfWork.runWithoutWorkLock(unlessRefused(work)),
        runLong: (work) => unitOfWork.runLong(unlessRefused(work)),
        runAlone: (work) => unitOfWork.runAlone(unlessRefused(work)),
        tryAlone: (work) => unitOfWork.tryAlone(unlessRefused(work)),
    };
}
