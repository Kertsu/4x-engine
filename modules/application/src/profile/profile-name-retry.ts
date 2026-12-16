import { DomainError, profileNameCandidate, type ContentPack } from "@4x-engine/core";

/** Picks the name of the current try from the name a base wants (see `profileNameCandidate`). */
export type PickProfileName = (name: string) => string;

/**
 * Runs each candidate in a fresh transaction; the name index decides whether it is available.
 * `write` names the base with `pick`, which returns the same name until a try ends in
 * `NAME_TAKEN`; the next try starts after the attempt that name used. Throws `CONFLICT` from
 * `pick` when no name is left.
 */
export async function withAvailableProfileName<Result>(
    rules: ContentPack["profile"],
    baseId: string,
    write: (pick: PickProfileName) => Promise<Result>
): Promise<Result> {
    for (let attempt = 1; ;) {
        let usedAttempt = attempt;
        const pick: PickProfileName = (name) => {
            const candidate = profileNameCandidate(rules, { name, baseId, attempt });
            usedAttempt = candidate.attempt;
            return candidate.name;
        };
        try {
            return await write(pick);
        } catch (error) {
            if (!(error instanceof DomainError) || error.code !== "NAME_TAKEN") {
                throw error;
            }
        }
        attempt = usedAttempt + 1;
    }
}
