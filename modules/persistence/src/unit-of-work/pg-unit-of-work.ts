import type { Repositories, UnitOfWork, Work } from "@4x-engine/core";
import { sql } from "drizzle-orm";

import { WORK_LOCK } from "../config/advisory-locks.js";
import { DEFAULT_DATABASE_LIMITS, type DatabaseLimits } from "../config/database-limits.js";
import type { Db, Executor } from "../config/database.js";
import { PgAccountRepository } from "../repository/pg-account-repository.js";
import { PgAllianceAnnouncementRepository } from "../repository/pg-alliance-announcement-repository.js";
import { PgAllianceBuildHelpRepository } from "../repository/pg-alliance-build-help-repository.js";
import { PgAllianceRepository } from "../repository/pg-alliance-repository.js";
import { PgAttackRepository } from "../repository/pg-attack-repository.js";
import { PgBaseRepository } from "../repository/pg-base-repository.js";
import { PgEventRepository } from "../repository/pg-event-repository.js";
import { PgMatchRepository } from "../repository/pg-match-repository.js";
import { PgNodeRepository } from "../repository/pg-node-repository.js";
import { PgRallyRepository } from "../repository/pg-rally-repository.js";
import { PgReceiptRepository } from "../repository/pg-receipt-repository.js";
import { PgReinforcementRepository } from "../repository/pg-reinforcement-repository.js";
import { PgScoutRepository } from "../repository/pg-scout-repository.js";
import { PgSeasonRepository } from "../repository/pg-season-repository.js";
import { PgSpawnRepository } from "../repository/pg-spawn-repository.js";
import { PgTransferRepository } from "../repository/pg-transfer-repository.js";
import { inTransaction } from "./pg-transaction.js";
import { RetryBaseLocks } from "./retry-base-locks.js";

type WorkOptions = {
    lock: "shared" | "exclusive";
    /** Allows the longer transaction, and one query to take all of it. */
    long: boolean;
};

const WORK_LOCK_FUNCTION = {
    shared: "pg_advisory_xact_lock_shared",
    exclusive: "pg_advisory_xact_lock",
};

/**
 * Runs each unit of work in a Postgres transaction under `limits`, holding the work lock until it
 * ends.
 */
export class PgUnitOfWork implements UnitOfWork {
    constructor(
        private readonly db: Db,
        private readonly limits: DatabaseLimits = DEFAULT_DATABASE_LIMITS
    ) {}

    run<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "shared", long: false }, work);
    }

    runLong<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "shared", long: true }, work);
    }

    runAlone<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "exclusive", long: true }, work);
    }

    private async runLocked<T>({ lock, long }: WorkOptions, work: Work<T>): Promise<T> {
        const { longTransactionMs } = this.limits;
        const limits = long
            ? { ...this.limits, transactionMs: longTransactionMs, queryMs: longTransactionMs }
            : this.limits;
        for (;;) {
            try {
                return await inTransaction(this.db.$client, limits, async (executor) => {
                    await executor.execute(
                        sql`select ${sql.raw(WORK_LOCK_FUNCTION[lock])}(${WORK_LOCK})`
                    );

                    return work(repositoriesOf(executor));
                });
            } catch (error) {
                if (!(error instanceof RetryBaseLocks)) {
                    throw error;
                }
            }
        }
    }
}

function repositoriesOf(executor: Executor): Repositories {
    return {
        accounts: new PgAccountRepository(executor),
        bases: new PgBaseRepository(executor),
        spawns: new PgSpawnRepository(executor),
        rallies: new PgRallyRepository(executor),
        reinforcements: new PgReinforcementRepository(executor),
        scouts: new PgScoutRepository(executor),
        transfers: new PgTransferRepository(executor),
        nodes: new PgNodeRepository(executor),
        attacks: new PgAttackRepository(executor),
        alliances: new PgAllianceRepository(executor),
        allianceAnnouncements: new PgAllianceAnnouncementRepository(executor),
        allianceBuildHelp: new PgAllianceBuildHelpRepository(executor),
        events: new PgEventRepository(executor),
        matches: new PgMatchRepository(executor),
        seasons: new PgSeasonRepository(executor),
        receipts: new PgReceiptRepository(executor),
    };
}
