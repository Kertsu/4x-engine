import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import {
    ArmySchema,
    BaseParams,
    IdSchema,
    MAX_COUNT_PER_REQUEST,
    SlotSchema,
    UuidOrTextSchema,
    UuidSchema,
} from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

const FoundBaseRequest = z.object({ worldId: UuidSchema.optional() }).optional();

/** `slot` may be left out for a building with one; core checks that the building has it. */
const StartBuildRequest = z.object({ buildingId: IdSchema, slot: SlotSchema.optional() });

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
            .union([
                z.object({
                    queue: z.enum(["build", "training", "heal", "research"]),
                    jobId: UuidOrTextSchema,
                }),
                z.object({ commanderId: IdSchema }),
            ])
            .optional(),
    })
    .optional();

const ChooseRoleRequest = z.object({ roleId: IdSchema });

/** Counts are checked by core, as for marches. */
const SetFormationRequest = z.object({ army: ArmySchema, defends: z.boolean() });

const FormationParams = BaseParams.extend({ slot: z.coerce.number().int() });

const ItemParams = BaseParams.extend({ itemId: IdSchema });

/** Founding and reading a base, and the commands that change it at home. */
export function registerBaseRoutes({ app, services, callers }: RouteContext) {
    const bases = services.bases;

    app.post("/bases", async (request, reply) => {
        const accountId = await callers.accountIdOf(request);
        const { worldId } = FoundBaseRequest.parse(request.body) ?? {};

        return reply.status(StatusCodes.CREATED).send(await bases.foundBase(accountId, worldId));
    });

    app.get("/bases/:baseId", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return bases.getBase(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/builds", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const order = StartBuildRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await bases.startUpgrade(accountId, baseId, order));
    });

    app.post("/bases/:baseId/research", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { researchId } = StartResearchRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await bases.startResearch(accountId, baseId, researchId));
    });

    app.post("/bases/:baseId/training", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { unitId, count } = UnitCountRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await bases.startTraining(accountId, baseId, unitId, count));
    });

    app.post("/bases/:baseId/heal", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const { unitId, count } = UnitCountRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await bases.startHeal(accountId, baseId, unitId, count));
    });

    app.post("/bases/:baseId/items/:itemId/use", async (request) => {
        const { baseId, itemId } = ItemParams.parse(request.params);
        const options = UseItemRequest.parse(request.body) ?? {};

        return bases.useItem(await callers.accountIdOf(request), baseId, itemId, options);
    });

    app.post("/bases/:baseId/role", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { roleId } = ChooseRoleRequest.parse(request.body);

        return bases.chooseRole(await callers.accountIdOf(request), baseId, roleId);
    });

    app.put("/bases/:baseId/formations/:slot", async (request) => {
        const { baseId, slot } = FormationParams.parse(request.params);
        const formation = SetFormationRequest.parse(request.body);

        return bases.setFormation(await callers.accountIdOf(request), baseId, slot, formation);
    });
}
