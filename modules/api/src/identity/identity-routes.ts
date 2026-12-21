import { StatusCodes } from "http-status-codes";
import { z } from "zod";

import { DeviceLabelSchema } from "../account/account-routes.js";
import type { RouteContext } from "../shared/route-context.js";

/**
 * The largest body of a sign-in or a link. Far more than any credential needs (an ID token has a
 * few kilobytes), and a stranger can't make the server parse megabytes.
 */
const MAX_CREDENTIAL_BODY_BYTES = 16 * 1024;

/** Longest name of a provider. */
const MAX_PROVIDER_LENGTH = 32;

/** A provider's name, such as "guest". Never repeated in an answer. */
const ProviderSchema = z
    .string()
    .min(1)
    .max(MAX_PROVIDER_LENGTH)
    .regex(/^[a-z0-9-]+$/, "a provider is a lowercase name");

/** Whatever the provider takes; it checks it, and nothing else reads it. */
const SignInRequest = z.object({
    provider: ProviderSchema,
    credential: z.unknown(),
    deviceLabel: DeviceLabelSchema.optional(),
});

const LinkRequest = z.object({ provider: ProviderSchema, credential: z.unknown() });

const IdentityParams = z.object({ provider: ProviderSchema });

const UnlinkQuery = z.object({ confirm: z.enum(["true", "false"]).optional() });

/**
 * Signing in, linking and unlinking identities. Sign-in takes no Idempotency-Key and no access
 * token (see action-keys.ts); linking and unlinking take both.
 */
export function registerIdentityRoutes({ app, services, callers, rateLimits }: RouteContext) {
    app.post("/auth/sign-in", { bodyLimit: MAX_CREDENTIAL_BODY_BYTES }, async (request, reply) => {
        const { provider, credential, deviceLabel } = SignInRequest.parse(request.body);
        const { created, deletesAt, ...signedIn } = await services.identities.signIn(
            provider,
            credential,
            { deviceLabel },
            rateLimits.newAccountsOf(request)
        );

        // Not an error: the player signed in, and may take the deletion back.
        const pendingDeletion = deletesAt && {
            code: "ACCOUNT_PENDING_DELETION",
            deletesAt: deletesAt.toISOString(),
        };
        return reply
            .status(created ? StatusCodes.CREATED : StatusCodes.OK)
            .send(pendingDeletion ? { ...signedIn, pendingDeletion } : signedIn);
    });

    app.post("/auth/link", { bodyLimit: MAX_CREDENTIAL_BODY_BYTES }, async (request) => {
        const accountId = await callers.accountIdOf(request);
        const { provider, credential } = LinkRequest.parse(request.body);

        return services.identities.link(accountId, provider, credential);
    });

    app.delete("/auth/identities/:provider", async (request) => {
        const accountId = await callers.accountIdOf(request);
        const { provider } = IdentityParams.parse(request.params);
        const { confirm } = UnlinkQuery.parse(request.query);

        return services.identities.unlink(accountId, provider, confirm === "true");
    });
}
