import { randomUUID } from "node:crypto";

import type { Account, Repositories } from "@4x-engine/core";

/**
 * Saves a new account, and counts it in analytics in the same transaction: an account whose
 * transaction rolls back, or runs again, is counted only by the try that commits.
 */
export async function createAccountIn(
    { accounts, analytics }: Pick<Repositories, "accounts" | "analytics">,
    createdAt: Date
): Promise<Pick<Account, "id" | "createdAt">> {
    const account = { id: randomUUID(), createdAt };

    await accounts.create(account);
    await analytics.append([
        {
            kind: "account.created",
            occurredAt: createdAt,
            accountId: account.id,
            baseId: null,
            worldId: null,
            allianceId: null,
            attributes: {},
        },
    ]);

    return account;
}
