import type { Base, IncomingAttack, March, QueuedJob } from "@4x-engine/core";

import type * as schema from "../schema.js";

export type BaseRow = typeof schema.bases.$inferSelect;
/**
 * The columns that a save of a base writes. What was sent to it isn't among them: only the
 * dispatch of a shipment writes that (see BaseRepository.saveIntake).
 */
export type SavedBaseRow = Omit<BaseRow, "transferIntakeDay" | "transferIntake">;
export type JobRow = typeof schema.queueJobs.$inferSelect;
export type MarchRow = typeof schema.marches.$inferSelect;
export type AttackRow = typeof schema.baseAttacks.$inferSelect;

/** Parts of a base stored in their own tables. */
export type BaseChildren =
    | "marches"
    | "reinforcements"
    | "reports"
    | "analytics"
    | "commanders"
    | "buildQueue"
    | "trainingQueue"
    | "healQueue"
    | "researchQueue"
    | "incoming"
    | "events"
    | "questProgress"
    | "memberships";

export type BaseQueues = Pick<Base, "buildQueue" | "trainingQueue" | "healQueue" | "researchQueue">;

type QueueKind = JobRow["kind"];

/** A job as a queue_jobs row stores it: its target id, its level or count, and a build's slot. */
type StoredJob = QueuedJob &
    Pick<JobRow, "target" | "amount"> & { slot?: number; buildHelp?: JobRow["buildHelp"] };

/** The parts every job has, whichever queue it is in. */
const commonOf = ({ id, startedAt, endsAt }: QueuedJob): QueuedJob => ({ id, startedAt, endsAt });

export function toBaseRow(base: Base): SavedBaseRow {
    return {
        id: base.id,
        accountId: base.accountId,
        foundedAt: base.foundedAt,
        beginnerProtectionForfeitedAt: base.beginnerProtectionForfeitedAt,
        homeWorldId: base.homeWorldId,
        mapWorldId: base.mapWorldId,
        name: base.profile.name,
        avatar: base.profile.avatar,
        frame: base.profile.frame,
        motto: base.profile.motto,
        unlocks: base.profile.unlocks,
        renamedAt: base.profile.renamedAt,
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
        // jsonb has no dates, so the times of these counts are stored as ISO strings.
        periodPurchases: Object.fromEntries(
            Object.entries(base.periodPurchases).map(([offerId, { since, count, lastAt }]) => [
                offerId,
                { since: since.toISOString(), count, lastAt: lastAt.toISOString() },
            ])
        ),
        // jsonb has no dates, so perk times are stored as ISO strings.
        dropCounts: base.dropCounts,
        perks: base.perks.map((perk) => ({
            itemId: perk.itemId,
            startedAt: perk.startedAt.toISOString(),
            endsAt: perk.endsAt.toISOString(),
        })),
        power: base.power,
        powerAsOf: base.powerAsOf,
    };
}

export function fromBaseRow(row: SavedBaseRow): Omit<Base, BaseChildren> {
    return {
        id: row.id,
        accountId: row.accountId,
        foundedAt: row.foundedAt,
        beginnerProtectionForfeitedAt: row.beginnerProtectionForfeitedAt,
        homeWorldId: row.homeWorldId,
        mapWorldId: row.mapWorldId,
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
        periodPurchases: Object.fromEntries(
            Object.entries(row.periodPurchases).map(([offerId, { since, count, lastAt }]) => [
                offerId,
                { since: new Date(since), count, lastAt: new Date(lastAt) },
            ])
        ),
        dropCounts: row.dropCounts,
        perks: fromStoredPerks(row.perks),
        power: row.power,
        powerAsOf: row.powerAsOf,
    };
}

export function fromStoredPerks(perks: BaseRow["perks"]): Base["perks"] {
    return perks.map((perk) => ({
        itemId: perk.itemId,
        startedAt: new Date(perk.startedAt),
        endsAt: new Date(perk.endsAt),
    }));
}

/**
 * Every queue's jobs as queue_jobs rows. A job keeps its position in `saved` unless the jobs before
 * it have reached that, so one that ends or joins the queue changes no other row.
 */
export function toJobRows(base: Base, saved: ReadonlyArray<JobRow>): Array<JobRow> {
    const savedPositions = new Map(saved.map((row) => [row.id, row.position]));
    const rowsOf = (kind: QueueKind, jobs: Array<StoredJob>): Array<JobRow> => {
        let position = -1;
        return jobs.map(({ id, slot = null, buildHelp = null, ...job }) => {
            position = Math.max(position + 1, savedPositions.get(id) ?? 0);
            return { id, baseId: base.id, kind, position, slot, buildHelp, ...job };
        });
    };

    return [
        ...rowsOf(
            "build",
            base.buildQueue.map((job) => ({
                target: job.buildingId,
                amount: job.targetLevel,
                slot: job.slot,
                buildHelp: job.help,
                ...commonOf(job),
            }))
        ),
        ...rowsOf(
            "training",
            base.trainingQueue.map((job) => ({
                target: job.unitId,
                amount: job.count,
                ...commonOf(job),
            }))
        ),
        ...rowsOf(
            "heal",
            base.healQueue.map((job) => ({
                target: job.unitId,
                amount: job.count,
                ...commonOf(job),
            }))
        ),
        ...rowsOf(
            "research",
            base.researchQueue.map((job) => ({
                target: job.researchId,
                amount: job.targetLevel,
                ...commonOf(job),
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
            slot: row.slot ?? 0,
            targetLevel: row.amount,
            ...(row.buildHelp && { help: row.buildHelp }),
            ...commonOf(row),
        })),
        trainingQueue: rowsOf("training").map((row) => ({
            unitId: row.target,
            count: row.amount,
            ...commonOf(row),
        })),
        healQueue: rowsOf("heal").map((row) => ({
            unitId: row.target,
            count: row.amount,
            ...commonOf(row),
        })),
        researchQueue: rowsOf("research").map((row) => ({
            researchId: row.target,
            targetLevel: row.amount,
            ...commonOf(row),
        })),
    };
}

export function fromMarchRow(row: MarchRow): March {
    return {
        id: row.id,
        worldId: row.worldId,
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
