import type { ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { MS_PER_SECOND } from "../shared/time.js";
import type { Colony, TimedJob } from "./colony.js";

type QueueField = "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue";

export function speedUpQueuedJob<Field extends QueueField>(
    pack: ContentPack,
    colony: Colony,
    field: Field,
    index: number,
    job: NoInfer<Colony[Field][number]>,
    seconds: number,
    now: Date
): Colony {
    const jobs: Array<TimedJob> = colony[field];
    const endsAt = new Date(
        Math.max(now.getTime(), job.endsAt.getTime() - seconds * MS_PER_SECOND)
    );

    return settle(pack, { ...colony, [field]: jobs.with(index, { ...job, endsAt }) }, now);
}
