import { createHmac, timingSafeEqual } from "node:crypto";

import type { Services } from "@4x-engine/application";
import { CommonErrors, DomainError, type Authenticator, type ErrorKind } from "@4x-engine/core";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { StatusCodes } from "http-status-codes";
import { z } from "zod";

/**
 * Dev-only auth: the token is the account id signed with a server secret.
 * It proves who you are but never expires; replace it with a real Authenticator before launch.
 */
export class DevAuthenticator implements Authenticator {
    constructor(private secret: string) {}
    private sign(id: string) {
        return createHmac("sha256", this.secret).update(id).digest("base64url");
    }
    async issueToken(accountId: string) {
        return `${accountId}.${this.sign(accountId)}`;
    }
    async verify(token: string) {
        const [id, sig] = token.split(".");
        if (!id || !sig) {
            return null;
        }
        const expected = Buffer.from(this.sign(id));
        const given = Buffer.from(sig);
        return expected.length === given.length && timingSafeEqual(expected, given) ? id : null;
    }
}

/** HTTP is an API concern, so the mapping lives here; core only says what kind of failure it is. */
const STATUS: Record<ErrorKind, StatusCodes> = {
    invalid: StatusCodes.BAD_REQUEST,
    unauthorized: StatusCodes.UNAUTHORIZED,
    not_found: StatusCodes.NOT_FOUND,
    conflict: StatusCodes.CONFLICT,
    internal: StatusCodes.INTERNAL_SERVER_ERROR,
};

const CreateAccountBody = z.object({ name: z.string().min(1).max(64) });
const StartBuildBody = z.object({ buildingId: z.string().min(1) });
/** Caps one request so count × cost and count × seconds stay sane. */
const MAX_TRAIN_COUNT = 10_000;
const StartTrainingBody = z.object({
    unitId: z.string().min(1),
    count: z.number().int().positive().max(MAX_TRAIN_COUNT),
});
const StartResearchBody = z.object({ researchId: z.string().min(1) });
// Counts are checked by core so a bad count gets INVALID_COUNT like any other caller.
const armyBody = z.record(z.string().min(1), z.number());
const StartMarchBody = z.union([
    z.object({ spawnId: z.string().min(1), army: armyBody }),
    z.object({ nodeId: z.string().min(1), army: armyBody }),
    z.object({ colonyId: z.uuid(), army: armyBody }),
]);
const MAX_READ_IDS = 100;
const MarkReadBody = z.union([
    z.object({ ids: z.array(z.string().min(1)).max(MAX_READ_IDS) }),
    z.object({ all: z.literal(true) }),
]);
const ColonyParams = z.object({ colonyId: z.uuid() });
const CreateAllianceBody = z.object({ name: z.string().min(1).max(64) });
const JoinAllianceBody = z.object({ allianceId: z.uuid() });
const KickBody = z.object({ colonyId: z.uuid() });
const AllianceParams = z.object({ allianceId: z.uuid() });
/** Same cap as training: one request uses at most this many items. */
const MAX_USE_COUNT = MAX_TRAIN_COUNT;
const UseItemBody = z
    .object({
        count: z.number().int().positive().max(MAX_USE_COUNT).optional(),
        target: z
            .object({
                queue: z.enum(["build", "training", "heal", "research"]),
                index: z.number().int().nonnegative(),
            })
            .optional(),
    })
    .optional();
const ChooseRoleBody = z.object({ roleId: z.string().min(1) });
const SetFormationBody = z.object({
    // Counts are checked by core, as for marches.
    army: armyBody,
    defends: z.boolean(),
});
const FormationParams = z.object({ colonyId: z.uuid(), slot: z.coerce.number().int() });
const ItemParams = z.object({ colonyId: z.uuid(), itemId: z.string().min(1) });
const MarchParams = z.object({ colonyId: z.uuid(), marchId: z.string().min(1) });

export type ApiOptions = {
    logger?: boolean;
    /**
     * Enables `POST /maintenance/prune` for callers that send it as a bearer token. Without it
     * the route doesn't exist.
     */
    maintenanceToken?: string;
    /** How long past the point they are unneeded arrival rows are kept (default 24 h). */
    pruneMarginMs?: number;
};

export const DEFAULT_PRUNE_MARGIN_MS = 24 * 3_600_000;

export function buildApi(services: Services, opts: ApiOptions = {}): FastifyInstance {
    const app = Fastify({ logger: opts.logger ?? false });

    app.setErrorHandler((err, _req, reply) => {
        if (err instanceof DomainError) {
            return reply.status(STATUS[err.kind]).send({ error: err.code, message: err.message });
        }
        if (err instanceof z.ZodError) {
            return reply
                .status(StatusCodes.BAD_REQUEST)
                .send({ error: "BAD_REQUEST", message: z.prettifyError(err) });
        }
        app.log.error(err);
        return reply.status(StatusCodes.INTERNAL_SERVER_ERROR).send({ error: "INTERNAL" });
    });

    const accountOf = async (req: FastifyRequest) => {
        const header = req.headers.authorization ?? "";
        const id = header.startsWith("Bearer ")
            ? await services.auth.verify(header.slice(7))
            : null;
        if (!id) {
            throw CommonErrors.UNAUTHORIZED();
        }
        return id;
    };

    app.post("/accounts", async (req, reply) => {
        const { name } = CreateAccountBody.parse(req.body);
        return reply.status(StatusCodes.CREATED).send(await services.createAccount.execute(name));
    });

    app.post("/colonies", async (req, reply) => {
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.foundColony.execute(await accountOf(req)));
    });

    app.get("/colonies/:colonyId", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        return services.getColony.execute(await accountOf(req), colonyId);
    });

    app.post("/colonies/:colonyId/builds", async (req, reply) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { buildingId } = StartBuildBody.parse(req.body);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.startUpgrade.execute(await accountOf(req), colonyId, buildingId));
    });

    app.post("/colonies/:colonyId/research", async (req, reply) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { researchId } = StartResearchBody.parse(req.body);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.startResearch.execute(await accountOf(req), colonyId, researchId));
    });

    app.post("/colonies/:colonyId/training", async (req, reply) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { unitId, count } = StartTrainingBody.parse(req.body);
        return reply
            .status(StatusCodes.CREATED)
            .send(
                await services.startTraining.execute(await accountOf(req), colonyId, unitId, count)
            );
    });

    app.post("/colonies/:colonyId/heal", async (req, reply) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { unitId, count } = StartTrainingBody.parse(req.body);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.startHeal.execute(await accountOf(req), colonyId, unitId, count));
    });

    app.post("/colonies/:colonyId/marches", async (req, reply) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { army, ...to } = StartMarchBody.parse(req.body);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.startMarch.execute(await accountOf(req), colonyId, to, army));
    });

    // Only a walking recall is exposed; an instant one is core's hook for a future teleport.
    app.post("/colonies/:colonyId/marches/:marchId/recall", async (req) => {
        const { colonyId, marchId } = MarchParams.parse(req.params);
        return services.recallMarch.execute(await accountOf(req), colonyId, marchId);
    });

    app.post("/colonies/:colonyId/items/:itemId/use", async (req) => {
        const { colonyId, itemId } = ItemParams.parse(req.params);
        const use = UseItemBody.parse(req.body) ?? {};
        return services.useItem.execute(await accountOf(req), colonyId, itemId, use);
    });

    app.post("/colonies/:colonyId/role", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { roleId } = ChooseRoleBody.parse(req.body);
        return services.chooseRole.execute(await accountOf(req), colonyId, roleId);
    });

    app.put("/colonies/:colonyId/formations/:slot", async (req) => {
        const { colonyId, slot } = FormationParams.parse(req.params);
        const formation = SetFormationBody.parse(req.body);
        return services.setFormation.execute(await accountOf(req), colonyId, slot, formation);
    });

    app.get("/colonies/:colonyId/reports", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        return services.getReports.execute(await accountOf(req), colonyId);
    });

    app.post("/colonies/:colonyId/reports/read", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const body = MarkReadBody.parse(req.body);
        const ids = "all" in body ? "all" : body.ids;
        return services.markReportsRead.execute(await accountOf(req), colonyId, ids);
    });

    app.get("/colonies/:colonyId/alliance", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        return services.getMembership.execute(await accountOf(req), colonyId);
    });

    app.post("/colonies/:colonyId/alliance", async (req, reply) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { name } = CreateAllianceBody.parse(req.body);
        return reply
            .status(StatusCodes.CREATED)
            .send(await services.createAlliance.execute(await accountOf(req), colonyId, name));
    });

    app.post("/colonies/:colonyId/alliance/join", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const { allianceId } = JoinAllianceBody.parse(req.body);
        return services.joinAlliance.execute(await accountOf(req), colonyId, allianceId);
    });

    app.post("/colonies/:colonyId/alliance/leave", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        return services.leaveAlliance.execute(await accountOf(req), colonyId);
    });

    app.post("/colonies/:colonyId/alliance/kick", async (req) => {
        const { colonyId } = ColonyParams.parse(req.params);
        const body = KickBody.parse(req.body);
        return services.kickMember.execute(await accountOf(req), colonyId, body.colonyId);
    });

    app.get("/alliances/:allianceId", async (req) => {
        await accountOf(req);
        const { allianceId } = AllianceParams.parse(req.params);
        return services.getAlliance.execute(allianceId);
    });

    app.get("/map", async (req) => {
        await accountOf(req);
        return services.getMap.execute();
    });

    const token = opts.maintenanceToken;
    if (token) {
        app.post("/maintenance/prune", async (req) => {
            const given = Buffer.from(req.headers.authorization ?? "");
            const want = Buffer.from(`Bearer ${token}`);
            if (given.length !== want.length || !timingSafeEqual(given, want)) {
                throw CommonErrors.UNAUTHORIZED();
            }
            return services.pruneArrivals.execute(opts.pruneMarginMs ?? DEFAULT_PRUNE_MARGIN_MS);
        });
    }

    return app;
}
