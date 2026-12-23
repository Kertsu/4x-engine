import { MS_PER_SECOND } from "@4x-engine/core";

const REQUEST_TIMEOUT_MS = 10 * MS_PER_SECOND;

/** A store answered with a status that isn't a success. */
export class StoreHttpError extends Error {
    constructor(
        operation: string,
        readonly status: number
    ) {
        super(`${operation} failed (HTTP ${status})`);
    }
}

/**
 * Sends a request to a store and returns the JSON of its answer. Throws `StoreHttpError` for
 * another status than success, and an error when the store can't be reached, takes longer than 10
 * seconds, redirects, or doesn't answer with JSON. Each names only `operation`: nothing of the
 * request, which holds a token, nor of the answer.
 */
export async function requestJson(
    url: URL | string,
    operation: string,
    init: RequestInit
): Promise<unknown> {
    const response = await fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => {
        throw new Error(`${operation} request failed`);
    });
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new StoreHttpError(operation, response.status);
    }
    try {
        return await response.json();
    } catch {
        throw new Error(`${operation} returned invalid JSON`);
    }
}
