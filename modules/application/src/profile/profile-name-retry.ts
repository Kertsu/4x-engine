import {
    DomainError,
    FIRST_NAME_ATTEMPT,
    nextNameAttempt,
    profileNameCandidate,
    type ContentPack,
    type NameAttempt,
    type ProfileNameCandidate,
    type RandomSource,
} from "@4x-engine/core";

/** Picks the name of the current try from the name a base wants (see `profileNameCandidate`). */
export type PickProfileName = (name: string) => string;

/**
 * Runs each candidate in a fresh transaction; the name index decides whether it is available.
 * `write` names the base with `pick`, which returns the same name for the same wanted name
 * until a try ends in `NAME_TAKEN`, even when the name ends in random letters; the next try
 * starts after the attempt that name used. Throws `CONFLICT` from `pick` when no name is left.
 */
export async function withAvailableProfileName<Result>(
    rules: ContentPack["profile"],
    baseId: string,
    random: RandomSource,
    write: (pick: PickProfileName) => Promise<Result>
): Promise<Result> {
    for (let attempt: NameAttempt = FIRST_NAME_ATTEMPT; ;) {
        const picked = new Map<string, ProfileNameCandidate>();
        let used = attempt;
        const pick: PickProfileName = (name) => {
            let candidate = picked.get(name);
            if (!candidate) {
                candidate = profileNameCandidate(rules, { name, baseId, attempt, random });
                picked.set(name, candidate);
            }
            used = candidate.attempt;
            return candidate.name;
        };
        try {
            return await write(pick);
        } catch (error) {
            if (!(error instanceof DomainError) || error.code !== "NAME_TAKEN") {
                throw error;
            }
        }
        attempt = nextNameAttempt(used);
    }
}
