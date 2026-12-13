import type { BuildJob, Colony } from "../colony/colony.js";
import { currentBuildingLevels } from "../colony/economy.js";
import { speedUpQueuedJob } from "../colony/queue-speedup.js";
import type { ContentPack } from "../content/content-pack.js";
import { perkEffects } from "../item/perk.js";
import { currentResearchLevels } from "../research/research.js";
import { AllianceBuildHelpErrors } from "./alliance-build-help-errors.js";

export type BuildHelp = {
    requestId: string;
    requesterMembershipId: string;
    helperColonyIds: Array<string>;
};

export type UpgradeTarget = Pick<BuildJob, "buildingId" | "targetLevel">;

export type BuildHelpRequest = UpgradeTarget & {
    colonyId: string;
    endsAt: Date;
    help: BuildHelp;
};

export function requireAllianceBuildHelp(pack: ContentPack) {
    const settings = pack.colony.allianceBuildHelp;
    if (!settings) {
        throw AllianceBuildHelpErrors.ALLIANCE_BUILD_HELP_DISABLED();
    }
    return settings;
}

export function requestBuildHelp(
    colony: Colony,
    target: UpgradeTarget,
    request: Pick<BuildHelp, "requestId" | "requesterMembershipId">,
    now: Date
): { colony: Colony; request: BuildHelpRequest } {
    const index = colony.buildQueue.findIndex(
        (job) =>
            job.buildingId === target.buildingId &&
            job.targetLevel === target.targetLevel &&
            job.endsAt > now
    );
    const job = colony.buildQueue[index];
    if (!job) {
        throw AllianceBuildHelpErrors.UNKNOWN_ACTIVE_UPGRADE();
    }
    if (job.help?.requesterMembershipId === request.requesterMembershipId) {
        throw AllianceBuildHelpErrors.BUILD_HELP_ALREADY_REQUESTED();
    }

    const help = { ...request, helperColonyIds: job.help?.helperColonyIds ?? [] };
    return {
        colony: { ...colony, buildQueue: colony.buildQueue.with(index, { ...job, help }) },
        request: { ...target, colonyId: colony.id, endsAt: job.endsAt, help },
    };
}

export function helpBuildUpgrade(
    pack: ContentPack,
    settled: Colony,
    requestId: string,
    helperColonyId: string,
    now: Date
): Colony {
    const { secondsPerHelp, maxHelpers } = requireAllianceBuildHelp(pack);
    const index = settled.buildQueue.findIndex(
        (job) => job.help?.requestId === requestId && job.endsAt > now
    );
    const job = settled.buildQueue[index];
    if (!job?.help) {
        throw AllianceBuildHelpErrors.UNKNOWN_BUILD_HELP_REQUEST();
    }
    if (settled.id === helperColonyId) {
        throw AllianceBuildHelpErrors.BUILD_HELP_SELF();
    }
    if (job.help.helperColonyIds.includes(helperColonyId)) {
        throw AllianceBuildHelpErrors.BUILD_HELP_ALREADY_GIVEN();
    }
    if (job.help.helperColonyIds.length >= maxHelpers) {
        throw AllianceBuildHelpErrors.BUILD_HELP_LIMIT_REACHED();
    }

    const reductionSeconds = [
        ...currentBuildingLevels(pack, settled.buildings),
        ...currentResearchLevels(pack, settled.research),
        ...perkEffects(pack, settled, now),
    ].reduce((seconds, source) => seconds + (source.buildHelpBonusSeconds ?? 0), secondsPerHelp);
    const help = { ...job.help, helperColonyIds: [...job.help.helperColonyIds, helperColonyId] };
    return speedUpQueuedJob(
        pack,
        settled,
        "buildQueue",
        index,
        { ...job, help },
        reductionSeconds,
        now
    );
}
