import type { Colony, IncomingAttack, March, Report } from "@4x-engine/core";

import type * as schema from "../schema.js";

export type ColonyRow = typeof schema.colonies.$inferSelect;
export type JobRow = typeof schema.queueJobs.$inferSelect;
export type MarchRow = typeof schema.marches.$inferSelect;
export type ReportRow = typeof schema.reports.$inferSelect;
export type AttackRow = typeof schema.colonyAttacks.$inferSelect;

/** Parts of a colony stored in their own tables. */
export type ColonyChildren =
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

export type ColonyQueues = Pick<
    Colony,
    "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue"
>;

type QueueKind = JobRow["kind"];

type Timed = { startedAt: Date; endsAt: Date };

/** A job as a queue_jobs row stores it: its target id and its level or count. */
type StoredJob = Timed & Pick<JobRow, "target" | "amount"> & { buildHelp?: JobRow["buildHelp"] };

const timesOf = (job: Timed): Timed => ({ startedAt: job.startedAt, endsAt: job.endsAt });

export function toColonyRow(colony: Colony): ColonyRow {
    return {
        id: colony.id,
        accountId: colony.accountId,
        name: colony.profile.name,
        avatar: colony.profile.avatar,
        frame: colony.profile.frame,
        motto: colony.profile.motto,
        unlocks: colony.profile.unlocks,
        renamedAt: colony.profile.renamedAt,
        profileGroupId: colony.groups.find((stint) => stint.leftAt === null)?.groupId ?? null,
        x: colony.position.x,
        y: colony.position.y,
        role: colony.role,
        vipPoints: colony.vipPoints,
        vipDailyClaimedAt: colony.vipDailyClaimedAt,
        signInStreak: colony.signIn?.streak ?? 0,
        signInClaimedAt: colony.signIn?.lastClaimedAt ?? null,
        formations: colony.formations,
        resources: colony.resources,
        debt: colony.debt,
        resourcesAt: colony.resourcesAt,
        buildings: colony.buildings,
        version: colony.version,
        units: colony.units,
        wounded: colony.wounded,
        research: colony.research,
        items: colony.items,
        purchases: colony.purchases,
        // jsonb has no dates, so perk times are stored as ISO strings.
        perks: colony.perks.map((perk) => ({
            itemId: perk.itemId,
            startedAt: perk.startedAt.toISOString(),
            endsAt: perk.endsAt.toISOString(),
        })),
    };
}

export function fromColonyRow(row: ColonyRow): Omit<Colony, ColonyChildren> {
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
export function toJobRows(colony: Colony): Array<JobRow> {
    const rowsOf = (kind: QueueKind, jobs: Array<StoredJob>): Array<JobRow> =>
        jobs.map(({ buildHelp = null, ...job }, position) => ({
            colonyId: colony.id,
            kind,
            position,
            buildHelp,
            ...job,
        }));

    return [
        ...rowsOf(
            "build",
            colony.buildQueue.map((job) => ({
                target: job.buildingId,
                amount: job.targetLevel,
                buildHelp: job.help,
                ...timesOf(job),
            }))
        ),
        ...rowsOf(
            "training",
            colony.trainingQueue.map((job) => ({
                target: job.unitId,
                amount: job.count,
                ...timesOf(job),
            }))
        ),
        ...rowsOf(
            "heal",
            colony.healQueue.map((job) => ({
                target: job.unitId,
                amount: job.count,
                ...timesOf(job),
            }))
        ),
        ...rowsOf(
            "research",
            colony.researchQueue.map((job) => ({
                target: job.researchId,
                amount: job.targetLevel,
                ...timesOf(job),
            }))
        ),
    ];
}

/** The colony's queues from its queue_jobs rows, which come in queue order. */
export function fromJobRows(rows: Array<JobRow>): ColonyQueues {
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
        targetColonyId: row.targetColonyId,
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
                    ...(row.rallyParticipantColonyIds && {
                        participantColonyIds: row.rallyParticipantColonyIds,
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

export function toMarchRow(colonyId: string, march: March): MarchRow {
    const { target, gather, rally, ...rest } = march;

    return {
        ...rest,
        gather: gather && { ...gather, recalledAt: gather.recalledAt?.toISOString() ?? null },
        rallyId: rally?.id ?? null,
        rallyLaunchAt: rally?.launchAt ?? null,
        rallyParticipantColonyIds: rally?.participantColonyIds ?? null,
        targetX: target.x,
        targetY: target.y,
        colonyId,
    };
}

export function fromReportRow(row: ReportRow): Report {
    return { id: row.id, type: row.type, at: row.at, payload: row.payload, read: row.read };
}

export function toReportRow(colonyId: string, report: Report): ReportRow {
    if (report.profileColonyIds) {
        throw new Error(`Report ${report.id} has unresolved profiles`);
    }
    return { ...report, colonyId };
}

export function fromAttackRow(row: AttackRow): IncomingAttack {
    const attack = {
        marchId: row.marchId,
        attackerColonyId: row.attackerColonyId,
        arrivesAt: row.arrivesAt,
        result: row.result,
    };
    return row.rallyId === null
        ? { ...attack, army: row.army!, modifiers: row.modifiers!, loadPercent: row.loadPercent! }
        : { ...attack, rallyId: row.rallyId };
}
