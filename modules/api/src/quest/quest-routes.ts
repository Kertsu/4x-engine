import { z } from "zod";

import { ColonyParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const QuestParams = ColonyParams.extend({ questId: IdSchema });
const ClaimQuestStepRequest = z.object({ step: z.number().int().nonnegative() });

export function registerQuestRoutes({ app, services, callers }: RouteContext) {
    app.get("/colonies/:colonyId/quests", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);

        return { quests: await services.quests.getQuests(accountId, colonyId) };
    });

    app.post("/colonies/:colonyId/quests/:questId/claim", async (request) => {
        const { colonyId, questId } = QuestParams.parse(request.params);
        const { step } = ClaimQuestStepRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return services.quests.claimStep(accountId, colonyId, questId, step);
    });
}
