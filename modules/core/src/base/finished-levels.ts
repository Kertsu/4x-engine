import { withSlotLevel } from "../building/building-slots.js";
import { compareDates } from "../shared/time.js";
import type { Base, BuildJob, ResearchJob } from "./base.js";

/** What a finished build changes, and when. */
export type FinishingBuild = Pick<BuildJob, "buildingId" | "slot" | "targetLevel" | "endsAt">;
/** What a finished research changes, and when. */
export type FinishingResearch = Pick<ResearchJob, "researchId" | "targetLevel" | "endsAt">;

/** Levels as last saved, with the jobs that raise them, in queue order. */
export type RisingLevels = Pick<Base, "buildings" | "research"> & {
    buildQueue: ReadonlyArray<FinishingBuild>;
    researchQueue: ReadonlyArray<FinishingResearch>;
};

/** `buildings` with the slot `build` upgraded at the level it reached, and the others as they are. */
export function withFinishedBuild(
    buildings: Base["buildings"],
    { buildingId, slot, targetLevel }: FinishingBuild
): Base["buildings"] {
    return {
        ...buildings,
        [buildingId]: withSlotLevel(buildings[buildingId] ?? [], slot, targetLevel),
    };
}

/** `research` with the one the job raised at the level it reached, and the others as they are. */
export function withFinishedResearch(
    research: Base["research"],
    { researchId, targetLevel }: FinishingResearch
): Base["research"] {
    return { ...research, [researchId]: targetLevel };
}

/** The jobs of a queue that are done at `at`: one that ends then is. */
export function finishedJobs<Job extends { endsAt: Date }>(
    queue: ReadonlyArray<Job>,
    at: Date
): Array<Job> {
    return queue.filter((job) => job.endsAt <= at);
}

/**
 * The building and research levels at `at`, as a settle to it leaves them: only these two kinds of
 * job change them. So levels can be known without settling the base, and a settled base keeps its.
 */
export function levelsAt(base: RisingLevels, at: Date): Pick<Base, "buildings" | "research"> {
    const inOrder = <Job extends { endsAt: Date }>(queue: ReadonlyArray<Job>) =>
        finishedJobs(queue, at).toSorted((left, right) => compareDates(left.endsAt, right.endsAt));

    return {
        buildings: inOrder(base.buildQueue).reduce(withFinishedBuild, base.buildings),
        research: inOrder(base.researchQueue).reduce(withFinishedResearch, base.research),
    };
}
