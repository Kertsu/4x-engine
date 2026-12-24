import { ARRIVAL_KINDS } from "@4x-engine/application";
import { addSeconds } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { loadContentPack } from "../src/app.js";
import { allianceOf } from "./alliance-players.js";
import { arrivalDatabase, startWorker } from "./arrival-fixture.js";
import {
    attackPack,
    attackPlayer,
    RALLY_WAIT_SECONDS,
    removePack,
    type AttackPlayer,
} from "./attack-players.js";
import { createApp } from "./test-app.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const state = arrivalDatabase();
let packDir: string;
let app: FastifyInstance;

beforeAll(async () => {
    packDir = await attackPack();
});
afterAll(() => removePack(packDir));

beforeEach(async () => {
    app = await createApp({
        databaseUrl: state.databaseUrl,
        authSecret: "test",
        contentPackDir: packDir,
        clock: state.clock,
    });
    onTestFinished(() => app.close());
});

const HOURS_AWAY = 12;

/** Three allies a minute's march apart, each with troops at both others, and who else is there. */
async function circle() {
    const members = [
        await attackPlayer(app, state, { at: [0, 0] }),
        await attackPlayer(app, state, { at: [6, 0] }),
        await attackPlayer(app, state, { at: [0, 6] }),
    ];
    await allianceOf(members[0], members[1], members[2]);
    const { now } = state;
    for (const [index, member] of members.entries()) {
        await member.reinforce(members[(index + 1) % 3], 3);
        await member.reinforce(members[(index + 2) % 3], 3);
    }
    state.now = addSeconds(now, 120);
    await worker().processDue();
    return members;
}

const worker = () => startWorker(state, ARRIVAL_KINDS, { pack: loadContentPack(packDir) });

/** The queries that the servers of this test send while `read` runs. */
async function queriesOf(read: () => PromiseLike<{ statusCode: number }>): Promise<Array<string>> {
    const client = await state.database.$client.connect();
    client.release();
    const sent = vi.spyOn(Object.getPrototypeOf(client), "query");
    try {
        const response = await read();
        expect(response.statusCode).toBe(200);
        return sent.mock.calls.map(([query]) => textOf(query));
    } finally {
        sent.mockRestore();
    }
}

function textOf(query: unknown): string {
    if (typeof query === "object" && query !== null && "text" in query) {
        return String(query.text);
    }
    return String(query);
}

const loads = (queries: Array<string>) =>
    queries.filter((query) => /^select .* from "bases" left join "reinforcements"/s.test(query));

it("reads allies who garrison each other for hours like any base", async () => {
    const [first] = await circle();
    const alone = await attackPlayer(app, state, { at: [30, 0] });
    await allianceOf(alone);
    const early = await queriesOf(() => first.call("GET", ""));

    state.now = addSeconds(state.now, HOURS_AWAY * 3600);
    const read = await queriesOf(() => first.call("GET", ""));

    // It asks once for all its troops' fights, and loads no host.
    expect(loads(read)).toHaveLength(1);
    expect(read).toHaveLength(early.length);
    const others = await queriesOf(() => alone.call("GET", ""));
    expect(read).toHaveLength(others.length + 1);
});

it("reads them soon also when a rally landed at each and nobody saved it", async () => {
    const members = await circle();
    const leaders: Array<AttackPlayer> = [];
    for (const [index, member] of members.entries()) {
        const leader = await attackPlayer(app, state, { at: [20, 6 * index] });
        await allianceOf(leader);
        await leader.rally(member, 4);
        leaders.push(leader);
        state.now = addSeconds(state.now, 1);
    }
    const quiet = await queriesOf(() => members[0].call("GET", ""));

    state.now = addSeconds(state.now, RALLY_WAIT_SECONDS + HOURS_AWAY * 3600);
    // They have launched; that they landed is still worked out by whoever reads.
    expect(await worker().processDue()).toMatchObject({ applied: 3 });
    const read = await queriesOf(() => members[0].call("GET", ""));

    // Itself, and each host once to the time of the rally there, with a settle each.
    expect(loads(read)).toHaveLength(3);
    expect(read.length).toBeLessThan(3 * quiet.length);

    for (const [index, member] of members.entries()) {
        const inbox = await member.inbox();
        const [attacked] = inbox.filter(({ type }) => type === "base.attacked");
        const { marches } = await leaders[index].view();
        expect(marches[0].result).toMatchObject({
            defenderLosses: attacked.payload.result.defenderLosses,
        });
        for (const ally of members.filter((other) => other !== member)) {
            const told = (await ally.inbox()).filter(
                ({ payload }) => payload.hostBaseId === member.id
            );
            expect(told.map(({ payload }) => payload.lost)).toEqual([
                attacked.payload.allyLosses[ally.id],
            ]);
        }
    }
});

it("lands a march with each host of a rally worked out once for everybody in it", async () => {
    const members = await circle();
    for (const [index, member] of members.entries()) {
        const leader = await attackPlayer(app, state, { at: [20, 6 * index] });
        await allianceOf(leader);
        await leader.rally(member, 4);
    }
    const raider = await attackPlayer(app, state, { at: [30, 0], units: 1 });
    state.now = addSeconds(state.now, RALLY_WAIT_SECONDS + HOURS_AWAY * 3600);
    const { arrivesAt } = await raider.attack(members[0]);
    state.now = arrivesAt;

    const landing = await queriesOf(async () => {
        expect(await worker().processDue()).toMatchObject({ applied: 1 });
        return { statusCode: 200 };
    });

    // The raider and the three allies, and each of these once more, to the rally there.
    expect(loads(landing)).toHaveLength(4 + 3);
});
