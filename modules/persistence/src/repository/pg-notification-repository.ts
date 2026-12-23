import { createHash } from "node:crypto";

import type { NotificationDevice, NotificationRepository } from "@4x-engine/core";
import { and, desc, eq, inArray, ne, notInArray } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { withoutValues } from "../error/without-values.js";
import { notificationDevices, notificationSettings } from "../schema.js";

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

        await hidingValues(async () => {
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
            await this.db
                .insert(notificationDevices)
                .values({ ...device, tokenHash })
                .onConflictDoUpdate({
                    target: notificationDevices.tokenHash,
                    set: { ...device, tokenHash },
                });
        });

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

    async deleteByBases(baseIds: ReadonlyArray<string>): Promise<void> {
        await this.db
            .delete(notificationSettings)
            .where(inArray(notificationSettings.baseId, [...baseIds]));
    }
}
