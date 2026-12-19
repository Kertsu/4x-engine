import {
    DomainError,
    FIRST_NAME_ATTEMPT,
    nextNameAttempt,
    profileNameCandidates,
    type BaseRepository,
    type ContentPack,
    type NameAttempt,
    type ProfileNameCandidate,
    type RandomSource,
} from "@4x-engine/core";

/**
 * Candidates asked about in one query. A few hundred names cost the query little, and a
 * founding past thousands of taken numbers still needs only a few.
 */
export const NAME_LOOKUP_SIZE = 256;

/** Where a picked name must be free: the base's home world, and its bases in this transaction. */
export type NameWorld = { homeWorldId: string; bases: BaseRepository };

/** Picks the name of the current try from the name a base wants (see `profileNameCandidate`). */
export type PickProfileName = (name: string, world: NameWorld) => Promise<string>;

/**
 * Runs each try in a fresh transaction; the name index decides whether the name is available.
 * `write` names the base with `pick`, which first takes the lock of the wanted name, so
 * foundings and resets that want the same name take turns instead of all trying the same free
 * one. It then asks the database which candidates from the current attempt on are taken,
 * `NAME_LOOKUP_SIZE` at a time, and returns the first that isn't: the same name a try of
 * each candidate in turn would get. It returns the same name for the same wanted name until a
 * try ends in `NAME_TAKEN`, even when the name ends in random letters; the next try starts
 * after the attempt that name used. Throws `CONFLICT` from `pick` when no name is left.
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
        const pick: PickProfileName = async (name, { homeWorldId, bases }) => {
            await bases.lockName(homeWorldId, name);
            let candidate = picked.get(name);
            if (!candidate) {
                candidate = await firstFreeCandidate(rules, {
                    name,
                    baseId,
                    attempt,
                    random,
                    homeWorldId,
                    bases,
                });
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

/** The first candidate from `attempt` on that no other base of the world has now. */
async function firstFreeCandidate(
    rules: ContentPack["profile"],
    {
        name,
        baseId,
        attempt,
        random,
        homeWorldId,
        bases,
    }: { name: string; baseId: string; attempt: NameAttempt; random: RandomSource } & NameWorld
): Promise<ProfileNameCandidate> {
    for (let from = attempt; ;) {
        const candidates = profileNameCandidates(rules, {
            name,
            baseId,
            attempt: from,
            random,
            count: NAME_LOOKUP_SIZE,
        });
        const taken = await bases.takenNames({
            homeWorldId,
            names: candidates.map((candidate) => candidate.name),
            exceptBaseId: baseId,
        });
        const free = candidates.find((candidate) => !taken.has(candidate.name));
        if (free) {
            return free;
        }
        from = nextNameAttempt(candidates.at(-1)!.attempt);
    }
}
