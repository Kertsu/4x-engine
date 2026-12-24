import { JOIN_POLICIES } from "@4x-engine/core";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import {
    BaseParams,
    CursorTimeSchema,
    MAX_NAME_LENGTH,
    NameSchema,
    UuidSchema,
} from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** Long enough for any pack's tag limit; the pack's rules decide the rest. */
const TagSchema = z.string().max(MAX_NAME_LENGTH);

const CreateAllianceRequest = z.object({ name: NameSchema, tag: TagSchema.optional() });

const JoinRequestRequest = z.object({ allianceId: UuidSchema });

const JoinAllianceRequest = z.object({ allianceId: UuidSchema });

const RequesterRequest = z.object({ baseId: UuidSchema });

const KickMemberRequest = z.object({ baseId: UuidSchema });

const SetRankRequest = z.object({ baseId: UuidSchema, rankId: z.string() });

const SetTitleRequest = z.object({ baseId: UuidSchema, titleId: z.string().nullable() });

const TransferLeadershipRequest = z.object({ baseId: UuidSchema });

const SetDescriptionRequest = z.object({ description: z.string() });

const ChangeIdentityRequest = z.strictObject({
    name: NameSchema.optional(),
    tag: TagSchema.optional(),
});

const ChangeJoinSettingsRequest = z.strictObject({
    joinPolicy: z.enum(JOIN_POLICIES).optional(),
    requirements: z
        .strictObject({ minPower: z.number().int().nonnegative().nullable().optional() })
        .optional(),
});

const ListRewardsRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([CursorTimeSchema, UuidSchema]))
        .optional(),
});

const ClaimRewardsRequest = z.union([
    z.strictObject({ all: z.literal(true) }),
    z.strictObject({ stintId: UuidSchema, interval: z.number().int().positive() }),
]);

const AllianceParams = z.object({ allianceId: UuidSchema });

export function registerAllianceRoutes({ app, services, callers }: RouteContext) {
    const alliances = services.alliances;

    app.get("/bases/:baseId/alliance", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return alliances.getMembership(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/alliance", async (request, reply) => {
        const { baseId } = BaseParams.parse(request.params);
        const identity = CreateAllianceRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await alliances.createAlliance(accountId, baseId, identity));
    });

    app.post("/bases/:baseId/alliance/join", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { allianceId } = JoinAllianceRequest.parse(request.body);

        return alliances.joinOpenAlliance(await callers.accountIdOf(request), baseId, allianceId);
    });

    app.post("/bases/:baseId/alliance/request", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { allianceId } = JoinRequestRequest.parse(request.body);

        return alliances.requestToJoin(await callers.accountIdOf(request), baseId, allianceId);
    });

    app.delete("/bases/:baseId/alliance/request", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return alliances.cancelRequest(await callers.accountIdOf(request), baseId);
    });

    app.get("/bases/:baseId/alliance/requests", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return alliances.listRequests(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/alliance/approve", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: requesterBaseId } = RequesterRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.approveRequest(accountId, baseId, requesterBaseId);
    });

    app.post("/bases/:baseId/alliance/reject", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: requesterBaseId } = RequesterRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.rejectRequest(accountId, baseId, requesterBaseId);
    });

    app.post("/bases/:baseId/alliance/leave", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return alliances.leaveAlliance(await callers.accountIdOf(request), baseId);
    });

    app.post("/bases/:baseId/alliance/kick", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: memberBaseId } = KickMemberRequest.parse(request.body);

        return alliances.kickMember(await callers.accountIdOf(request), baseId, memberBaseId);
    });

    app.post("/bases/:baseId/alliance/rank", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: memberBaseId, rankId } = SetRankRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.setMemberRank(accountId, baseId, memberBaseId, rankId);
    });

    app.post("/bases/:baseId/alliance/title", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: memberBaseId, titleId } = SetTitleRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.setMemberTitle(accountId, baseId, memberBaseId, titleId);
    });

    app.post("/bases/:baseId/alliance/leader", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { baseId: memberBaseId } = TransferLeadershipRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.transferLeadership(accountId, baseId, memberBaseId);
    });

    app.put("/bases/:baseId/alliance/description", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { description } = SetDescriptionRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.setDescription(accountId, baseId, description);
    });

    app.patch("/bases/:baseId/alliance/identity", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const changes = ChangeIdentityRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.changeIdentity(accountId, baseId, changes);
    });

    app.patch("/bases/:baseId/alliance/join-settings", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const changes = ChangeJoinSettingsRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.changeJoinSettings(accountId, baseId, changes);
    });

    app.post("/bases/:baseId/alliance/disband", async (request) => {
        const { baseId } = BaseParams.parse(request.params);

        return alliances.disbandAlliance(await callers.accountIdOf(request), baseId);
    });

    app.get("/bases/:baseId/alliance/rewards", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const { after } = ListRewardsRequest.parse(request.query);
        const cursor = after && { earnedAt: after[0], stintId: after[1] };

        return services.allianceRewards.getRewards(
            await callers.accountIdOf(request),
            baseId,
            cursor
        );
    });

    app.post("/bases/:baseId/alliance/rewards/claim", async (request) => {
        const { baseId } = BaseParams.parse(request.params);
        const selection = ClaimRewardsRequest.parse(request.body);

        return services.allianceRewards.claimRewards(
            await callers.accountIdOf(request),
            baseId,
            selection
        );
    });

    app.get("/alliances/:allianceId", async (request) => {
        await callers.accountIdOf(request);
        const { allianceId } = AllianceParams.parse(request.params);

        return alliances.getAlliance(allianceId);
    });
}
