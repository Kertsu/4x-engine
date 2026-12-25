import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { AllianceView } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { homeWorldOf } from "./accounts.js";
import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { arrivalDatabase } from "./arrival-fixture.js";
import { copyFixturePack } from "./content-packs.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
beforeAll(async () => {
    packDir = await copyFixturePack();
    const readJson = async (file: string) =>
        JSON.parse(await readFile(join(packDir, file), "utf8"));
    const base = await readJson("base.json");
    const settings = { grants: { ...base.grants, transfers: 1, marches: 1 }, transferSpeed: 3600 };
    await writeFile(join(packDir, "base.json"), JSON.stringify({ ...base, ...settings }));
    const itemRace = {
        id: "item-race",
        durationSeconds: 3600,
        rules: [{ on: "item.used", points: 1 }],
        tiers: [{ points: 1, reward: { resources: { alpha: 1 } } }],
    };
    const events = [...(await readJson("events.json")), itemRace];
    await writeFile(join(packDir, "events.json"), JSON.stringify(events));
});
afterAll(() => rm(packDir, { recursive: true }));

let app: FastifyInstance;
beforeEach(async () => {
    app = await createApp({
        databaseUrl: state.databaseUrl,
        contentPackDir: packDir,
        authSecret: "test",
        adminToken: "admin",
        clock: state.clock,
    });
    onTestFinished(() => app.close());
});

/** A request of the player, or of the operator, and what a test reads of its answer. */
async function ask(
    { headers }: Pick<Player, "headers">,
    method: "GET" | "POST",
    url: string,
    payload?: object
) {
    const answer = await app.inject({ method, url, headers, ...(payload && { payload }) });
    return { status: answer.statusCode, body: answer.body && answer.json() };
}

const operator = { headers: { authorization: "Bearer admin", "x-admin-actor": "operator" } };

/** The ids of a one-off window of `item-race` and of a schedule's, both open now. */
async function openWindows(): Promise<[oneOff: string, scheduled: string]> {
    const startsAt = state.now.toISOString();
    const race = { templateId: "item-race" };
    const oneOff = await ask(operator, "POST", "/admin/event-windows", { ...race, startsAt });
    const schedule = await ask(operator, "POST", "/admin/event-schedules", {
        ...race,
        anchorAt: startsAt,
        periodSeconds: 86_400,
        slots: [{ offsetSeconds: 0 }],
    });
    return [oneOff.body.id, `${schedule.body.id}:${startsAt}`];
}

it("takes the ids of members and bases in any letter case", async () => {
    const [leader, member] = [await foundPlayer(app), await foundPlayer(app)];
    await allianceOf(leader, member);
    const baseId = member.id.toUpperCase();

    const ranked = await leader.post("/rank", { baseId, rankId: "rank-2" });
    expect(ranked.statusCode, ranked.body).toBe(200);
    const kicked = await leader.post("/kick", { baseId });
    expect(kicked.statusCode, kicked.body).toBe(200);
    expect(kicked.json<AllianceView>().members).toMatchObject([{ baseId: leader.id }]);

    const toItself = await ask(leader, "POST", `/bases/${leader.id}/transfers`, {
        toBaseId: leader.id.toUpperCase(),
        resources: { alpha: 1 },
    });
    expect(toItself.body.error).toBe("CANNOT_TRANSFER_TO_SELF");
});

it("takes the ids of windows, one-off and scheduled, and of jobs in any letter case", async () => {
    const windowIds = await openWindows();
    const player = await foundPlayer(app);
    const worldId = (await homeWorldOf(app, player)).toUpperCase();
    await state.database.execute(`
        update bases set items = '{"speedup-1m": 1}', resources = '{"alpha": 1000, "beta": 1000}'
    `);
    const base = `/bases/${player.id}`;
    const build = await ask(player, "POST", `${base}/builds`, { buildingId: "alpha-producer" });
    const jobId = build.body.buildQueue[0].id.toUpperCase();
    // Finishes the job, and scores a point in both windows.
    const used = await ask(player, "POST", `${base}/items/speedup-1m/use`, {
        target: { queue: "build", jobId },
    });
    expect(used, JSON.stringify(used.body)).toMatchObject({
        status: 200,
        body: { buildQueue: [] },
    });

    for (const windowId of windowIds) {
        const event = `events/${windowId.toUpperCase()}`;
        const after = `after=2//${player.id.toUpperCase()}`;
        const board = await ask(
            player,
            "GET",
            `/${event}/leaderboard?worldId=${worldId}&baseId=${player.id.toUpperCase()}&${after}`
        );
        expect(board, JSON.stringify(board.body)).toMatchObject({
            status: 200,
            body: { eventId: windowId, entries: [{ id: player.id }], me: { points: 1 } },
        });
        const claimed = await ask(player, "POST", `${base}/${event}/claim`, { tier: 0 });
        expect(claimed.status, JSON.stringify(claimed.body)).toBe(200);
    }
});

it("takes the ids of marches and reports in any letter case, and a report's text as it is", async () => {
    const [leader, member] = [await foundPlayer(app), await foundPlayer(app)];
    const base = `/bases/${leader.id}`;
    await state.database.execute(`update bases set units = '{"unit-a": 1}'`);
    const target = { baseId: member.id.toUpperCase(), army: { "unit-a": 1 } };
    const sent = await ask(leader, "POST", `${base}/marches`, target);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const marchId = sent.body.marches[0].id.toUpperCase();
    const recalled = await ask(leader, "POST", `${base}/marches/${marchId}/recall`);
    expect(recalled.status, JSON.stringify(recalled.body)).toBe(200);

    // Its report has the id of the march.
    await state.database.execute(`
        insert into reports (base_id, id, type, at, payload, read)
        values ('${leader.id}', 'text:A', 'test', now(), '{}', false)
    `);
    const ids = [marchId, "text:A"];
    await ask(leader, "POST", `${base}/reports/read`, { ids });
    const { body } = await ask(leader, "GET", `${base}/reports`);
    expect(body.reports).toMatchObject([
        { id: "text:A", read: true },
        { id: marchId.toLowerCase(), read: true },
    ]);
});
