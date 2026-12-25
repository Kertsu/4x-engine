import type { AccountBanRepository } from "../account/account-ban-repository.js";
import type { AccountRepository } from "../account/account-repository.js";
import type { ActionKeyRepository } from "../action/action-key-repository.js";
import type { AdminAuditRepository } from "../admin/admin-audit-repository.js";
import type { AllianceAnnouncementRepository } from "../alliance-announcement/alliance-announcement-repository.js";
import type { AllianceBrowserRepository } from "../alliance-browser/alliance-browser-repository.js";
import type { AllianceBuildHelpRepository } from "../alliance-build-help/alliance-build-help-repository.js";
import type { AllianceInviteRepository } from "../alliance-invite/alliance-invite-repository.js";
import type { AllianceRepository } from "../alliance/alliance-repository.js";
import type { AnalyticsRepository } from "../analytics/analytics-repository.js";
import type { ArrivalRepository } from "../arrival/arrival-repository.js";
import type { AttackRepository } from "../attack/attack-repository.js";
import type { BaseRepository } from "../base/base-repository.js";
import type { ChatRepository } from "../chat/chat-repository.js";
import type { EventRepository } from "../event/event-repository.js";
import type { NodeRepository } from "../gather/node-repository.js";
import type { IdentityRepository } from "../identity/identity-repository.js";
import type { LiveTicketRepository } from "../live/live-ticket-repository.js";
import type { MapPointRepository } from "../map/map-point-repository.js";
import type { NotificationRepository } from "../notification/notification-repository.js";
import type { PowerLeaderboardRepository } from "../power/power-leaderboard-repository.js";
import type { PrizeRepository } from "../prize/prize-repository.js";
import type { RallyRepository } from "../rally/rally-repository.js";
import type { ReceiptRepository } from "../receipt/receipt-repository.js";
import type { ReinforcementRepository } from "../reinforcement/reinforcement-repository.js";
import type { ReportRepository } from "../report/report-repository.js";
import type { ScoutRepository } from "../scout/scout-repository.js";
import type { SessionRepository } from "../session/session-repository.js";
import type { TransferRepository } from "../transfer/transfer-repository.js";
import type { MatchRepository } from "../world/match-repository.js";
import type { SeasonRepository } from "../world/season-repository.js";
import type { WorldRepository } from "../world/world-repository.js";

export type Repositories = {
    accounts: AccountRepository;
    accountBans: AccountBanRepository;
    adminAudit: AdminAuditRepository;
    sessions: SessionRepository;
    identities: IdentityRepository;
    liveTickets: LiveTicketRepository;
    bases: BaseRepository;
    mapPoints: MapPointRepository;
    rallies: RallyRepository;
    reinforcements: ReinforcementRepository;
    scouts: ScoutRepository;
    transfers: TransferRepository;
    nodes: NodeRepository;
    attacks: AttackRepository;
    arrivals: ArrivalRepository;
    alliances: AllianceRepository;
    allianceAnnouncements: AllianceAnnouncementRepository;
    allianceBrowser: AllianceBrowserRepository;
    allianceBuildHelp: AllianceBuildHelpRepository;
    allianceInvites: AllianceInviteRepository;
    chat: ChatRepository;
    notifications: NotificationRepository;
    events: EventRepository;
    powerLeaderboard: PowerLeaderboardRepository;
    worlds: WorldRepository;
    matches: MatchRepository;
    seasons: SeasonRepository;
    prizes: PrizeRepository;
    receipts: ReceiptRepository;
    reports: ReportRepository;
    actionKeys: ActionKeyRepository;
    analytics: AnalyticsRepository;
};

export type Work<T> = (repositories: Repositories) => Promise<T>;

/**
 * Thrown by work that has to start over, such as when it finds, once it has its locks, that it
 * needs others. The unit of work saves nothing, gives the locks back and runs the work again.
 */
export class RetryWork extends Error {}

/**
 * Runs a use case's reads and writes in one database transaction: all of its writes commit
 * together or none do. Repositories are only reachable through it, so no write can bypass it.
 *
 * Every method holds one database connection until it ends, so never start one inside another.
 * Each throws `SERVER_BUSY` when the work hits a time limit or the database can't be reached;
 * nothing was saved then. A connection lost while committing is thrown as it is, because the
 * commit may have gone through. Nothing here tries again after either. Only RetryWork, thrown by
 * the work itself, runs it again in a fresh transaction. Work that catches the error of a failed
 * query and returns all the same fails too: the database rolls such a commit back.
 */
export type UnitOfWork = {
    run<T>(work: Work<T>): Promise<T>;
    /**
     * Like run, but without the work lock, so it neither waits for `runAlone` and `tryAlone` nor
     * holds them up. Only for short work that nothing done alone changes or reads: the check of
     * the session on every request, the read of an identity by a sign-in that may create no
     * account, which takes no lock, and the dispatcher's claims and saves of push notifications.
     */
    runWithoutWorkLock<T>(work: Work<T>): Promise<T>;
    /**
     * Like run, with the longer transaction limit, which one query may use up. For maintenance and
     * for freezing an event's rankings, whoever starts them.
     */
    runLong<T>(work: Work<T>): Promise<T>;
    /**
     * Like run, but no other unit of work overlaps it: it waits for those in progress, and new
     * ones wait for it. For receipt refunds. It may run as long as runLong, but keep it short:
     * every request waits meanwhile.
     */
    runAlone<T>(work: Work<T>): Promise<T>;
    /**
     * Like runAlone, but gives up and returns null when the work in progress hasn't ended after
     * about a second, because requests already queue behind the wait. For pruning, which can
     * always be left to the next pass.
     */
    tryAlone<T>(work: Work<T>): Promise<T | null>;
};

/** Work that may keep its locks when it fails; see NotingUnitOfWork. */
export type NotedWork<T> = (
    repositories: Repositories,
    keepLocks: () => Promise<void>
) => Promise<T>;

/** What to save of work that failed with `error`, in place of what it did. */
export type FailureNote<T> = (error: unknown, repositories: Repositories) => Promise<T>;

/** A unit of work that can also save that its work failed, before anyone else gets its locks. */
export type NotingUnitOfWork = UnitOfWork & {
    /**
     * Like run, for work whose failure has to be saved before anyone else can begin the same work.
     * The work calls `keepLocks` once, when it holds its locks and has changed nothing yet. When it
     * fails after that, all it did since is undone, and `note` runs in the same transaction, which
     * still holds those locks: what it writes is committed, and what it returns is the result. It
     * gets the error as run would throw it, so a time limit as `SERVER_BUSY`. When it throws,
     * nothing is saved, and that is thrown.
     *
     * So that the note comes before the limits on the whole transaction and on an idle one, the
     * work after `keepLocks` is over a little before them. It can't be stopped, but nothing it
     * still asks of the database is done.
     *
     * Work that fails before `keepLocks`, or whose transaction is gone all the same (its connection
     * was lost, or this process stood still past a limit), throws as in run, without a note.
     */
    runNoting<T>(work: NotedWork<T>, note: FailureNote<T>): Promise<T>;
};
