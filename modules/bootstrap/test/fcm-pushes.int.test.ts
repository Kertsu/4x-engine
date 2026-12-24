import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { addSeconds } from "@4x-engine/core";
import { PgUnitOfWork, type Connection } from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { serverLogger } from "../src/log/server-logger.js";
import { foundPlayer, type Player } from "./alliance-players.js";
import { copyFixturePack } from "./content-packs.js";
import { FCM_SECRET, fcmError, startFcmStub } from "./fcm-stub.js";
import { createApp } from "./test-app.js";
import { connectForTest, startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const START = new Date("2026-01-01T00:00:00Z");
const MAINTENANCE = { authorization: "Bearer maintenance" };
/** A real token has a colon and is longer. */
const PHONE_TOKEN = `Qzvxphone:${"t".repeat(150)}`;

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let packDir: string;
let databaseUrl: string;
let database: Connection["db"];
let now: Date;

beforeAll(async () => {
    postgres = await startPostgres();
    packDir = await copyFixturePack();
    await writeFile(
        join(packDir, "notifications.json"),
        JSON.stringify({ triggers: { "attack.incoming": {} } })
    );
});

afterAll(async () => {
    await rm(packDir, { force: true, recursive: true });
    await postgres?.stop();
});

beforeEach(async () => {
    now = START;
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A server that sends through a fake FCM, and all it logs. */
async function startServer() {
    const fcm = await startFcmStub();
    onTestFinished(() => fcm.close());
    let output = "";
    const app = await createApp({
        databaseUrl,
        contentPackDir: packDir,
        authSecret: "test",
        maintenanceToken: "maintenance",
        clock: { now: () => now },
        logger: serverLogger({ write: (line: string) => (output += line) }),
        fcm: fcm.config,
    });
    onTestFinished(() => app.close());
    const dispatch = async () =>
        (
            await app.inject({
                method: "POST",
                url: "/maintenance/notifications",
                headers: MAINTENANCE,
            })
        ).json<object>();

    return { app, fcm, dispatch, output: () => output };
}

type Server = Awaited<ReturnType<typeof startServer>>;

const register = async ({ app }: Server, player: Player, deviceId: string, token: string) => {
    const answer = await app.inject({
        method: "PUT",
        url: `/accounts/me/devices/${deviceId}`,
        headers: player.headers,
        payload: { platform: "android", token },
    });
    expect(answer.statusCode, answer.body).toBe(200);
};

/** Sends an attack on a new player with a phone, and returns who is in it and when it lands. */
async function attack(server: Server) {
    const [sender, target] = [await foundPlayer(server.app), await foundPlayer(server.app)];
    await register(server, target, "phone", PHONE_TOKEN);
    await new PgUnitOfWork(database).run(async ({ bases }) => {
        const base = (await bases.findByIdForUpdate(sender.id))!;
        await bases.update({ ...base, units: { "unit-a": 10 } });
    });
    const sent = await server.app.inject({
        method: "POST",
        url: `/bases/${sender.id}/marches`,
        headers: sender.headers,
        payload: { baseId: target.id, army: { "unit-a": 3 } },
    });
    expect(sent.statusCode, sent.body).toBe(201);
    const view = await server.app.inject({ url: `/bases/${sender.id}`, headers: sender.headers });
    const [{ arrivesAt }] = view.json<{ marches: Array<{ arrivesAt: string }> }>().marches;

    return { sender, target, arrivesAt };
}

const deviceCount = async () =>
    (await database.execute("select 1 from notification_devices")).rows.length;

it("brings an attack to the target's phone, with exactly the documented fields", async () => {
    const server = await startServer();
    const { sender, target, arrivesAt } = await attack(server);

    expect(await server.dispatch()).toMatchObject({ sent: 1, retried: 0 });

    const { rows } = await database.execute<{ id: string }>("select id from worlds");
    const lifetime = Math.floor((Date.parse(arrivesAt) - now.getTime()) / 1000);
    expect(server.fcm.sends().map(({ body }) => JSON.parse(body))).toEqual([
        {
            message: {
                token: PHONE_TOKEN,
                data: {
                    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
                    type: "attack.incoming",
                    baseId: target.id,
                    worldId: rows[0].id,
                    data: JSON.stringify({ arrivesAt, attackerBaseId: sender.id }),
                    createdAt: START.toISOString(),
                },
                android: { priority: "HIGH", ttl: `${lifetime}s` },
            },
        },
    ]);
    expect(await server.dispatch()).toMatchObject({ sent: 0 });
});

it("forgets the device of a token that ended", async () => {
    const server = await startServer();
    await attack(server);
    server.fcm.respond = () => fcmError(404, "UNREGISTERED");

    expect(await server.dispatch()).toMatchObject({ sent: 1, deadDevices: 1 });

    expect(await deviceCount()).toBe(0);
});

it("tries again after a temporary error, with the same id, and not after a permanent one", async () => {
    const server = await startServer();
    await attack(server);
    server.fcm.respond = () => fcmError(503, "UNAVAILABLE");
    expect(await server.dispatch()).toMatchObject({ sent: 0, retried: 1 });

    server.fcm.respond = () => fcmError(400, "INVALID_ARGUMENT");
    now = addSeconds(now, 30);
    expect(await server.dispatch()).toMatchObject({ retried: 0, failed: 0 });
    now = addSeconds(now, 3600);
    expect(await server.dispatch()).toMatchObject({ retried: 0, failed: 0, sent: 0 });

    const ids = server.fcm.messages().map(({ data }) => data.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
    expect(await deviceCount()).toBe(1);
});

it("says why pushes fail, and no token, key or answer of Google", async () => {
    const server = await startServer();
    await attack(server);
    const key = JSON.parse(await readFile(server.fcm.config.serviceAccountKeyPath, "utf8"));
    server.fcm.signIn = () => ({ status: 400, body: { error: FCM_SECRET } });
    await server.dispatch();
    server.fcm.signIn = undefined;
    server.fcm.respond = () => fcmError(500, "INTERNAL");
    now = addSeconds(now, 30);
    await server.dispatch();
    server.fcm.respond = () => fcmError(403, "SENDER_ID_MISMATCH");
    now = addSeconds(now, 60);
    await server.dispatch();
    expect(await deviceCount()).toBe(1);

    const output = server.output();
    const reasons = [...output.matchAll(/"reason":"([^"]+)"/g)].map(([, reason]) => reason);
    expect(reasons).toEqual([
        "FCM token exchange failed (HTTP 400)",
        "INTERNAL",
        "SENDER_ID_MISMATCH",
    ]);
    const assertion = new URLSearchParams(server.fcm.signIns()[0].body).get("assertion")!;
    const secrets = [
        PHONE_TOKEN,
        "Qzvxphone",
        FCM_SECRET,
        "access-1",
        "access-2",
        assertion,
        key.client_email,
        key.private_key.split("\n")[1],
    ];
    for (const secret of secrets) {
        expect(output).not.toContain(secret);
    }
});
