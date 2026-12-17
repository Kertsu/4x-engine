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
export async function createAccount(app: FastifyInstance, name = "tester"): Promise<TestAccount> {
    const response = await app.inject({ method: "POST", url: "/accounts", payload: { name } });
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
