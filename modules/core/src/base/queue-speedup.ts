import type { ContentPack } from "../content/content-pack.js";
import { settle } from "../settle/settle.js";
import { MS_PER_SECOND } from "../shared/time.js";
import type { Base, QueuedJob } from "./base.js";

type QueueField = "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue";

/** Puts `job` in place of the one with its id, ending `seconds` sooner, then settles to `now`. */
export function speedUpQueuedJob<Field extends QueueField>(
    pack: ContentPack,
    base: Base,
    field: Field,
    job: NoInfer<Base[Field][number]>,
    seconds: number,
    now: Date
): Base {
    const jobs: Array<QueuedJob> = base[field];
    const endsAt = new Date(
        Math.max(now.getTime(), job.endsAt.getTime() - seconds * MS_PER_SECOND)
    );

    const queue = jobs.map((queued) => (queued.id === job.id ? { ...job, endsAt } : queued));

    return settle(pack, { ...base, [field]: queue }, now);
}
