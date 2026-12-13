import { AccountService } from "./account/account-service.js";
import { AllianceAnnouncementService } from "./alliance-announcement/alliance-announcement-service.js";
import { AllianceBuildHelpService } from "./alliance-build-help/alliance-build-help-service.js";
import { AllianceRewardService } from "./alliance/alliance-reward-service.js";
import { AllianceService } from "./alliance/alliance-service.js";
import { ColonyCommandRunner } from "./colony/colony-commands.js";
import { ColonyService } from "./colony/colony-service.js";
import { EventService } from "./event/event-service.js";
import { GroupService } from "./group/group-service.js";
import { MaintenanceService } from "./maintenance/maintenance-service.js";
import { PruneService } from "./maintenance/prune-service.js";
import { MapService } from "./map/map-service.js";
import { MarchService } from "./march/march-service.js";
import { ProfileService } from "./profile/profile-service.js";
import { QuestService } from "./quest/quest-service.js";
import { RallyService } from "./rally/rally-service.js";
import { ReceiptRefundService } from "./receipt/receipt-refund-service.js";
import { ReceiptService } from "./receipt/receipt-service.js";
import { ReinforcementService } from "./reinforcement/reinforcement-service.js";
import { ReportService } from "./report/report-service.js";
import { ScoutService } from "./scout/scout-service.js";
import type { ServiceDependencies } from "./shared/service-dependencies.js";
import { SignInService } from "./sign-in/sign-in-service.js";
import { StoreService } from "./store/store-service.js";
import { TransferService } from "./transfer/transfer-service.js";
import { VipService } from "./vip/vip-service.js";

export * from "./account/account-service.js";
export * from "./alliance-announcement/alliance-announcement-service.js";
export * from "./alliance-announcement/alliance-announcement-view.js";
export * from "./alliance-build-help/alliance-build-help-service.js";
export * from "./alliance/alliance-reward-service.js";
export * from "./alliance/alliance-service.js";
export * from "./alliance/alliance-view.js";
export * from "./colony/colony-commands.js";
export * from "./colony/colony-service.js";
export * from "./colony/colony-view.js";
export * from "./event/event-service.js";
export * from "./event/event-view.js";
export * from "./group/group-service.js";
export * from "./maintenance/maintenance-service.js";
export * from "./maintenance/prune-service.js";
export * from "./profile/profile-service.js";
export * from "./profile/profile-view.js";
export * from "./map/map-service.js";
export * from "./map/map-view.js";
export * from "./march/march-service.js";
export * from "./quest/quest-service.js";
export * from "./quest/quest-view.js";
export * from "./rally/rally-service.js";
export * from "./rally/rally-view.js";
export * from "./receipt/receipt-service.js";
export * from "./reinforcement/reinforcement-service.js";
export * from "./reinforcement/reinforcement-view.js";
export * from "./receipt/receipt-view.js";
export * from "./report/report-service.js";
export * from "./report/report-view.js";
export * from "./shared/service-dependencies.js";
export * from "./sign-in/sign-in-service.js";
export * from "./scout/scout-service.js";
export * from "./scout/scout-view.js";
export * from "./store/store-service.js";
export * from "./store/store-view.js";
export * from "./transfer/transfer-service.js";
export * from "./transfer/transfer-view.js";
export * from "./vip/vip-service.js";
export * from "./vip/vip-view.js";

/** Every service the API calls, one per feature. */
export type Services = {
    accounts: AccountService;
    colonies: ColonyService;
    profiles: ProfileService;
    marches: MarchService;
    rallies: RallyService;
    reinforcements: ReinforcementService;
    transfers: TransferService;
    scouts: ScoutService;
    reports: ReportService;
    map: MapService;
    alliances: AllianceService;
    allianceAnnouncements: AllianceAnnouncementService;
    allianceBuildHelp: AllianceBuildHelpService;
    allianceRewards: AllianceRewardService;
    events: EventService;
    quests: QuestService;
    groups: GroupService;
    store: StoreService;
    vip: VipService;
    signIn: SignInService;
    receipts: ReceiptService;
    maintenance: MaintenanceService;
};

/** Builds every service from the same dependencies. */
export function createServices({
    pack,
    clock,
    unitOfWork,
    authenticator,
    receiptProviders = new Map(),
}: ServiceDependencies): Services {
    const commands = new ColonyCommandRunner(pack, clock, unitOfWork);
    const events = new EventService(pack, clock, unitOfWork);

    return {
        accounts: new AccountService(clock, unitOfWork, authenticator),
        colonies: new ColonyService(pack, clock, unitOfWork, commands),
        profiles: new ProfileService(pack, clock, unitOfWork, commands),
        marches: new MarchService(pack, commands),
        rallies: new RallyService(pack, clock, unitOfWork, commands),
        reinforcements: new ReinforcementService(pack, commands),
        transfers: new TransferService(pack, clock, unitOfWork, commands),
        scouts: new ScoutService(pack, clock, unitOfWork, commands),
        reports: new ReportService(pack, clock, unitOfWork),
        map: new MapService(pack, clock, unitOfWork),
        alliances: new AllianceService(pack, clock, unitOfWork),
        allianceAnnouncements: new AllianceAnnouncementService(pack, clock, unitOfWork),
        allianceBuildHelp: new AllianceBuildHelpService(pack, clock, unitOfWork),
        allianceRewards: new AllianceRewardService(pack, clock, unitOfWork),
        events,
        quests: new QuestService(pack, clock, unitOfWork),
        groups: new GroupService(pack, clock, unitOfWork, events),
        store: new StoreService(pack, clock, unitOfWork, commands),
        vip: new VipService(pack, clock, unitOfWork, commands),
        signIn: new SignInService(pack, clock, unitOfWork, commands),
        receipts: new ReceiptService(pack, clock, unitOfWork, receiptProviders),
        maintenance: new MaintenanceService(
            new ReceiptRefundService(pack, clock, unitOfWork, receiptProviders),
            events,
            new PruneService(pack, clock, unitOfWork)
        ),
    };
}
