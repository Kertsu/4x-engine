import type { NotificationSource } from "./notification-listeners.js";

/**
 * `job.done`: due when the job ends, with what it makes. The key is one per job, so a job that
 * ends sooner moves its push. The event says all of it, so the source reads nothing.
 */
export const jobDoneSource: NotificationSource<"job.scheduled"> = ({
    payload: { jobId, baseId, makes, endsAt },
}) => [{ schedule: { sourceKey: `job:${jobId}`, baseId, deliverAt: endsAt, data: { ...makes } } }];
