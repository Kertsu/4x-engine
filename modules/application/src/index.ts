import {
    DEFAULT_ACCOUNT_DELETION_GRACE_DAYS,
    enabledNotificationTriggers,
    MS_PER_DAY,
    type Authenticator,
    type UnitOfWork,
} from "@4x-engine/core";

import { AccountAdminService } from "./account/account-admin-service.js";
import { AccountDeletionService } from "./account/account-deletion-service.js";
import { AccountService } from "./account/account-service.js";
import { PlayerActions } from "./action/player-actions.js";
import { AdminAuditService } from "./admin/admin-audit-service.js";
import { AllianceAnnouncementService } from "./alliance-announcement/alliance-announcement-service.js";
import { AllianceBrowserService } from "./alliance-browser/alliance-browser-service.js";
import { AllianceBuildHelpService } from "./alliance-build-help/alliance-build-help-service.js";
import { AllianceInviteService } from "./alliance-invite/alliance-invite-service.js";
import { AllianceRewardService } from "./alliance/alliance-reward-service.js";
import { AllianceService } from "./alliance/alliance-service.js";
import { catchingUp } from "./arrival/arrival-catch-up.js";
import { ARRIVAL_KINDS } from "./arrival/arrival-kinds.js";
import { ArrivalService } from "./arrival/arrival-service.js";
import { BaseCommandRunner } from "./base/base-commands.js";
import { BaseService } from "./base/base-service.js";
import { listenForChat } from "./chat/chat-listeners.js";
import { ChatService } from "./chat/chat-service.js";
import { CommanderService } from "./commander/commander-service.js";
import { DropService } from "./drop/drop-service.js";
import { EventFreezeService } from "./event/event-freeze-service.js";
import { DEFAULT_EVENT_HISTORY_MS, EventService } from "./event/event-service.js";
import { GameTimeService } from "./game-time/game-time-service.js";
import { IdentityService } from "./identity/identity-service.js";
import { listenForLiveAlliance } from "./live/live-alliance-feed.js";
import { LivePublisher } from "./live/live-publisher.js";
import { LiveService } from "./live/live-service.js";
import { LiveTickets } from "./live/live-tickets.js";
import { MaintenanceService } from "./maintenance/maintenance-service.js";
import { PruneService } from "./maintenance/prune-service.js";
import { MapService } from "./map/map-service.js";
import { MarchService } from "./march/march-service.js";
import { NotificationDispatcher } from "./notification/notification-dispatcher.js";
import { listenForNotifications } from "./notification/notification-listeners.js";
import { NotificationOutbox } from "./notification/notification-outbox.js";
import { NotificationService } from "./notification/notification-service.js";
import { PowerLeaderboardService } from "./power/power-leaderboard-service.js";
import { PrizeService } from "./prize/prize-service.js";
import { ProfileService } from "./profile/profile-service.js";
import { QuestService } from "./quest/quest-service.js";
import { RallyService } from "./rally/rally-service.js";
import { ReceiptRefundService } from "./receipt/receipt-refund-service.js";
import { ReceiptService } from "./receipt/receipt-service.js";
import { ReinforcementService } from "./reinforcement/reinforcement-service.js";
import { ReportService } from "./report/report-service.js";
import { ScoutService } from "./scout/scout-service.js";
import { AccessTokens } from "./session/access-token.js";
import { DEFAULT_REFRESH_TOKEN_TTL_DAYS } from "./session/auth-settings.js";
import { SessionAuthenticator } from "./session/session-authenticator.js";
import { SessionService } from "./session/session-service.js";
import { DEFAULT_FREEZE_DELAY_MS } from "./shared/service-dependencies.js";
import type { ServiceDependencies } from "./shared/service-dependencies.js";
import { SignInService } from "./sign-in/sign-in-service.js";
import { StoreService } from "./store/store-service.js";
import { TransferService } from "./transfer/transfer-service.js";
import { VipService } from "./vip/vip-service.js";
import { WorldService } from "./world/world-service.js";

export * from "./account/account-admin-service.js";
export * from "./account/account-admin-view.js";
export * from "./account/account-ban-view.js";
export * from "./account/account-deletion-service.js";
export * from "./account/account-service.js";
export * from "./account/account-view.js";
export * from "./account/new-account-limit.js";
export * from "./admin/admin-audit-service.js";
export * from "./action/player-actions.js";
export * from "./alliance-announcement/alliance-announcement-service.js";
export * from "./alliance-announcement/alliance-announcement-view.js";
export * from "./alliance-browser/alliance-browser-service.js";
export * from "./alliance-browser/alliance-browser-view.js";
export * from "./alliance-build-help/alliance-build-help-service.js";
export * from "./alliance-invite/alliance-invite-service.js";
export * from "./alliance-invite/alliance-invite-view.js";
export * from "./alliance/alliance-reward-service.js";
export * from "./alliance/alliance-service.js";
export * from "./alliance/alliance-view.js";
export * from "./arrival/arrival-catch-up.js";
export * from "./arrival/arrival-guard.js";
export * from "./arrival/arrival-involvement.js";
export * from "./arrival/arrival-kinds.js";
export * from "./arrival/arrival-retries.js";
export * from "./arrival/arrival-service.js";
export * from "./arrival/arrival-view.js";
export * from "./base/base-commands.js";
export * from "./base/base-service.js";
export * from "./base/base-view.js";
export * from "./chat/chat-service.js";
export * from "./chat/chat-view.js";
export * from "./domain-event/domain-event-bus.js";
export * from "./domain-event/domain-events.js";
export * from "./drop/drop-service.js";
export * from "./drop/drop-view.js";
export * from "./event/event-freeze-service.js";
export * from "./event/event-service.js";
export * from "./event/event-view.js";
export * from "./game-time/game-time-service.js";
export * from "./game-time/game-time-view.js";
export * from "./identity/identity-service.js";
export * from "./identity/identity-view.js";
export * from "./world/world-service.js";
export * from "./live/live-alliance-feed.js";
export * from "./live/live-publisher.js";
export * from "./live/live-service.js";
export * from "./live/live-session-ends.js";
export { LiveTickets } from "./live/live-tickets.js";
export * from "./live/live-topics.js";
export * from "./live/live-view.js";
export * from "./maintenance/maintenance-service.js";
export * from "./maintenance/prune-service.js";
export * from "./power/power-leaderboard-service.js";
export * from "./power/power-leaderboard-view.js";
export * from "./prize/prize-service.js";
export * from "./prize/prize-view.js";
export * from "./profile/profile-service.js";
export * from "./profile/profile-view.js";
export * from "./map/map-service.js";
export * from "./map/map-view.js";
export * from "./march/attack-arrivals.js";
export * from "./march/node-arrivals.js";
export * from "./march/spawn-arrivals.js";
export * from "./march/march-service.js";
export * from "./notification/notification-dispatcher.js";
export * from "./notification/notification-listeners.js";
export * from "./notification/notification-service.js";
export * from "./notification/notification-view.js";
export * from "./quest/quest-service.js";
export * from "./quest/quest-view.js";
export * from "./rally/launch-arrivals.js";
export * from "./rally/rally-landing-arrivals.js";
export * from "./rally/rally-service.js";
export * from "./rally/rally-view.js";
export * from "./receipt/product-view.js";
export * from "./receipt/receipt-refund-service.js";
export { RefundReadings } from "./receipt/refund-readings.js";
export * from "./receipt/receipt-service.js";
export * from "./reinforcement/reinforcement-arrivals.js";
export * from "./reinforcement/reinforcement-service.js";
export * from "./reinforcement/reinforcement-view.js";
export * from "./receipt/receipt-view.js";
export * from "./report/report-service.js";
export * from "./report/report-view.js";
export * from "./session/auth-settings.js";
export * from "./session/session-authenticator.js";
export * from "./session/session-service.js";
export * from "./shared/safe-equals.js";
export * from "./shared/service-dependencies.js";
export * from "./sign-in/sign-in-service.js";
export * from "./scout/scout-arrivals.js";
export * from "./scout/scout-service.js";
export * from "./scout/scout-view.js";
export * from "./store/store-service.js";
export * from "./store/store-view.js";
export * from "./transfer/transfer-arrivals.js";
export * from "./transfer/transfer-service.js";
export * from "./transfer/transfer-view.js";
export * from "./commander/commander-service.js";
export * from "./vip/vip-service.js";
export * from "./vip/vip-view.js";

/** Every service the API calls, one per feature. */
export type Services = {
    actions: PlayerActions;
    /** Catches bases up on overdue arrivals, and lets operators see and end failing ones. */
    arrivals: ArrivalService;
    /** Tells who sent a request, from its access token. */
    authenticator: Authenticator;
    sessions: SessionService;
    identities: IdentityService;
    accounts: AccountService;
    /** Deletions of accounts that their players or operators ask for. */
    accountDeletions: AccountDeletionService;
    /** What operators do to accounts, under ADMIN_TOKEN. */
    accountAdmin: AccountAdminService;
    /** What operators changed. */
    adminAudit: AdminAuditService;
    /** Who may open the live socket, and its hello. */
    live: LiveService;
    bases: BaseService;
    profiles: ProfileService;
    marches: MarchService;
    rallies: RallyService;
    reinforcements: ReinforcementService;
    transfers: TransferService;
    scouts: ScoutService;
    reports: ReportService;
    gameTime: GameTimeService;
    map: MapService;
    alliances: AllianceService;
    allianceAnnouncements: AllianceAnnouncementService;
    allianceBrowser: AllianceBrowserService;
    allianceBuildHelp: AllianceBuildHelpService;
    allianceInvites: AllianceInviteService;
    allianceRewards: AllianceRewardService;
    chat: ChatService;
    notifications: NotificationService;
    /** Sends the pushes that are due; null without an adapter. */
    notificationDispatcher: NotificationDispatcher | null;
    events: EventService;
    freezer: EventFreezeService;
    powerLeaderboard: PowerLeaderboardService;
    prizes: PrizeService;
    quests: QuestService;
    worlds: WorldService;
    store: StoreService;
    drops: DropService;
    commanders: CommanderService;
    vip: VipService;
    signIn: SignInService;
    receipts: ReceiptService;
    refunds: ReceiptRefundService;
    maintenance: MaintenanceService;
};

/** Builds every service from the same dependencies. */
export function createServices({
    pack,
    packIdentity,
    clock,
    random,
    unitOfWork: anyWork,
    heavyReads: anyHeavyReads = anyWork,
    domainEvents,
    auth,
    eventHistoryMs = DEFAULT_EVENT_HISTORY_MS,
    freezeDelayMs = DEFAULT_FREEZE_DELAY_MS,
    receiptProviders = new Map(),
    refundPolls,
    identityProviders = new Map(),
    arrivals: { kinds = ARRIVAL_KINDS, isTemporary, ...arrivalOptions } = {},
    liveRelay,
    notificationAdapter,
    notificationSavesOn,
    notificationSources,
    onNotificationSourceFailure,
}: ServiceDependencies): Services {
    // On the unit of work as it is: it checks for itself which arrivals it may process.
    const arrivals = new ArrivalService(
        pack,
        clock,
        anyWork,
        arrivalOptions.domainEvents ?? domainEvents,
        kinds,
        { isTemporary }
    );
    const caughtUp = (work: UnitOfWork) => catchingUp(work, { clock, kinds, arrivals });
    const actions = new PlayerActions(pack, clock, caughtUp(anyWork), domainEvents);
    const unitOfWork = actions.otherWork;
    const heavyReads = actions.notInAnAction(caughtUp(anyHeavyReads));
    const commands = new BaseCommandRunner(pack, clock, actions);
    const events = new EventService(pack, clock, unitOfWork, heavyReads, actions, eventHistoryMs);
    const accessTokens = new AccessTokens(auth.secret);
    const sessions = new SessionService(clock, unitOfWork, domainEvents, accessTokens, auth);
    const accountDeletions = new AccountDeletionService(
        pack,
        clock,
        random,
        unitOfWork,
        domainEvents,
        sessions,
        auth.accountDeletionGraceDays ?? DEFAULT_ACCOUNT_DELETION_GRACE_DAYS
    );
    listenForChat(domainEvents);
    if (liveRelay) {
        listenForLiveAlliance(domainEvents, new LivePublisher(liveRelay), pack);
    }
    listenForNotifications(domainEvents, new NotificationOutbox(pack, clock), {
        // Pushes that nothing would send would only pile up.
        triggers: notificationAdapter ? enabledNotificationTriggers(pack) : [],
        sources: notificationSources,
        onSourceFailure: onNotificationSourceFailure,
    });
    const sessionLifetimeMs =
        (auth.refreshTokenTtlDays ?? DEFAULT_REFRESH_TOKEN_TTL_DAYS) * MS_PER_DAY;
    const refunds = new ReceiptRefundService(
        pack,
        clock,
        unitOfWork,
        receiptProviders,
        refundPolls
    );
    const freezer = new EventFreezeService(pack, clock, unitOfWork, refunds, freezeDelayMs);

    return {
        actions,
        arrivals,
        authenticator: new SessionAuthenticator(clock, unitOfWork, accessTokens),
        sessions,
        identities: new IdentityService(
            pack,
            clock,
            unitOfWork,
            domainEvents,
            actions,
            sessions,
            identityProviders
        ),
        accounts: new AccountService(
            clock,
            unitOfWork,
            domainEvents,
            sessions,
            auth.devAuth ?? false
        ),
        accountDeletions,
        accountAdmin: new AccountAdminService(
            clock,
            unitOfWork,
            domainEvents,
            sessions,
            accountDeletions
        ),
        adminAudit: new AdminAuditService(unitOfWork),
        live: new LiveService(clock, unitOfWork, new LiveTickets(auth.secret, clock)),
        bases: new BaseService(pack, clock, random, unitOfWork, actions, commands),
        profiles: new ProfileService(pack, clock, random, unitOfWork, commands),
        marches: new MarchService(pack, commands),
        rallies: new RallyService(pack, clock, unitOfWork, actions, commands),
        reinforcements: new ReinforcementService(pack, commands),
        transfers: new TransferService(pack, clock, unitOfWork, commands),
        scouts: new ScoutService(pack, clock, unitOfWork, commands),
        reports: new ReportService(pack, clock, unitOfWork, actions),
        gameTime: new GameTimeService(pack, clock),
        map: new MapService(pack, clock, unitOfWork, heavyReads),
        alliances: new AllianceService(pack, clock, unitOfWork, actions),
        allianceAnnouncements: new AllianceAnnouncementService(pack, clock, unitOfWork, actions),
        allianceBrowser: new AllianceBrowserService(pack, heavyReads),
        allianceBuildHelp: new AllianceBuildHelpService(pack, clock, unitOfWork, actions),
        allianceInvites: new AllianceInviteService(pack, clock, unitOfWork, actions),
        allianceRewards: new AllianceRewardService(pack, clock, unitOfWork, actions),
        chat: new ChatService(pack, clock, unitOfWork, actions),
        notifications: new NotificationService(pack, clock, unitOfWork, actions),
        notificationDispatcher: notificationAdapter
            ? new NotificationDispatcher(
                  pack,
                  packIdentity.hash,
                  clock,
                  unitOfWork,
                  notificationAdapter,
                  sessionLifetimeMs,
                  { savesOn: notificationSavesOn }
              )
            : null,
        events,
        freezer,
        powerLeaderboard: new PowerLeaderboardService(pack, heavyReads),
        prizes: new PrizeService(pack, clock, unitOfWork, actions),
        quests: new QuestService(pack, clock, unitOfWork, actions),
        worlds: new WorldService(pack, clock, unitOfWork, heavyReads, events, freezer),
        store: new StoreService(pack, clock, unitOfWork, commands),
        drops: new DropService(pack, unitOfWork),
        commanders: new CommanderService(pack, commands),
        vip: new VipService(pack, clock, unitOfWork, commands),
        signIn: new SignInService(pack, clock, unitOfWork, commands),
        receipts: new ReceiptService(pack, clock, unitOfWork, commands, receiptProviders),
        refunds,
        maintenance: new MaintenanceService(
            refunds,
            freezer,
            new PruneService(pack, clock, unitOfWork, eventHistoryMs, sessionLifetimeMs),
            accountDeletions
        ),
    };
}
