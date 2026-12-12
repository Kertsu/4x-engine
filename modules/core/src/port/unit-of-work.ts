import type { AccountRepository } from "../account/account-repository.js";
import type { AllianceAnnouncementRepository } from "../alliance-announcement/alliance-announcement-repository.js";
import type { AllianceBuildHelpRepository } from "../alliance-build-help/alliance-build-help-repository.js";
import type { AllianceRepository } from "../alliance/alliance-repository.js";
import type { AttackRepository } from "../attack/attack-repository.js";
import type { ColonyRepository } from "../colony/colony-repository.js";
import type { EventRepository } from "../event/event-repository.js";
import type { NodeRepository } from "../gather/node-repository.js";
import type { MatchRepository } from "../group/match-repository.js";
import type { SeasonRepository } from "../group/season-repository.js";
import type { SpawnRepository } from "../map/spawn-repository.js";
import type { RallyRepository } from "../rally/rally-repository.js";
import type { ReceiptRepository } from "../receipt/receipt-repository.js";
import type { ReinforcementRepository } from "../reinforcement/reinforcement-repository.js";
import type { TransferRepository } from "../transfer/transfer-repository.js";

export type Repositories = {
    accounts: AccountRepository;
    colonies: ColonyRepository;
    spawns: SpawnRepository;
    rallies: RallyRepository;
    reinforcements: ReinforcementRepository;
    transfers: TransferRepository;
    nodes: NodeRepository;
    attacks: AttackRepository;
    alliances: AllianceRepository;
    allianceAnnouncements: AllianceAnnouncementRepository;
    allianceBuildHelp: AllianceBuildHelpRepository;
    events: EventRepository;
    matches: MatchRepository;
    seasons: SeasonRepository;
    receipts: ReceiptRepository;
};

export type Work<T> = (repositories: Repositories) => Promise<T>;

/**
 * Runs a use case's reads and writes in one database transaction: all of its writes commit
 * together or none do. Repositories are only reachable through it, so no write can bypass it.
 */
export type UnitOfWork = {
    run<T>(work: Work<T>): Promise<T>;
    /**
     * Like run, but no other unit of work overlaps it: it waits for those in progress, and new
     * ones wait for it. For pruning, and writes that must commit before a replay can cross their
     * effective time (transfers, rally, reinforcement and membership changes). Keep it short.
     */
    runAlone<T>(work: Work<T>): Promise<T>;
};
