import { createHash } from "node:crypto";

import {
    MS_PER_SECOND,
    nextVersionDueAt,
    type ClaimedNotification,
    type DeviceRegistrationVersion,
    type NotEnabledPushes,
    type NotificationClaim,
    type NotificationData,
    type NotificationDevice,
    type NotificationIntent,
    type NotificationOutcome,
    type NotificationRecipient,
    type NotificationRepository,
    type RegisteredNotificationTarget,
    type NotificationTrigger,
    RetryWork,
    type SourceKeyRange,
} from "@4x-engine/core";
import { and, desc, eq, inArray, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { withoutValues } from "../error/without-values.js";
import {
    accounts,
    bases,
    notificationDevices,
    notificationIntents,
    notificationSettings,
    packVersions,
    sessions,
} from "../schema.js";

/** A claimed row as the claim returns it, with the settings of its base. */
type ClaimedRow = {
    id: string;
    source_key: string;
    trigger: NotificationTrigger;
    account_id: string;
    base_id: string;
    world_id: string;
    data: NotificationData;
    due_at: Date | string;
    attempts: number;
    claim_id: string;
    last_sent_at: Date | string | null;
    created_at: Date | string;
    disabled: Array<string> | null;
};

/**
 * How long saving outcomes waits for rows an action holds: an action holds them for the rest of
 * its transaction, which is short, and the save holds up the prompt lane meanwhile.
 */
const ROW_WAIT_MS = MS_PER_SECOND;

/** A limit of at most ROW_WAIT_MS: never a longer one than the ordinary, nor none (0). */
function shortWait(ordinaryMs: number): number {
    return ordinaryMs === 0 ? ROW_WAIT_MS : Math.min(ordinaryMs, ROW_WAIT_MS);
}

/** Sets the limits on one lock and one query for the rest of the transaction. */
function limitsOf(lockMs: number, queryMs: number): SQL {
    return sql.raw(
        `set local lock_timeout = ${Math.round(lockMs)}; set local statement_timeout = ${Math.round(queryMs)}`
    );
}

/**
 * When the key's last push was sent, as a change of the key at `at` sees it: one a dispatcher is
 * sending under a lease that hasn't ended counts as sent at `at`, since it goes out all the same.
 */
function lastSentAt(at: Date | SQL): SQL {
    return sql`case when ${notificationIntents.status} = 'sending' and ${notificationIntents.dueAt} > ${at}
        then ${at}::timestamptz else ${notificationIntents.lastSentAt} end`;
}

/** The claim that `lastSentAt` counts as sent, or the one it counted before. */
function overtakenClaimId(at: Date | SQL): SQL {
    return sql`case when ${notificationIntents.status} = 'sending' and ${notificationIntents.dueAt} > ${at}
        then ${notificationIntents.claimId} else ${notificationIntents.overtakenClaimId} end`;
}

/** The rows of these keys. One parameter, however many they are. */
function inKeys(sourceKeys: ReadonlyArray<string>): SQL {
    return sql`${notificationIntents.sourceKey} = any(${sql.param([...sourceKeys])}::text[])`;
}

/** The rows of these keys whose push waits, or is being sent. */
function isUnsent(sourceKeys: ReadonlyArray<string>): SQL | undefined {
    return and(inKeys(sourceKeys), inArray(notificationIntents.status, ["pending", "sending"]));
}

/**
 * The outcomes as rows that a query joins, so that it saves any number of them at once. `at` is
 * when a push ended, `next_due_at` see nextVersionDueAt.
 */
function rowsOf(outcomes: ReadonlyArray<NotificationOutcome>): SQL {
    const rows = outcomes.map((outcome) => {
        const { sourceKey, claimId, kind } = outcome;
        const at = "at" in outcome ? outcome.at : null;
        const dueAt = "dueAt" in outcome ? outcome.dueAt : null;
        return sql`(${sourceKey}::text, ${claimId}::uuid, ${outcome.lastSentAt}::timestamptz, ${kind}::text,
            ${at}::timestamptz, ${dueAt}::timestamptz,
            ${nextVersionDueAt(outcome)}::timestamptz)`;
    });

    return sql`(values ${sql.join(rows, sql`, `)}) as outcome(source_key, claim_id, last_sent_at,
        kind, at, due_at, next_due_at)`;
}

/** A time of a raw query: pg gives a Date, but nothing in the type says so. */
function dateOf(value: Date | string): Date {
    return value instanceof Date ? value : new Date(value);
}

/** SHA-256 of a device token, in hex, as the unique key holds it. */
function hashOf(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

/** Runs a query that holds a device token; an error it throws holds none of its values. */
async function hidingValues<Result>(query: () => Promise<Result>): Promise<Result> {
    try {
        return await query();
    } catch (error) {
        throw withoutValues(error);
    }
}

export class PgNotificationRepository implements NotificationRepository {
    constructor(private readonly db: Executor) {}

    async listRecipients(baseIds: ReadonlyArray<string>): Promise<Array<NotificationRecipient>> {
        const rows = await this.db
            .select({
                baseId: bases.id,
                accountId: bases.accountId,
                worldId: bases.homeWorldId,
                disabled: notificationSettings.disabled,
            })
            .from(bases)
            .innerJoin(accounts, eq(accounts.id, bases.accountId))
            .leftJoin(notificationSettings, eq(notificationSettings.baseId, bases.id))
            .where(and(inArray(bases.id, [...baseIds]), isNull(accounts.deletedAt)));

        return rows.map((row) => ({ ...row, disabled: row.disabled ?? [] }));
    }

    async schedule(intents: ReadonlyArray<NotificationIntent>): Promise<void> {
        const waiting = {
            status: "pending" as const,
            attempts: 0,
            claimId: null,
            finishedAt: null,
        };
        const createdAt = sql`excluded.created_at`;
        await this.db
            .insert(notificationIntents)
            .values(intents.map((intent) => ({ ...intent, ...waiting })))
            .onConflictDoUpdate({
                target: notificationIntents.sourceKey,
                set: {
                    id: sql`excluded.id`,
                    trigger: sql`excluded.trigger`,
                    accountId: sql`excluded.account_id`,
                    baseId: sql`excluded.base_id`,
                    worldId: sql`excluded.world_id`,
                    data: sql`excluded.data`,
                    dueAt: sql`excluded.due_at`,
                    createdAt,
                    ...waiting,
                    lastSentAt: lastSentAt(createdAt),
                    overtakenClaimId: overtakenClaimId(createdAt),
                },
            });
    }

    async takeBack(
        sourceKeys: ReadonlyArray<string>,
        at: Date,
        forget?: { baseIds: ReadonlyArray<string>; range: SourceKeyRange }
    ): Promise<void> {
        const keys = forget ? await this.forgetAndHold(sourceKeys, forget) : sourceKeys;
        // One row needs no order. Without a condition on the last push: a claim in progress changes
        // it, and the lock or the update has to wait for that claim to see it.
        const held = keys.length > 1 && !forget ? await this.hold(isUnsent(keys)) : keys;
        if (held.length === 0) {
            return;
        }

        const ended = await this.db
            .update(notificationIntents)
            .set({
                status: "skipped",
                claimId: null,
                finishedAt: at,
                lastSentAt: lastSentAt(at),
                overtakenClaimId: overtakenClaimId(at),
            })
            .where(isUnsent(held))
            .returning({
                sourceKey: notificationIntents.sourceKey,
                lastSentAt: notificationIntents.lastSentAt,
            });
        // A key that was sent, or is being sent, stays: its last push still holds back the next.
        await this.deleteKeys(
            ended.filter((row) => row.lastSentAt === null).map(({ sourceKey }) => sourceKey)
        );
    }

    /**
     * Forgets the pushes about the bases of `forget`, and returns which of the keys are left to
     * take back, all of them locked.
     */
    private async forgetAndHold(
        sourceKeys: ReadonlyArray<string>,
        {
            baseIds,
            range: { from, before },
        }: { baseIds: ReadonlyArray<string>; range: SourceKeyRange }
    ): Promise<Array<string>> {
        const { baseId, sourceKey } = notificationIntents;
        const key = sql`${sourceKey} collate "C"`;
        const ofBases = and(
            inArray(baseId, [...baseIds]),
            from === null ? undefined : sql`${key} >= ${from}`,
            before === null ? undefined : sql`${key} < ${before}`
        );
        const held = await this.hold(or(ofBases, isUnsent(sourceKeys)));
        const deleted = await this.db
            .delete(notificationIntents)
            .where(and(inKeys(held), inArray(baseId, [...baseIds])))
            .returning({ sourceKey });

        const gone = new Set(deleted.map((row) => row.sourceKey));
        return held.filter((heldKey) => !gone.has(heldKey));
    }

    /**
     * Locks the pushes that match, in the order that everyone takes several of them in, so that
     * this never deadlocks with another; returns their keys.
     */
    private async hold(condition: SQL | undefined): Promise<Array<string>> {
        const { sourceKey } = notificationIntents;
        const rows = await this.db
            .select({ sourceKey })
            .from(notificationIntents)
            .where(condition)
            .orderBy(sql`${sourceKey} collate "C"`)
            .for("update");

        return rows.map((row) => row.sourceKey);
    }

    private async deleteKeys(sourceKeys: ReadonlyArray<string>): Promise<void> {
        if (sourceKeys.length > 0) {
            await this.db.delete(notificationIntents).where(inKeys(sourceKeys));
        }
    }

    async skipNotEnabled({ now, triggers, packHash, limit }: NotEnabledPushes): Promise<number> {
        const packIsActive = sql`exists (
            select 1 from ${packVersions} where hash = ${packHash} and active
        )`;
        const { rows } = await this.db.execute<{ id: string }>(sql`
            select id from ${notificationIntents}
            where status in ('pending', 'sending') and due_at <= ${now}
                and trigger <> all(${sql.param([...triggers])}::text[]) and ${packIsActive}
            limit ${limit}
            for update skip locked
        `);
        if (rows.length === 0) {
            return 0;
        }

        // Asked again now that the rows are locked: a server writes pushes only once its pack is
        // active, so when this one still is, no newer pack asked for any of them.
        const { rowCount } = await this.db.execute(sql`
            update ${notificationIntents}
            set status = 'skipped', claim_id = null, finished_at = ${now}
            where id = any(${sql.param(rows.map(({ id }) => id))}::uuid[]) and ${packIsActive}
        `);
        return rowCount ?? 0;
    }

    async claimDue({
        now,
        triggers,
        claimId,
        leaseUntil,
        limit,
    }: NotificationClaim): Promise<Array<ClaimedNotification>> {
        const { rows } = await this.db.execute<ClaimedRow>(sql`
            with due as (
                select id from ${notificationIntents}
                where status in ('pending', 'sending') and due_at <= ${now}
                    and trigger = any(${sql.param([...triggers])}::text[])
                order by due_at, id
                limit ${limit}
                for update skip locked
            )
            update ${notificationIntents} as intent
            set status = 'sending', claim_id = ${claimId}, due_at = ${leaseUntil},
                attempts = intent.attempts + 1
            from due
            where intent.id = due.id
            returning intent.id, intent.source_key, intent.trigger, intent.account_id,
                intent.base_id, intent.world_id, intent.data, intent.due_at, intent.attempts,
                intent.claim_id, intent.last_sent_at, intent.created_at,
                (select disabled from ${notificationSettings} settings
                 where settings.base_id = intent.base_id) as disabled
        `);

        return rows.map((row) => ({
            id: row.id,
            sourceKey: row.source_key,
            trigger: row.trigger,
            accountId: row.account_id,
            baseId: row.base_id,
            worldId: row.world_id,
            data: row.data,
            dueAt: dateOf(row.due_at),
            attempts: row.attempts,
            claimId: row.claim_id,
            lastSentAt: row.last_sent_at === null ? null : dateOf(row.last_sent_at),
            createdAt: dateOf(row.created_at),
            disabled: row.disabled ?? [],
        }));
    }

    async listTargets(
        accountIds: ReadonlyArray<string>,
        refreshedAfter: Date
    ): Promise<Array<RegisteredNotificationTarget>> {
        if (accountIds.length === 0) {
            return [];
        }

        return hidingValues(() =>
            this.db
                .select({
                    accountId: notificationDevices.accountId,
                    deviceId: notificationDevices.deviceId,
                    platform: notificationDevices.platform,
                    token: notificationDevices.token,
                    // A new registration writes a new row version even at the same clock instant.
                    registrationVersion: sql<string>`${notificationDevices}.xmin::text`,
                })
                .from(notificationDevices)
                .innerJoin(sessions, eq(sessions.id, notificationDevices.sessionId))
                .where(
                    and(
                        inArray(notificationDevices.accountId, [...accountIds]),
                        sql`${sessions.revokedAt} is null`,
                        sql`${sessions.lastRefreshedAt} > ${refreshedAfter}`
                    )
                )
                .orderBy(notificationDevices.accountId, notificationDevices.deviceId)
        );
    }

    async finish(
        outcomes: ReadonlyArray<NotificationOutcome>,
        { waitForHeld }: { waitForHeld: boolean }
    ): Promise<Array<NotificationOutcome>> {
        if (outcomes.length === 0) {
            return [];
        }

        // By key: a key that changed meanwhile has another id.
        const keys = outcomes.map(({ sourceKey }) => sourceKey);
        let locked: Set<string>;
        if (waitForHeld) {
            // Waits a moment for the rows that an action holds, all in one query and in the order
            // of the keys that actions take them in, so this never deadlocks with them.
            const ordinary = await this.limits();
            await this.db.execute(
                limitsOf(shortWait(ordinary.lockMs), shortWait(ordinary.queryMs))
            );
            await this.db.execute(sql`
                select source_key from ${notificationIntents}
                where source_key in ${keys}
                order by source_key collate "C"
                for update
            `);
            await this.db.execute(limitsOf(ordinary.lockMs, ordinary.queryMs));
            locked = new Set(keys);
        } else {
            const { rows } = await this.db.execute<{ source_key: string }>(sql`
                select source_key from ${notificationIntents}
                where source_key in ${keys}
                for update skip locked
            `);
            locked = new Set(rows.map(({ source_key }) => source_key));
        }

        const free = outcomes.filter(({ sourceKey }) => locked.has(sourceKey));
        if (free.length > 0) {
            const saved = await this.saveOutcomes(free);
            const overtaken = free.filter(
                (outcome) => !saved.has(outcome.sourceKey) && nextVersionDueAt(outcome)
            );
            if (overtaken.length > 0) {
                await this.correctNextVersions(overtaken);
            }
        }

        return outcomes.filter(({ sourceKey }) => !locked.has(sourceKey));
    }

    /**
     * Saves the outcomes on the rows of their own pushes, in one query. Returns the keys it saved:
     * a claim that another replaced, or a key changed or taken back meanwhile, matches no row.
     *
     * A postponed push keeps its claim, which tells that `due_at` is a window's end and not the
     * push's own.
     */
    private async saveOutcomes(outcomes: ReadonlyArray<NotificationOutcome>): Promise<Set<string>> {
        const { rows } = await this.db.execute<{ source_key: string }>(sql`
            update ${notificationIntents} as intent
            set status = case when outcome.at is null then 'pending' else outcome.kind end,
                claim_id = case when outcome.kind = 'postponed' then intent.claim_id end,
                finished_at = outcome.at,
                last_sent_at =
                    case when outcome.kind = 'sent' then outcome.at else intent.last_sent_at end,
                overtaken_claim_id =
                    case when outcome.kind = 'sent' then null else intent.overtaken_claim_id end,
                due_at = coalesce(outcome.due_at, intent.due_at),
                attempts = intent.attempts
                    - case when outcome.kind in ('released', 'postponed') then 1 else 0 end
            from ${rowsOf(outcomes)}
            where intent.source_key = outcome.source_key and intent.claim_id = outcome.claim_id
                and intent.status = 'sending'
            returning intent.source_key
        `);

        return new Set(rows.map(({ source_key }) => source_key));
    }

    /**
     * Corrects, in one query, the newer versions of keys that changed during a send that wasn't
     * made or failed: it no longer counts as sent. The new version keeps its own time when that is
     * later than the retry, but not the end of the window it was postponed to.
     */
    private async correctNextVersions(outcomes: ReadonlyArray<NotificationOutcome>): Promise<void> {
        await this.db.execute(sql`
            update ${notificationIntents} as intent
            set last_sent_at = outcome.last_sent_at, overtaken_claim_id = null,
                due_at = case when intent.status <> 'pending' then intent.due_at
                    when intent.claim_id is null then greatest(intent.due_at, outcome.next_due_at)
                    else outcome.next_due_at end
            from ${rowsOf(outcomes)}
            where intent.source_key = outcome.source_key
                and intent.overtaken_claim_id = outcome.claim_id
        `);
    }

    /** The transaction's limits on one lock and one query, in milliseconds; 0 for none. */
    private async limits(): Promise<{ lockMs: number; queryMs: number }> {
        const { rows } = await this.db.execute<{ lockMs: string; queryMs: string }>(sql`
            select extract(epoch from current_setting('lock_timeout')::interval) * 1000 as "lockMs",
                extract(epoch from current_setting('statement_timeout')::interval) * 1000 as "queryMs"
        `);
        return { lockMs: Number(rows[0].lockMs), queryMs: Number(rows[0].queryMs) };
    }

    async deleteDeadRegistrations(
        registrations: ReadonlyArray<DeviceRegistrationVersion>
    ): Promise<number> {
        if (registrations.length === 0) {
            return 0;
        }

        const ordinary = await this.limits();
        await this.db.execute(limitsOf(shortWait(ordinary.lockMs), shortWait(ordinary.queryMs)));
        const values = registrations.map(
            ({ accountId, deviceId, registrationVersion }) =>
                sql`(${accountId}::uuid, ${deviceId}::text, ${registrationVersion}::text)`
        );
        const { rows } = await this.db.execute<{ device_id: string }>(sql`
            with free as (
                select device.account_id, device.device_id
                from ${notificationDevices} device
                join (values ${sql.join(values, sql`, `)}) as dead(account_id, device_id, version)
                  on device.account_id = dead.account_id and device.device_id = dead.device_id
                 and device.xmin::text = dead.version
                for update of device skip locked
            )
            delete from ${notificationDevices} as device
            using free
            where device.account_id = free.account_id and device.device_id = free.device_id
            returning device.device_id
        `);
        await this.db.execute(limitsOf(ordinary.lockMs, ordinary.queryMs));
        return rows.length;
    }

    async prune(finishedBefore: Date, dueBefore: Date, limit: number): Promise<number> {
        const { rows } = await this.db.execute<{ id: string }>(sql`
            delete from ${notificationIntents} where id in (
                select id from ${notificationIntents}
                where finished_at < ${finishedBefore}
                    or (status in ('pending', 'sending') and due_at < ${dueBefore})
                limit ${limit}
                for update skip locked
            )
            returning id
        `);

        return rows.length;
    }

    async findDisabledTriggers(baseId: string): Promise<ReadonlyArray<string>> {
        const [row] = await this.db
            .select({ disabled: notificationSettings.disabled })
            .from(notificationSettings)
            .where(eq(notificationSettings.baseId, baseId));

        return row?.disabled ?? [];
    }

    async saveDisabledTriggers(
        baseId: string,
        disabled: ReadonlyArray<string>,
        at: Date
    ): Promise<void> {
        await this.db
            .insert(notificationSettings)
            .values({ baseId, disabled: [...disabled], updatedAt: at })
            .onConflictDoUpdate({
                target: notificationSettings.baseId,
                set: { disabled: [...disabled], updatedAt: at },
            });
    }

    async registerDevice(device: NotificationDevice, keep: number): Promise<void> {
        const tokenHash = hashOf(device.token);
        const { accountId, deviceId } = device;

        // Every row this may change, in the order that all registrations take them in: two accounts
        // that swap tokens take turns.
        const rows = await this.db
            .select({ tokenHash: notificationDevices.tokenHash })
            .from(notificationDevices)
            .where(
                or(
                    eq(notificationDevices.accountId, accountId),
                    eq(notificationDevices.tokenHash, tokenHash)
                )
            )
            .orderBy(notificationDevices.tokenHash)
            .for("update");
        const isKnown = rows.some((row) => row.tokenHash === tokenHash);

        const saved = await hidingValues(async () => {
            // The account's device of this id with another token goes first, so the token's row,
            // wherever it is, can become this device.
            await this.db
                .delete(notificationDevices)
                .where(
                    and(
                        eq(notificationDevices.accountId, accountId),
                        eq(notificationDevices.deviceId, deviceId),
                        ne(notificationDevices.tokenHash, tokenHash)
                    )
                );
            if (isKnown) {
                return this.db
                    .update(notificationDevices)
                    .set(device)
                    .where(eq(notificationDevices.tokenHash, tokenHash));
            }

            return this.db
                .insert(notificationDevices)
                .values({ ...device, tokenHash })
                .onConflictDoNothing({ target: notificationDevices.tokenHash });
        });
        if (saved.rowCount === 0) {
            // Another registration has just added the token: its row has to be locked in order.
            throw new RetryWork();
        }

        const kept = this.db
            .select({ deviceId: notificationDevices.deviceId })
            .from(notificationDevices)
            .where(eq(notificationDevices.accountId, accountId))
            .orderBy(desc(notificationDevices.registeredAt), desc(notificationDevices.deviceId))
            .limit(keep);
        await this.db
            .delete(notificationDevices)
            .where(
                and(
                    eq(notificationDevices.accountId, accountId),
                    notInArray(notificationDevices.deviceId, kept)
                )
            );
    }

    async deleteDevice(accountId: string, deviceId: string): Promise<boolean> {
        const deleted = await this.db
            .delete(notificationDevices)
            .where(
                and(
                    eq(notificationDevices.accountId, accountId),
                    eq(notificationDevices.deviceId, deviceId)
                )
            )
            .returning({ deviceId: notificationDevices.deviceId });

        return deleted.length > 0;
    }

    async deleteSettings(baseIds: ReadonlyArray<string>): Promise<void> {
        await this.db
            .delete(notificationSettings)
            .where(inArray(notificationSettings.baseId, [...baseIds]));
    }
}
