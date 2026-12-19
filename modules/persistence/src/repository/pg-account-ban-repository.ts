import type { AccountBan, AccountBanRepository } from "@4x-engine/core";
import { and, desc, eq, gt, isNull, or } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import { accountBans } from "../schema.js";

export class PgAccountBanRepository implements AccountBanRepository {
    constructor(private readonly db: Executor) {}

    async add(ban: AccountBan): Promise<void> {
        await this.db.insert(accountBans).values(ban);
    }

    async findActive(accountId: string, at: Date): Promise<AccountBan | null> {
        const [row] = await this.db
            .select()
            .from(accountBans)
            .where(
                and(
                    eq(accountBans.accountId, accountId),
                    // As isBanActive: by this server's clock only when it ends.
                    isNull(accountBans.liftedAt),
                    or(isNull(accountBans.until), gt(accountBans.until, at))
                )
            )
            .orderBy(desc(accountBans.from), desc(accountBans.id))
            .limit(1);

        return row ?? null;
    }

    async listByAccount(accountId: string): Promise<ReadonlyArray<AccountBan>> {
        return this.db
            .select()
            .from(accountBans)
            .where(eq(accountBans.accountId, accountId))
            .orderBy(desc(accountBans.from), desc(accountBans.id));
    }

    async lift(id: string, at: Date): Promise<void> {
        await this.db.update(accountBans).set({ liftedAt: at }).where(eq(accountBans.id, id));
    }
}
