import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { ColonyParams, MAX_NAME_LENGTH, NameSchema } from "../shared/requests.js";
import type { RouteContext } from "../shared/route-context.js";

/** Long enough for any pack's tag limit; the pack's rules decide the rest. */
const TagSchema = z.string().max(MAX_NAME_LENGTH);

const CreateAllianceRequest = z.object({ name: NameSchema, tag: TagSchema.optional() });

const JoinRequestRequest = z.object({ allianceId: z.uuid() });

const RequesterRequest = z.object({ colonyId: z.uuid() });

const KickMemberRequest = z.object({ colonyId: z.uuid() });

const SetRankRequest = z.object({ colonyId: z.uuid(), rankId: z.string() });

const SetTitleRequest = z.object({ colonyId: z.uuid(), titleId: z.string().nullable() });

const TransferLeadershipRequest = z.object({ colonyId: z.uuid() });

const SetDescriptionRequest = z.object({ description: z.string() });

const ChangeIdentityRequest = z.strictObject({
    name: NameSchema.optional(),
    tag: TagSchema.optional(),
});

const ListRewardsRequest = z.object({
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([z.iso.datetime(), z.uuid()]))
        .optional(),
});

const ClaimRewardsRequest = z.union([
    z.strictObject({ all: z.literal(true) }),
    z.strictObject({ stintId: z.uuid(), interval: z.number().int().positive() }),
]);

const AllianceParams = z.object({ allianceId: z.uuid() });

export function registerAllianceRoutes({ app, services, callers }: RouteContext) {
    const alliances = services.alliances;

    app.get("/colonies/:colonyId/alliance", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.getMembership(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/alliance", async (request, reply) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const identity = CreateAllianceRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return reply
            .status(StatusCodes.CREATED)
            .send(await alliances.createAlliance(accountId, colonyId, identity));
    });

    app.post("/colonies/:colonyId/alliance/request", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { allianceId } = JoinRequestRequest.parse(request.body);

        return alliances.requestToJoin(await callers.accountIdOf(request), colonyId, allianceId);
    });

    app.delete("/colonies/:colonyId/alliance/request", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.cancelRequest(await callers.accountIdOf(request), colonyId);
    });

    app.get("/colonies/:colonyId/alliance/requests", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.listRequests(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/alliance/approve", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: requesterColonyId } = RequesterRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.approveRequest(accountId, colonyId, requesterColonyId);
    });

    app.post("/colonies/:colonyId/alliance/reject", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: requesterColonyId } = RequesterRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.rejectRequest(accountId, colonyId, requesterColonyId);
    });

    app.post("/colonies/:colonyId/alliance/leave", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.leaveAlliance(await callers.accountIdOf(request), colonyId);
    });

    app.post("/colonies/:colonyId/alliance/kick", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: memberColonyId } = KickMemberRequest.parse(request.body);

        return alliances.kickMember(await callers.accountIdOf(request), colonyId, memberColonyId);
    });

    app.post("/colonies/:colonyId/alliance/rank", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: memberColonyId, rankId } = SetRankRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.setMemberRank(accountId, colonyId, memberColonyId, rankId);
    });

    app.post("/colonies/:colonyId/alliance/title", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: memberColonyId, titleId } = SetTitleRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.setMemberTitle(accountId, colonyId, memberColonyId, titleId);
    });

    app.post("/colonies/:colonyId/alliance/leader", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { colonyId: memberColonyId } = TransferLeadershipRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.transferLeadership(accountId, colonyId, memberColonyId);
    });

    app.put("/colonies/:colonyId/alliance/description", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { description } = SetDescriptionRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.setDescription(accountId, colonyId, description);
    });

    app.patch("/colonies/:colonyId/alliance/identity", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const changes = ChangeIdentityRequest.parse(request.body);
        const accountId = await callers.accountIdOf(request);

        return alliances.changeIdentity(accountId, colonyId, changes);
    });

    app.post("/colonies/:colonyId/alliance/disband", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);

        return alliances.disbandAlliance(await callers.accountIdOf(request), colonyId);
    });

    app.get("/colonies/:colonyId/alliance/rewards", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const { after } = ListRewardsRequest.parse(request.query);
        const cursor = after && { earnedAt: new Date(after[0]), stintId: after[1] };

        return services.allianceRewards.getRewards(
            await callers.accountIdOf(request),
            colonyId,
            cursor
        );
    });

    app.post("/colonies/:colonyId/alliance/rewards/claim", async (request) => {
        const { colonyId } = ColonyParams.parse(request.params);
        const selection = ClaimRewardsRequest.parse(request.body);

        return services.allianceRewards.claimRewards(
            await callers.accountIdOf(request),
            colonyId,
            selection
        );
    });

    app.get("/alliances/:allianceId", async (request) => {
        await callers.accountIdOf(request);
        const { allianceId } = AllianceParams.parse(request.params);

        return alliances.getAlliance(allianceId);
    });
}
