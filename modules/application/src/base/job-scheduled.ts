import type { Base } from "@4x-engine/core";

import type { DomainEventPublisher } from "../domain-event/domain-event-bus.js";
import type { JobScheduled } from "../domain-event/domain-events.js";

type JobMakes = JobScheduled["makes"];

/**
 * Publishes `job.scheduled` for each job whose end a command changed: it is new or moved in
 * `changed`, or gone from it, and so ended at `now`. `settled` is the base before the command,
 * settled to `now`, so a job that had ended by itself is in neither. Whatever changes a base's jobs
 * is seen here, without having to say so.
 */
export function publishJobsScheduled(
    domainEvents: DomainEventPublisher,
    settled: Base,
    changed: Base,
    now: Date
): void {
    const before = jobsOf(settled);
    const after = jobsOf(changed);

    for (const [jobId, { endsAt, makes }] of after) {
        if (before.get(jobId)?.endsAt.getTime() !== endsAt.getTime()) {
            domainEvents.publish("job.scheduled", { jobId, baseId: changed.id, makes, endsAt });
        }
    }
    for (const [jobId, { makes }] of before) {
        if (!after.has(jobId)) {
            domainEvents.publish("job.scheduled", {
                jobId,
                baseId: changed.id,
                makes,
                endsAt: now,
            });
        }
    }
}

/** The jobs of every queue of the base, by id. */
function jobsOf(base: Base): Map<string, { endsAt: Date; makes: JobMakes }> {
    const jobs: Array<{ id: string; endsAt: Date; makes: JobMakes }> = [
        ...base.buildQueue.map(({ id, endsAt, buildingId, slot, targetLevel }) => ({
            id,
            endsAt,
            makes: { kind: "build" as const, buildingId, slot, level: targetLevel },
        })),
        ...base.trainingQueue.map(({ id, endsAt, unitId, count }) => ({
            id,
            endsAt,
            makes: { kind: "training" as const, unitId, count },
        })),
        ...base.healQueue.map(({ id, endsAt, unitId, count }) => ({
            id,
            endsAt,
            makes: { kind: "heal" as const, unitId, count },
        })),
        ...base.researchQueue.map(({ id, endsAt, researchId, targetLevel }) => ({
            id,
            endsAt,
            makes: { kind: "research" as const, researchId, level: targetLevel },
        })),
    ];

    return new Map(jobs.map(({ id, ...job }) => [id, job]));
}
