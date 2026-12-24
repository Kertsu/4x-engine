import type { FastifyInstance } from "fastify";
import { expect } from "vitest";

/** A new account: its id, its tokens, and the headers that make a request its own. */
export type TestAccount = {
    accountId: string;
    accessToken: string;
    refreshToken: string;
    headers: { authorization: string };
};

/** Creates an account on `app` as a client does, and expects that to work. */
export async function createAccount(app: FastifyInstance): Promise<TestAccount> {
    const response = await app.inject({ method: "POST", url: "/accounts", payload: {} });
    expect(response.statusCode).toBe(201);
    const { accountId, accessToken, refreshToken } = response.json<{
        accountId: string;
        accessToken: string;
        refreshToken: string;
    }>();

    return {
        accountId,
        accessToken,
        refreshToken,
        headers: { authorization: `Bearer ${accessToken}` },
    };
}

/** The home world of the account's base, or of the one founded first; reading it settles nothing. */
export async function homeWorldOf(
    app: FastifyInstance,
    { headers }: { headers: object }
): Promise<string> {
    const bases = await app.inject({
        method: "GET",
        url: "/accounts/me/bases",
        headers: { ...headers },
    });

    return bases.json<{ bases: Array<{ world: { id: string } }> }>().bases[0].world.id;
}
