import { fileURLToPath } from "node:url";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { routesOf } from "./api-routes.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const contentPackDir = fileURLToPath(new URL("../../../content/fixture", import.meta.url));

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let app: FastifyInstance;

beforeAll(async () => {
    postgres = await startPostgres();
    app = await createApp({
        databaseUrl: await postgres.createDatabase(),
        contentPackDir,
        authSecret: "test",
        adminToken: "admin",
        maintenanceToken: "maintenance",
    });
}, 120_000);

afterAll(async () => {
    await app?.close();
    await postgres?.stop();
});

/** The error a call to the route gets with these headers, with a body no route could read. */
async function errorOf(route: string, headers: Record<string, string>) {
    const [name, url] = route.split(" ");
    const method = METHODS.find((known) => known === name);
    expect(method, route).toBeDefined();
    const answer = await app.inject({
        method,
        url,
        headers: { ...headers, ...(method !== "GET" && { "content-type": "application/json" }) },
        ...(method !== "GET" && { payload: "{ no json" }),
    });

    return [answer.statusCode, answer.json<{ error: string }>().error];
}

it("asks every admin route, reads too, for the token and then the operator's name", async () => {
    // Fastify answers HEAD with the GET route's handler, without a body to read the error of.
    const routes = (await routesOf(app)).filter(
        (route) => route.includes(" /admin/") && !route.startsWith("HEAD ")
    );
    expect(routes).toEqual(
        expect.arrayContaining(["GET /admin/audit", "GET /admin/seasons", "POST /admin/worlds"])
    );

    const authorization = "Bearer admin";
    for (const route of routes) {
        const named = { "x-admin-actor": "Alice" };
        expect(await errorOf(route, named), route).toEqual([401, "UNAUTHORIZED"]);
        expect(await errorOf(route, {}), route).toEqual([401, "UNAUTHORIZED"]);
        for (const nameless of [
            {},
            { "x-admin-actor": "  " },
            { "x-admin-actor": "x".repeat(101) },
        ]) {
            expect(await errorOf(route, { authorization, ...nameless }), route).toEqual([
                400,
                "ADMIN_ACTOR_REQUIRED",
            ]);
        }
    }
});

it("lets HEAD past no more than GET, and leaves maintenance as it is", async () => {
    const matches = (headers: Record<string, string>) =>
        app.inject({ method: "HEAD", url: "/admin/matches", headers });
    expect((await matches({})).statusCode).toBe(401);
    expect((await matches({ authorization: "Bearer admin" })).statusCode).toBe(400);

    const pruned = await app.inject({
        method: "POST",
        url: "/maintenance/prune",
        headers: { authorization: "Bearer maintenance" },
    });
    expect(pruned.statusCode).toBe(200);
});

/** A name sent as UTF-8: Node hands over a header's bytes as Latin-1, whatever they are. */
const utf8 = (name: string) => Buffer.from(name).toString("latin1");

it("keeps an operator's name as it was sent, and counts its characters", async () => {
    const { accountId } = (await app.inject({ method: "POST", url: "/accounts" })).json();
    const banBy = (header: string) =>
        app.inject({
            method: "POST",
            url: `/admin/accounts/${accountId}/ban`,
            headers: { authorization: "Bearer admin", "x-admin-actor": header },
            // Another reason each time, or the ban before would stay as it is.
            payload: { reasonCode: `reason-${++bans}` },
        });
    let bans = 0;

    for (const [header, name] of [
        [utf8("José"), "José"],
        ["José", "José"],
        // Its last byte is a space in Latin-1.
        [utf8(" Nicolà "), "Nicolà"],
        [utf8("Ж".repeat(100)), "Ж".repeat(100)],
        [utf8("🦊".repeat(100)), "🦊".repeat(100)],
    ]) {
        const banned = await banBy(header);
        expect([banned.statusCode, banned.json().actor]).toEqual([201, name]);
    }
    for (const name of ["Ж", "🦊"]) {
        const refused = await banBy(utf8(name.repeat(101)));
        expect(refused.json().error, name).toBe("ADMIN_ACTOR_REQUIRED");
    }
});
