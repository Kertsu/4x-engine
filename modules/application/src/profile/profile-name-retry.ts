import { DomainError } from "@4x-engine/core";

/** Runs each candidate in a fresh transaction; the name index decides whether it is available. */
export async function withAvailableProfileName<Result>(
    write: (attempt: number) => Promise<Result>
): Promise<Result> {
    for (let attempt = 1; ; attempt += 1) {
        try {
            return await write(attempt);
        } catch (error) {
            if (!(error instanceof DomainError) || error.code !== "NAME_TAKEN") {
                throw error;
            }
        }
    }
}
