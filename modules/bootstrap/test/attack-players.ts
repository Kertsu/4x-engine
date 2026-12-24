import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Army } from "@4x-engine/core";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";

import { foundPlayer } from "./alliance-players.js";
import type { arrivalDatabase } from "./arrival-fixture.js";
import { copyFixturePack } from "./content-packs.js";

/** The one wait before the launch that `attackPack` offers. */
export const RALLY_WAIT_SECONDS = 60;

/**
 * The fixture pack with several marches at once, a base rally and a garrison without a building,
 * and `settings` of `base.json`. The caller removes the directory.
 */
export async function attackPack(settings: object = {}): Promise<string> {
    const directory = await copyFixturePack();
    const path = join(directory, "base.json");
    const base = JSON.parse(await readFile(path, "utf8"));
    const own = { rallyWaitSeconds: [RALLY_WAIT_SECONDS], grants: { marches: 5 } };
    await writeFile(path, JSON.stringify({ ...base, ...own, ...settings }));
    return directory;
}

export const removePack = (directory: string) => rm(directory, { recursive: true, force: true });

/** What the tests read of a report. Which of it is there depends on the type. */
export type ReportView = {
    id: string;
    type: string;
    at: string;
    payload: {
        result: { outcome: string; winner: string; rounds: number; defenderLosses: Army };
        lost: Record<string, number>;
        allyLosses: Record<string, Army>;
        attackId: string;
        hostBaseId: string;
        resources: Record<string, number>;
        hasGarrison: boolean;
    };
};

type MarchView = {
    id: string;
    arrivesAt: string;
    returnsAt: string;
    phase: string;
    result: { outcome: string; loot?: Record<string, number> } | null;
};

export type AttackBaseView = {
    units: Army;
    resources: Record<string, { amount: number }>;
    marches: Array<MarchView>;
    incoming: Array<{ marchId: string }>;
    garrison: Array<{ id: string; units: Army; status: string }>;
    reinforcing: Array<{ id: string; units: Army; status: string; arrivesAt: string }>;
};

type Place = { at: [x: number, y: number]; units?: number; defends?: boolean };

/**
 * A base at a place on a free part of the map, with `units` of `unit-a` (10 without it), that
 * defend it with `defends`. Six tiles are a minute's walk. Every call goes to `app`, or to `on`.
 */
export async function attackPlayer(
    app: FastifyInstance,
    { database }: ReturnType<typeof arrivalDatabase>,
    { at: [x, y], units = 10, defends = false }: Place
) {
    const player = await foundPlayer(app);
    const { id, headers } = player;
    const formations = defends ? [{ army: { "unit-a": units }, defends: true }] : [];
    await database.execute(`
        update bases set x = ${x}, y = ${y + 40}, units = '{"unit-a": ${units}}',
            resources = '{"alpha": 1000, "beta": 1000}', formations = '${JSON.stringify(formations)}'
        where id = '${id}'
    `);
    const call = (method: "GET" | "POST" | "PUT", path: string, payload?: object, on = app) =>
        on.inject({ method, url: `/bases/${id}${path}`, headers, ...(payload && { payload }) });
    const sent = async (path: string, payload: object, on = app) => {
        const response = await call("POST", path, payload, on);
        expect(response.statusCode, response.body).toBe(201);
        return response.json<AttackBaseView>();
    };
    const march = async (path: string, payload: object, on?: FastifyInstance) => {
        const { id: marchId, arrivesAt } = (await sent(path, payload, on)).marches.at(-1)!;
        return { id: marchId, arrivesAt: new Date(arrivesAt) };
    };

    return {
        ...player,
        call,
        view: async (on = app) => {
            const response = await call("GET", "", undefined, on);
            expect(response.statusCode, response.body).toBe(200);
            return response.json<AttackBaseView>();
        },
        /** Settles the base and saves it: reading the quests does. */
        save: (on = app) => call("GET", "/quests", undefined, on),
        /** Its inbox, newest first, without those about its alliance. */
        inbox: async (on = app) =>
            (await call("GET", "/reports", undefined, on))
                .json<{ reports: Array<ReportView> }>()
                .reports.filter(({ type }) => !type.startsWith("alliance.")),
        attack: (target: { id: string }, count = units, on = app) =>
            march("/marches", { baseId: target.id, army: { "unit-a": count } }, on),
        /** Lands with a march sent at the same time, if the pack's scouts are as fast. */
        scout: async (target: { id: string }) => {
            await sent("/scouts", { baseId: target.id });
            const listed = await call("GET", "/scouts");
            const [{ arrivesAt }] = listed.json<{ scouts: Array<{ arrivesAt: string }> }>().scouts;
            return new Date(arrivesAt);
        },
        rally: (target: { id: string }, count = units, on = app) => {
            const army = { "unit-a": count };
            const waitSeconds = RALLY_WAIT_SECONDS;
            return march("/rallies", { baseId: target.id, waitSeconds, army }, on);
        },
        reinforce: async (host: { id: string }, count = units, on = app) => {
            const { reinforcing } = await sent(
                "/reinforcements",
                { baseId: host.id, army: { "unit-a": count } },
                on
            );
            const { id: reinforcementId, arrivesAt } = reinforcing.at(-1)!;
            return { id: reinforcementId, arrivesAt: new Date(arrivesAt) };
        },
        recallMarch: (marchId: string, on = app) =>
            call("POST", `/marches/${marchId}/recall`, {}, on),
        recallTroops: (reinforcementId: string, on = app) =>
            call("POST", `/reinforcements/${reinforcementId}/recall`, {}, on),
        defendWith: (count: number, on = app) =>
            call("PUT", "/formations/0", { army: { "unit-a": count }, defends: true }, on),
    };
}

export type AttackPlayer = Awaited<ReturnType<typeof attackPlayer>>;
