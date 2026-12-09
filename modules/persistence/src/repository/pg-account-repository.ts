import type { Account, AccountRepository } from "@4x-engine/core";
import { eq } from "drizzle-orm";

import type { Executor } from "../config/database.js";
import * as schema from "../schema.js";

export class PgAccountRepository implements AccountRepository {
    constructor(private readonly db: Executor) {}

    async create(account: Account): Promise<void> {
        await this.db.insert(schema.accounts).values(account);
    }

    async findById(id: string): Promise<Account | null> {
        const [row] = await this.db
            .select()
            .from(schema.accounts)
            .where(eq(schema.accounts.id, id));

        return row ?? null;
    }
}
