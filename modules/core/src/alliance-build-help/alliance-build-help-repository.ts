import type { BuildHelpRequest } from "./alliance-build-help.js";

export type AllianceBuildHelpRepository = {
    listActive(allianceId: string, now: Date): Promise<Array<BuildHelpRequest>>;
    findActive(allianceId: string, requestId: string, now: Date): Promise<BuildHelpRequest | null>;
};
