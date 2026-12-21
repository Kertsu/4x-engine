import type { Identity, IdentityRepository } from "@4x-engine/core";
import { and, asc, eq } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgIdentityRepository implements IdentityRepository {
    constructor(private readonly db: Executor) {}

    async findAccountId(provider: string, subject: string): Promise<string | null> {
        const { accountIdentities } = schema;
        const [row] = await this.db
            .select({ accountId: accountIdentities.accountId })
            .from(accountIdentities)
            .where(
                and(
                    eq(accountIdentities.provider, provider),
                    eq(accountIdentities.subject, subject)
                )
            );

        return row?.accountId ?? null;
    }

    async add(identity: Identity): Promise<boolean> {
        // Only the subject: a second identity of a provider would be a bug of the caller, which
        // holds the account's lock, and fails the transaction.
        const rows = await this.db
            .insert(schema.accountIdentities)
            .values(identity)
            .onConflictDoNothing({
                target: [schema.accountIdentities.provider, schema.accountIdentities.subject],
            })
            .returning({ provider: schema.accountIdentities.provider });

        return rows.length === 1;
    }

    listByAccount(accountId: string): Promise<Array<Identity>> {
        const { accountIdentities } = schema;
        return this.db
            .select()
            .from(accountIdentities)
            .where(eq(accountIdentities.accountId, accountId))
            .orderBy(asc(accountIdentities.linkedAt), asc(accountIdentities.provider));
    }

    async removeAll(accountId: string): Promise<number> {
        const { accountIdentities } = schema;
        const { rowCount } = await this.db
            .delete(accountIdentities)
            .where(eq(accountIdentities.accountId, accountId));

        return rowCount ?? 0;
    }

    async remove(accountId: string, provider: string): Promise<boolean> {
        const { accountIdentities } = schema;
        const rows = await this.db
            .delete(accountIdentities)
            .where(
                and(
                    eq(accountIdentities.accountId, accountId),
                    eq(accountIdentities.provider, provider)
                )
            )
            .returning({ provider: accountIdentities.provider });

        return rows.length === 1;
    }
}
