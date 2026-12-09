import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ArmySchema, ColonyParams, IdSchema, MAX_COUNT_PER_REQUEST } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const StartBuildRequest = z.object({ buildingId: IdSchema });

const StartResearchRequest = z.object({ researchId: IdSchema });

/** Training and healing both take a unit and a count. */
const UnitCountRequest = z.object({
    unitId: IdSchema,
    count: z.number().int().positive().max(MAX_COUNT_PER_REQUEST),
});

/** Same cap as training: one request uses at most this many items. */
const UseItemRequest = z
    .object({
        count: z.number().int().positive().max(MAX_COUNT_PER_REQUEST).optional(),
        target: z
            .object({
                queue: z.enum(["build", "training", "heal", "research"]),
                index: z.number().int().nonnegative(),
            })
            .optional(),
    })
    .optional();

const ChooseRoleRequest = z.object({ roleId: IdSchema });

/** Counts are checked by core, as for marches. */
const SetFormationRequest = z.object({ army: ArmySchema, defends: z.boolean() });

const FormationParams = ColonyParams.extend({ slot: z.coerce.number().int() });

const ItemParams = ColonyParams.extend({ itemId: IdSchema });

/** Founding and reading a colony, and the commands that change it at home. */
export function registerColonyRoutes({ app, services, callers }: RouteContext) {
    const colonies = services.colonies;

    app.post("/colonies", async (request, reply) => {
        const accountId = await callers.accountIdOf(request);

        return reply.status(StatusCodes.CREATED).send(await colonies.foundColony(accountId));
    });

    app.get("/colonies/:colonyId", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return colonies.getColony(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/builds", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { buildingId } = StartBuildRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await colonies.startUpgrade(accountId, colonyId, buildingId));
    });

    app.post("/colonies/:colonyId/research", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { researchId } = StartResearchRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await colonies.startResearch(accountId, colonyId, researchId));
    });

    app.post("/colonies/:colonyId/training", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { unitId, count } = UnitCountRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await colonies.startTraining(accountId, colonyId, unitId, count));
    });

    app.post("/colonies/:colonyId/heal", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { unitId, count } = UnitCountRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await colonies.startHeal(accountId, colonyId, unitId, count));
    });

    app.post("/colonies/:colonyId/items/:itemId/use", async (request) => {
        const { colonyId, itemId } = ItemParams.parse(request.params);
        const options = UseItemRequest.parse(request.body) ?? {};

        return colonies.useItem(await callers.accountIdOf(request), colonyId, itemId, options);
    });

    app.post("/colonies/:colonyId/role", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { roleId } = ChooseRoleRequest.parse(request.body);

        return colonies.chooseRole(await callers.accountIdOf(request), colonyId, roleId);
    });

    app.put("/colonies/:colonyId/formations/:slot", async (request) => {
        const { colonyId, slot } = FormationParams.parse(request.params);
        const formation = SetFormationRequest.parse(request.body);

        return colonies.setFormation(await callers.accountIdOf(request), colonyId, slot, formation);
    });
}
