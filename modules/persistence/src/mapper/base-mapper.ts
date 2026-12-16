import type { Base, IncomingAttack, March, Report } from "@4x-engine/core";

import type * as schema from "../schema.js";

export type BaseRow = typeof schema.bases.$inferSelect;
export type JobRow = typeof schema.queueJobs.$inferSelect;
export type MarchRow = typeof schema.marches.$inferSelect;
export type ReportRow = typeof schema.reports.$inferSelect;
export type AttackRow = typeof schema.baseAttacks.$inferSelect;

/** Parts of a base stored in their own tables. */
export type BaseChildren =
    | "marches"
    | "reinforcements"
    | "reports"
    | "buildQueue"
    | "trainingQueue"
    | "healQueue"
    | "researchQueue"
    | "incoming"
    | "events"
    | "questProgress"
    | "memberships"
    | "groups";

export type BaseQueues = Pick<Base, "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue">;

type QueueKind = JobRow["kind"];

type Timed = { startedAt: Date; endsAt: Date };

/** A job as a queue_jobs row stores it: its target id and its level or count. */
type StoredJob = Timed & Pick<JobRow, "target" | "amount"> & { buildHelp?: JobRow["buildHelp"] };

const timesOf = (job: Timed): Timed => ({ startedAt: job.startedAt, endsAt: job.endsAt });

export function toBaseRow(base: Base): BaseRow {
    return {
        id: base.id,
        accountId: base.accountId,
        name: base.profile.name,
        avatar: base.profile.avatar,
        frame: base.profile.frame,
        motto: base.profile.motto,
        unlocks: base.profile.unlocks,
        renamedAt: base.profile.renamedAt,
        profileGroupId: base.groups.find((stint) => stint.leftAt === null)?.groupId ?? null,
        x: base.position.x,
        y: base.position.y,
        role: base.role,
        vipPoints: base.vipPoints,
        vipDailyClaimedAt: base.vipDailyClaimedAt,
        signInStreak: base.signIn?.streak ?? 0,
        signInClaimedAt: base.signIn?.lastClaimedAt ?? null,
        formations: base.formations,
        resources: base.resources,
        debt: base.debt,
        resourcesAt: base.resourcesAt,
        buildings: base.buildings,
        version: base.version,
        units: base.units,
        wounded: base.wounded,
        research: base.research,
        items: base.items,
        purchases: base.purchases,
        // jsonb has no dates, so perk times are stored as ISO strings.
        perks: base.perks.map((perk) => ({
            itemId: perk.itemId,
            startedAt: perk.startedAt.toISOString(),
            endsAt: perk.endsAt.toISOString(),
        })),
    };
}

export function fromBaseRow(row: BaseRow): Omit<Base, BaseChildren> {
    return {
        id: row.id,
        accountId: row.accountId,
        profile: {
            name: row.name,
            avatar: row.avatar,
            frame: row.frame,
            motto: row.motto,
            unlocks: row.unlocks,
            renamedAt: row.renamedAt,
        },
        position: { x: row.x, y: row.y },
        role: row.role,
        vipPoints: row.vipPoints,
        vipDailyClaimedAt: row.vipDailyClaimedAt,
        signIn: row.signInClaimedAt
            ? { streak: row.signInStreak, lastClaimedAt: row.signInClaimedAt }
            : null,
        formations: row.formations,
        resources: row.resources,
        debt: row.debt,
        resourcesAt: row.resourcesAt,
        buildings: row.buildings,
        version: row.version,
        units: row.units,
        wounded: row.wounded,
        research: row.research,
        items: row.items,
        purchases: row.purchases,
        perks: row.perks.map((perk) => ({
            itemId: perk.itemId,
            startedAt: new Date(perk.startedAt),
            endsAt: new Date(perk.endsAt),
        })),
    };
}

/** Every queue's jobs as queue_jobs rows, numbered by their place in their queue. */
export function toJobRows(base: Base): Array<JobRow> {
    const rowsOf = (kind: QueueKind, jobs: Array<StoredJob>): Array<JobRow> =>
        jobs.map(({ buildHelp = null, ...job }, position) => ({
            baseId: base.id,
            kind,
            position,
            buildHelp,
            ...job,
        }));

    return [
        ...rowsOf(
            "build",
            base.buildQueue.map((job) => ({
                target: job.buildingId,
                amount: job.targetLevel,
                buildHelp: job.help,
                ...timesOf(job),
            }))
        ),
        ...rowsOf(
            "training",
            base.trainingQueue.map((job) => ({
                target: job.unitId,
                amount: job.count,
                ...timesOf(job),
            }))
        ),
        ...rowsOf(
            "heal",
            base.healQueue.map((job) => ({
                target: job.unitId,
                amount: job.count,
                ...timesOf(job),
            }))
        ),
        ...rowsOf(
            "research",
            base.researchQueue.map((job) => ({
                target: job.researchId,
                amount: job.targetLevel,
                ...timesOf(job),
            }))
        ),
    ];
}

/** The base's queues from its queue_jobs rows, which come in queue order. */
export function fromJobRows(rows: Array<JobRow>): BaseQueues {
    const rowsOf = (kind: QueueKind) => rows.filter((row) => row.kind === kind);

    return {
        buildQueue: rowsOf("build").map((row) => ({
            buildingId: row.target,
            targetLevel: row.amount,
            ...(row.buildHelp && { help: row.buildHelp }),
            ...timesOf(row),
        })),
        trainingQueue: rowsOf("training").map((row) => ({
            unitId: row.target,
            count: row.amount,
            ...timesOf(row),
        })),
        healQueue: rowsOf("heal").map((row) => ({
            unitId: row.target,
            count: row.amount,
            ...timesOf(row),
        })),
        researchQueue: rowsOf("research").map((row) => ({
            researchId: row.target,
            targetLevel: row.amount,
            ...timesOf(row),
        })),
    };
}

export function fromMarchRow(row: MarchRow): March {
    return {
        id: row.id,
        spawnId: row.spawnId,
        encounterId: row.encounterId,
        level: row.level,
        targetBaseId: row.targetBaseId,
        nodeId: row.nodeId,
        target: { x: row.targetX, y: row.targetY },
        army: row.army,
        modifiers: row.modifiers,
        gather: row.gather && {
            ...row.gather,
            recalledAt: row.gather.recalledAt ? new Date(row.gather.recalledAt) : null,
        },
        ...(row.rallyId &&
            row.rallyLaunchAt && {
                rally: {
                    id: row.rallyId,
                    launchAt: row.rallyLaunchAt,
                    ...(row.rallyParticipantBaseIds && {
                        participantBaseIds: row.rallyParticipantBaseIds,
                    }),
                },
            }),
        startedAt: row.startedAt,
        arrivesAt: row.arrivesAt,
        returnsAt: row.returnsAt,
        result: row.result,
        returned: row.returned,
    };
}

export function toMarchRow(baseId: string, march: March): MarchRow {
    const { target, gather, rally, ...rest } = march;

    return {
        ...rest,
        gather: gather && { ...gather, recalledAt: gather.recalledAt?.toISOString() ?? null },
        rallyId: rally?.id ?? null,
        rallyLaunchAt: rally?.launchAt ?? null,
        rallyParticipantBaseIds: rally?.participantBaseIds ?? null,
        targetX: target.x,
        targetY: target.y,
        baseId,
    };
}

export function fromReportRow(row: ReportRow): Report {
    return { id: row.id, type: row.type, at: row.at, payload: row.payload, read: row.read };
}

export function toReportRow(baseId: string, report: Report): ReportRow {
    if (report.profileBaseIds) {
        throw new Error(`Report ${report.id} has unresolved profiles`);
    }
    return { ...report, baseId };
}

export function fromAttackRow(row: AttackRow): IncomingAttack {
    const attack = {
        marchId: row.marchId,
        attackerBaseId: row.attackerBaseId,
        arrivesAt: row.arrivesAt,
        result: row.result,
    };
    return row.rallyId === null
        ? { ...attack, army: row.army!, modifiers: row.modifiers!, loadPercent: row.loadPercent! }
        : { ...attack, rallyId: row.rallyId };
}
