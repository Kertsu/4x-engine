import type { BuildJob, Base } from "../base/base.js";
import { currentBuildingLevels } from "../base/economy.js";
import { speedUpQueuedJob } from "../base/queue-speedup.js";
import type { ContentPack } from "../content/content-pack.js";
import { perkEffects } from "../item/perk.js";
import { currentResearchLevels } from "../research/research.js";
import { AllianceBuildHelpErrors } from "./alliance-build-help-errors.js";

export type BuildHelp = {
    requestId: string;
    requesterMembershipId: string;
    helperBaseIds: Array<string>;
};

export type UpgradeTarget = Pick<BuildJob, "buildingId" | "targetLevel">;

export type BuildHelpRequest = UpgradeTarget & {
    baseId: string;
    endsAt: Date;
    help: BuildHelp;
};

export function requireAllianceBuildHelp(pack: ContentPack) {
    const settings = pack.base.allianceBuildHelp;
    if (!settings) {
        throw AllianceBuildHelpErrors.ALLIANCE_BUILD_HELP_DISABLED();
    }
    return settings;
}

export function requestBuildHelp(
    base: Base,
    target: UpgradeTarget,
    request: Pick<BuildHelp, "requestId" | "requesterMembershipId">,
    now: Date
): { base: Base; request: BuildHelpRequest } {
    const index = base.buildQueue.findIndex(
        (job) =>
            job.buildingId === target.buildingId &&
            job.targetLevel === target.targetLevel &&
            job.endsAt > now
    );
    const job = base.buildQueue[index];
    if (!job) {
        throw AllianceBuildHelpErrors.UNKNOWN_ACTIVE_UPGRADE();
    }
    if (job.help?.requesterMembershipId === request.requesterMembershipId) {
        throw AllianceBuildHelpErrors.BUILD_HELP_ALREADY_REQUESTED();
    }

    const help = { ...request, helperBaseIds: job.help?.helperBaseIds ?? [] };
    return {
        base: { ...base, buildQueue: base.buildQueue.with(index, { ...job, help }) },
        request: { ...target, baseId: base.id, endsAt: job.endsAt, help },
    };
}

export function helpBuildUpgrade(
    pack: ContentPack,
    settled: Base,
    requestId: string,
    helperBaseId: string,
    now: Date
): Base {
    const { secondsPerHelp, maxHelpers } = requireAllianceBuildHelp(pack);
    const index = settled.buildQueue.findIndex(
        (job) => job.help?.requestId === requestId && job.endsAt > now
    );
    const job = settled.buildQueue[index];
    if (!job?.help) {
        throw AllianceBuildHelpErrors.UNKNOWN_BUILD_HELP_REQUEST();
    }
    if (settled.id === helperBaseId) {
        throw AllianceBuildHelpErrors.BUILD_HELP_SELF();
    }
    if (job.help.helperBaseIds.includes(helperBaseId)) {
        throw AllianceBuildHelpErrors.BUILD_HELP_ALREADY_GIVEN();
    }
    if (job.help.helperBaseIds.length >= maxHelpers) {
        throw AllianceBuildHelpErrors.BUILD_HELP_LIMIT_REACHED();
    }

    const reductionSeconds = [
        ...currentBuildingLevels(pack, settled.buildings),
        ...currentResearchLevels(pack, settled.research),
        ...perkEffects(pack, settled, now),
    ].reduce((seconds, source) => seconds + (source.buildHelpBonusSeconds ?? 0), secondsPerHelp);
    const help = { ...job.help, helperBaseIds: [...job.help.helperBaseIds, helperBaseId] };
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
