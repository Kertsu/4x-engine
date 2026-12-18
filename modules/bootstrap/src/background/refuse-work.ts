import type { UnitOfWork, Work } from "@4x-engine/core";

/**
 * `unitOfWork`, but each unit first asks `refusal`, once it has its connection, and throws the
 * error it gives instead of doing the work. So a request or a loop that was waiting when the server
 * stopped taking requests starts nothing after that. A unit that runs already finishes as usual.
 */
export function refuseWork(unitOfWork: UnitOfWork, refusal: () => Error | undefined): UnitOfWork {
    const unlessRefused =
        <T>(work: Work<T>): Work<T> =>
        async (repositories) => {
            const error = refusal();
            if (error) {
                throw error;
            }

            return work(repositories);
        };

    return {
        run: (work) => unitOfWork.run(unlessRefused(work)),
        runWithoutWorkLock: (work) => unitOfWork.runWithoutWorkLock(unlessRefused(work)),
        runLong: (work) => unitOfWork.runLong(unlessRefused(work)),
        runAlone: (work) => unitOfWork.runAlone(unlessRefused(work)),
        tryAlone: (work) => unitOfWork.tryAlone(unlessRefused(work)),
    };
}
