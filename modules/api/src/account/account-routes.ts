import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { adminActorOf, type RequireAdmin } from "../security/admin-access.js";
import type { RouteContext } from "../shared/route-context.js";

/** Longest device label. */
const MAX_DEVICE_LABEL_LENGTH = 64;

/** What the client calls the device, such as "Pixel 8". No control characters. */
export const DeviceLabelSchema = z
    .string()
    .trim()
    .min(1)
    .max(MAX_DEVICE_LABEL_LENGTH)
    .regex(/^\P{Cc}*$/u, "a device label has no control characters");

const CreateAccountRequest = z.object({
    deviceLabel: DeviceLabelSchema.optional(),
});

export function registerAccountRoutes({ app, services, callers, rateLimits }: RouteContext) {
    app.post("/accounts", async (request, reply) => {
        // Off is the answer whatever the body, so a client learns that first.
        services.accounts.requireDevAuth();
        const { deviceLabel } = CreateAccountRequest.parse(request.body ?? {});

        return reply
            .status(StatusCodes.CREATED)
            .send(
                await services.accounts.createAccount(
                    { deviceLabel },
                    rateLimits.newAccountsOf(request)
                )
            );
    });

    app.get("/accounts/me", async (request) =>
        services.accounts.getAccount(await callers.accountIdOf(request))
    );

    app.get("/accounts/me/bases", async (request) => ({
        bases: await services.bases.listBases(await callers.accountIdOf(request)),
    }));

    app.post("/accounts/me/deletion", async (request, reply) => {
        const accountId = await callers.accountIdOf(request);

        const { deletion, created } = await services.accountDeletions.schedule(accountId);
        return reply
            .status(created ? StatusCodes.CREATED : StatusCodes.OK)
            .send({ deletesAt: deletion.deletesAt.toISOString() });
    });

    app.delete("/accounts/me/deletion", async (request, reply) => {
        await services.accountDeletions.cancel(await callers.accountIdOf(request));
        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}

/** Longest ban reason code. */
const MAX_REASON_CODE_LENGTH = 64;

/** Longest note on a ban. */
const MAX_BAN_NOTE_LENGTH = 2000;

const AccountParams = z.object({ accountId: z.uuid() });

/** The most refunds a query names: an account never gets near it. */
const MAX_REFUND_COUNT = 2_147_483_647;

/** A whole number of refunds, written plainly. */
const RefundCount = z
    .string()
    .regex(/^[0-9]{1,10}$/, "a count is a whole number")
    .transform(Number)
    .pipe(z.number().max(MAX_REFUND_COUNT));

const ListByRefundsRequest = z.object({
    minRefunds: RefundCount.pipe(z.number().min(1)).default(1),
    /** The `next` of the page before: `<refundCount>/<account id>`. */
    after: z
        .string()
        .transform((cursor) => cursor.split("/"))
        .pipe(z.tuple([RefundCount, z.uuid()]))
        .optional(),
});

const BanAccountRequest = z.object({
    until: z.iso
        .datetime({ offset: true })
        .transform((time) => new Date(time))
        .nullish(),
    reasonCode: z
        .string()
        .max(MAX_REASON_CODE_LENGTH)
        .regex(
            /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/,
            "a reason code is lowercase letters and digits, joined by - _ or ."
        ),
    note: z.string().max(MAX_BAN_NOTE_LENGTH).nullish(),
});

/**
 * Bans, deletions and the lookup of accounts, for operators only (see
 * docs/content-pack/accounts.md#bans).
 */
export function registerAccountAdminRoutes(
    { app, services }: RouteContext,
    requireAdmin: RequireAdmin
) {
    app.post("/admin/accounts/:accountId/ban", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const actor = adminActorOf(request);
        const { accountId } = AccountParams.parse(request.params);
        const { until, reasonCode, note } = BanAccountRequest.parse(request.body);

        const { ban, created } = await services.accountAdmin.ban(actor, accountId, {
            until: until ?? null,
            reasonCode,
            note: note ?? null,
        });
        return reply.status(created ? StatusCodes.CREATED : StatusCodes.OK).send(ban);
    });

    app.get("/admin/accounts", async (request) => {
        requireAdmin(request.headers.authorization);
        adminActorOf(request);
        const { minRefunds, after } = ListByRefundsRequest.parse(request.query);

        const { accounts, next } = await services.accountAdmin.listByRefunds(
            minRefunds,
            after ? { refundCount: after[0], id: after[1] } : null
        );
        return { accounts, next: next && `${next.refundCount}/${next.id}` };
    });

    app.get("/admin/accounts/:accountId", async (request) => {
        requireAdmin(request.headers.authorization);
        adminActorOf(request);
        const { accountId } = AccountParams.parse(request.params);

        return services.accountAdmin.lookUp(accountId);
    });

    app.post("/admin/accounts/:accountId/deletion", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const actor = adminActorOf(request);
        const { accountId } = AccountParams.parse(request.params);

        const { deletion, created } = await services.accountAdmin.scheduleDeletion(
            actor,
            accountId
        );
        return reply
            .status(created ? StatusCodes.CREATED : StatusCodes.OK)
            .send({ deletesAt: deletion.deletesAt.toISOString() });
    });

    app.delete("/admin/accounts/:accountId/ban", async (request, reply) => {
        requireAdmin(request.headers.authorization);
        const actor = adminActorOf(request);
        const { accountId } = AccountParams.parse(request.params);

        await services.accountAdmin.lift(actor, accountId);
        return reply.status(StatusCodes.NO_CONTENT).send();
    });
}
