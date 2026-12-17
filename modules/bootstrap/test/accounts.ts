import type { FastifyInstance } from "fastify";
import { expect } from "vitest";

/** A new account: its id, and the headers that make a request its own. */
export type TestAccount = { accountId: string; headers: { authorization: string } };

/** Creates an account on `app` as a client does, and expects that to work. */
export async function createAccount(app: FastifyInstance, name = "tester"): Promise<TestAccount> {
    const response = await app.inject({ method: "POST", url: "/accounts", payload: { name } });
    expect(response.statusCode).toBe(201);
    const { accountId, token } = response.json<{ accountId: string; token: string }>();

    return { accountId, headers: { authorization: `Bearer ${token}` } };
}
