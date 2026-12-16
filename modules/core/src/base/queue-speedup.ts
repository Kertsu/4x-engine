import type { ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { MS_PER_SECOND } from "../shared/time.js";
import type { Base, TimedJob } from "./base.js";

type QueueField = "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue";

export function speedUpQueuedJob<Field extends QueueField>(
    pack: ContentPack,
    base: Base,
    field: Field,
    index: number,
    job: NoInfer<Base[Field][number]>,
    seconds: number,
    now: Date
): Base {
    const jobs: Array<TimedJob> = base[field];
    const endsAt = new Date(
        Math.max(now.getTime(), job.endsAt.getTime() - seconds * MS_PER_SECOND)
    );

    return settle(pack, { ...base, [field]: jobs.with(index, { ...job, endsAt }) }, now);
}
