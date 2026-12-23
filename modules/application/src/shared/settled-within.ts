/**
 * Waits for all promises, at most `limitMs` together, and gives what each came to by then:
 * undefined for one that hasn't. Throws the reason of `signal` as soon as that is aborted. None of
 * the promises may reject; those left behind go on.
 */
export async function settledWithin<T>(
    promises: ReadonlyArray<Promise<T>>,
    limitMs: number,
    signal?: AbortSignal
): Promise<Array<T | undefined>> {
    signal?.throwIfAborted();
    const settled = promises.map((): T | undefined => undefined);
    const all = Promise.all(
        promises.map(async (promise, index) => {
            settled[index] = await promise;
        })
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    let endWait: (() => void) | undefined;
    const waited = new Promise<void>((resolve) => {
        endWait = resolve;
        timer = setTimeout(resolve, limitMs);
        signal?.addEventListener("abort", endWait, { once: true });
    });
    try {
        await Promise.race([all, waited]);
    } finally {
        clearTimeout(timer);
        if (endWait) {
            signal?.removeEventListener("abort", endWait);
        }
    }
    signal?.throwIfAborted();

    return [...settled];
}
