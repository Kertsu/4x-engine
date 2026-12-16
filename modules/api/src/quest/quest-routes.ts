import { z } from "zod";

import { BaseParams, IdSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const QuestParams = BaseParams.extend({ questId: IdSchema });
const ClaimQuestStepRequest = z.object({ step: z.number().int().nonnegative() });

export function registerQuestRoutes({ app, services, callers }: RouteContext) {
    app.get("/bases/:baseId/quests", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const accountId = await callers.accountIdOf(request);

        return { quests: await services.quests.getQuests(accountId, baseId) };
    });

    app.post("/bases/:baseId/quests/:questId/claim", async (request) => {
        const { baseId, questId } = QuestParams.parse(request.params);
        const { step } = ClaimQuestStepRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return services.quests.claimStep(accountId, baseId, questId, step);
    });
}
