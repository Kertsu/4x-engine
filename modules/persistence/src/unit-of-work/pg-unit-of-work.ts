import {
    MS_PER_SECOND,
    RetryWork,
    ServerBusy,
    type ContentPack,
    type FailureNote,
    type NotedWork,
    type NotingUnitOfWork,
    type Repositories,
    type Work,
} from "@4x-engine/core";
import { sql } from "drizzle-orm";

import { WORK_LOCK } from "../config/advisory-locks.js";
import { DEFAULT_DATABASE_LIMITS, type DatabaseLimits } from "../config/database-limits.js";
import type { Db, Executor } from "../config/database.js";
import { limitReached } from "../error/postgres-errors.js";
import { PgAccountBanRepository } from "../repository/pg-account-ban-repository.js";
import { PgAccountRepository } from "../repository/pg-account-repository.js";
import { PgActionKeyRepository } from "../repository/pg-action-key-repository.js";
import { PgAdminAuditRepository } from "../repository/pg-admin-audit-repository.js";
import { PgAllianceAnnouncementRepository } from "../repository/pg-alliance-announcement-repository.js";
import { PgAllianceBrowserRepository } from "../repository/pg-alliance-browser-repository.js";
import { PgAllianceBuildHelpRepository } from "../repository/pg-alliance-build-help-repository.js";
import { PgAllianceInviteRepository } from "../repository/pg-alliance-invite-repository.js";
import { PgAllianceRepository } from "../repository/pg-alliance-repository.js";
import {
    ANALYTICS_OFF,
    PgAnalyticsRepository,
    type AnalyticsSettings,
} from "../repository/pg-analytics-repository.js";
import { PgArrivalRepository } from "../repository/pg-arrival-repository.js";
import { PgAttackRepository } from "../repository/pg-attack-repository.js";
import { PgBaseRepository } from "../repository/pg-base-repository.js";
import { PgChatRepository } from "../repository/pg-chat-repository.js";
import { PgEventRepository } from "../repository/pg-event-repository.js";
import { PgIdentityRepository } from "../repository/pg-identity-repository.js";
import { PgLiveTicketRepository } from "../repository/pg-live-ticket-repository.js";
import { PgMapPointRepository } from "../repository/pg-map-point-repository.js";
import { PgMatchRepository } from "../repository/pg-match-repository.js";
import { PgNodeRepository } from "../repository/pg-node-repository.js";
import { PgNotificationRepository } from "../repository/pg-notification-repository.js";
import { PgPowerLeaderboardRepository } from "../repository/pg-power-leaderboard-repository.js";
import { PgPrizeRepository } from "../repository/pg-prize-repository.js";
import { PgRallyRepository } from "../repository/pg-rally-repository.js";
import { PgReceiptRepository } from "../repository/pg-receipt-repository.js";
import { PgReinforcementRepository } from "../repository/pg-reinforcement-repository.js";
import { PgReportRepository } from "../repository/pg-report-repository.js";
import { PgScoutRepository } from "../repository/pg-scout-repository.js";
import { PgSeasonRepository } from "../repository/pg-season-repository.js";
import { PgSessionRepository } from "../repository/pg-session-repository.js";
import { PgTransferRepository } from "../repository/pg-transfer-repository.js";
import { PgWorldRepository } from "../repository/pg-world-repository.js";
import { NotedTry } from "./noted-try.js";
import { PendingSnapshots } from "./pending-snapshots.js";
import { inTransaction, setLockLimit } from "./pg-transaction.js";

type WorkOptions = {
    /** How it holds the work lock: "none" doesn't take it. */
    lock: "shared" | "exclusive" | "none";
    /** Allows the longer transaction, and one query to take all of it. */
    long: boolean;
    /** How long to wait for the work lock, when that isn't the limit of every other lock. */
    workLockMs?: number;
};

/** Every request that arrives while cleanup waits for the work lock waits too, so keep it short. */
const CLEANUP_LOCK_MS = MS_PER_SECOND;

/** The work lock wasn't free within `workLockMs`. */
class WorkLockTaken extends Error {}

const WORK_LOCK_FUNCTION: Record<"shared" | "exclusive", string> = {
    shared: "pg_advisory_xact_lock_shared",
    exclusive: "pg_advisory_xact_lock",
};

/**
 * Runs each unit of work in a Postgres transaction under `limits`, holding the work lock until it
 * ends, but for `runWithoutWorkLock`. Its repositories write analytics by `analytics`, which is
 * off unless given, and its saves of a base work out the base's power by `pack`, or keep the last
 * one without it. A server gives both.
 */
export class PgUnitOfWork implements NotingUnitOfWork {
    constructor(
        private readonly db: Db,
        private readonly limits: DatabaseLimits = DEFAULT_DATABASE_LIMITS,
        private readonly analytics: AnalyticsSettings = ANALYTICS_OFF,
        private readonly pack?: ContentPack
    ) {}

    run<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "shared", long: false }, work);
    }

    runNoting<T>(work: NotedWork<T>, note: FailureNote<T>): Promise<T> {
        return this.runLocked({ lock: "shared", long: false }, work, note);
    }

    runWithoutWorkLock<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "none", long: false }, work);
    }

    runLong<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "shared", long: true }, work);
    }

    runAlone<T>(work: Work<T>): Promise<T> {
        return this.runLocked({ lock: "exclusive", long: true }, work);
    }

    async tryAlone<T>(work: Work<T>): Promise<T | null> {
        const options: WorkOptions = {
            lock: "exclusive",
            long: true,
            // Never above the ordinary limit, or the requests that queue behind it fail first.
            workLockMs: Math.min(CLEANUP_LOCK_MS, this.limits.lockMs),
        };
        try {
            return await this.runLocked(options, work);
        } catch (error) {
            if (error instanceof WorkLockTaken) {
                return null;
            }
            throw error;
        }
    }

    private async runLocked<T>(
        { lock, long, workLockMs }: WorkOptions,
        work: NotedWork<T>,
        note?: FailureNote<T>
    ): Promise<T> {
        const { longTransactionMs } = this.limits;
        const limits = {
            ...this.limits,
            ...(long && { transactionMs: longTransactionMs, queryMs: longTransactionMs }),
            lockMs: workLockMs ?? this.limits.lockMs,
        };
        for (;;) {
            try {
                return await inTransaction(this.db.$client, limits, async (executor, open) => {
                    const runWork = () =>
                        note
                            ? this.runNoted(executor, new NotedTry(open, limits), work, note)
                            : this.withRepositories(executor, (repositories) =>
                                  work(repositories, async () => {})
                              );
                    if (lock === "none") {
                        return runWork();
                    }

                    const lockWork = sql`select ${sql.raw(WORK_LOCK_FUNCTION[lock])}(${WORK_LOCK})`;
                    if (workLockMs === undefined) {
                        await executor.execute(lockWork);
                    } else {
                        await executor.execute(lockWork).catch((error: unknown) => {
                            throw limitReached(error) === "lock_limit"
                                ? new WorkLockTaken()
                                : error;
                        });
                        await executor.execute(setLockLimit(this.limits.lockMs));
                    }

                    return runWork();
                });
            } catch (error) {
                if (!(error instanceof RetryWork)) {
                    throw error;
                }
            }
        }
    }

    /** Runs `work` under the limits of `attempt`, and `note` on `executor` when it fails. */
    private async runNoted<T>(
        executor: Executor,
        attempt: NotedTry,
        work: NotedWork<T>,
        note: FailureNote<T>
    ): Promise<T> {
        try {
            return await attempt.run(() =>
                this.withRepositories(attempt.executor, (repositories) =>
                    work(repositories, () => attempt.keepLocks())
                )
            );
        } catch (error) {
            if (error instanceof RetryWork || !(await attempt.goBack())) {
                throw error;
            }

            const limit = error instanceof ServerBusy ? null : limitReached(error);
            const reason = limit ? new ServerBusy(limit, error) : error;
            // With repositories of its own: nothing the work left in them counts.
            return this.withRepositories(executor, (repositories) => note(reason, repositories));
        }
    }

    /** Runs `work` in the transaction of `executor`, and takes the snapshots its saves need. */
    private async withRepositories<T>(executor: Executor, work: Work<T>): Promise<T> {
        const snapshots = new PendingSnapshots(executor);
        const repositories = repositoriesOf(executor, this.analytics, snapshots, this.pack);
        const result = await work(repositories);
        // Last: whoever holds a snapshot waits for nothing but its commit.
        await snapshots.take(repositories.events);

        return result;
    }
}

function repositoriesOf(
    executor: Executor,
    settings: AnalyticsSettings,
    snapshots: PendingSnapshots,
    pack: ContentPack | undefined
): Repositories & { events: PgEventRepository } {
    const analytics = new PgAnalyticsRepository(executor, settings);

    return {
        accounts: new PgAccountRepository(executor),
        accountBans: new PgAccountBanRepository(executor),
        adminAudit: new PgAdminAuditRepository(executor),
        sessions: new PgSessionRepository(executor),
        identities: new PgIdentityRepository(executor),
        liveTickets: new PgLiveTicketRepository(executor),
        bases: new PgBaseRepository(executor, snapshots, analytics, pack),
        mapPoints: new PgMapPointRepository(executor),
        rallies: new PgRallyRepository(executor),
        reinforcements: new PgReinforcementRepository(executor),
        scouts: new PgScoutRepository(executor),
        transfers: new PgTransferRepository(executor),
        nodes: new PgNodeRepository(executor),
        attacks: new PgAttackRepository(executor),
        arrivals: new PgArrivalRepository(executor),
        alliances: new PgAllianceRepository(executor),
        allianceAnnouncements: new PgAllianceAnnouncementRepository(executor),
        allianceBrowser: new PgAllianceBrowserRepository(executor),
        allianceBuildHelp: new PgAllianceBuildHelpRepository(executor),
        allianceInvites: new PgAllianceInviteRepository(executor),
        chat: new PgChatRepository(executor),
        notifications: new PgNotificationRepository(executor),
        events: new PgEventRepository(executor, snapshots),
        powerLeaderboard: new PgPowerLeaderboardRepository(executor),
        worlds: new PgWorldRepository(executor),
        matches: new PgMatchRepository(executor),
        seasons: new PgSeasonRepository(executor),
        prizes: new PgPrizeRepository(executor),
        receipts: new PgReceiptRepository(executor),
        reports: new PgReportRepository(executor),
        actionKeys: new PgActionKeyRepository(executor),
        analytics,
    };
}
