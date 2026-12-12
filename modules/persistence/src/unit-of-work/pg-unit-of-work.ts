import type { Repositories, UnitOfWork, Work } from "@4x-engine/core";
import { sql } from "drizzle-orm";

import type { Db, Executor } from "../config/database.js";
import { PgAccountRepository } from "../repository/pg-account-repository.js";
import { PgAllianceAnnouncementRepository } from "../repository/pg-alliance-announcement-repository.js";
import { PgAllianceBuildHelpRepository } from "../repository/pg-alliance-build-help-repository.js";
import { PgAllianceRepository } from "../repository/pg-alliance-repository.js";
import { PgAttackRepository } from "../repository/pg-attack-repository.js";
import { PgColonyRepository } from "../repository/pg-colony-repository.js";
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
import { RetryColonyLocks } from "./retry-colony-locks.js";

/** Advisory lock key: every unit of work holds it shared, runAlone holds it exclusively. */
const WORK_LOCK = 4_000_000_001;

type AdvisoryLock = "pg_advisory_xact_lock_shared" | "pg_advisory_xact_lock";

/** Runs each unit of work in a Postgres transaction, holding the work lock until it ends. */
export class PgUnitOfWork implements UnitOfWork {
    constructor(private readonly db: Db) {}

    run<T>(work: Work<T>): Promise<T> {
        return this.runLocked("pg_advisory_xact_lock_shared", work);
    }

    runAlone<T>(work: Work<T>): Promise<T> {
        return this.runLocked("pg_advisory_xact_lock", work);
    }

    private async runLocked<T>(lock: AdvisoryLock, work: Work<T>): Promise<T> {
        for (;;) {
            try {
                return await this.db.transaction(async (transaction) => {
                    await transaction.execute(sql`select ${sql.raw(lock)}(${WORK_LOCK})`);

                    return work(repositoriesOf(transaction));
                });
            } catch (error) {
                if (!(error instanceof RetryColonyLocks)) {
                    throw error;
                }
            }
        }
    }
}

function repositoriesOf(executor: Executor): Repositories {
    return {
        accounts: new PgAccountRepository(executor),
        colonies: new PgColonyRepository(executor),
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
