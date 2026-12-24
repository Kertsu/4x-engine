import { rm } from "node:fs/promises";

import { addSeconds } from "@4x-engine/core";
import { connect, type Connection } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { allianceOf, foundPlayer, type Player } from "./alliance-players.js";
import { createPack } from "./content-packs.js";
import { createApp } from "./test-app.js";
import { startPostgres } from "./test-database.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

/** How far the clock of the second server is behind; shorter than any walk on the map. */
const SECONDS_BEHIND = 4;
/** Long enough that an ally has some steps to join. */
const RALLY_WAIT = 100;
const STEPS = 100;
/** Every so many steps all bases are saved, and counted with what their hosts stored too. */
const STEPS_PER_FULL_COUNT = 20;

const UNIT_POWER: Record<string, number> = { sword: 1.1, shield: 0.7 };
const HALL_POWER = [10, 25.5, 70.3];
const STUDY_POWER = [5.2, 12.9];
/** A march that carries this much stays on its node for minutes, so others find it there. */
const stats = { hp: 10, atk: 4, load: 40 };
const training = { trainSeconds: 2, trainedIn: "hall" };
const files = {
    resources: [
        { id: "food", starting: 1_000_000, defaultStorage: 1_000_000 },
        { id: "ore", defaultStorage: 1_000_000 },
    ],
    buildings: [
        {
            id: "hall",
            startingLevel: 1,
            levels: HALL_POWER.map((power, index) => ({
                buildSeconds: 100 * index,
                hospital: { capacity: 40, woundedPercent: 50 },
                power,
            })),
        },
    ],
    units: [
        { id: "sword", ...training, stats, power: UNIT_POWER.sword },
        { id: "shield", ...training, stats: { ...stats, def: 40 }, power: UNIT_POWER.shield },
    ],
    research: [
        {
            id: "study",
            levels: STUDY_POWER.map((power) => ({ researchSeconds: 150, power })),
        },
    ],
    encounters: [{ id: "camp", levels: [{ army: { sword: 6 } }] }],
    map: {
        width: 12,
        height: 12,
        secondsPerTile: 5,
        baseSize: 1,
        spawns: [{ id: "camp-1", encounterId: "camp", level: 1, x: 5, y: 5, respawnSeconds: 60 }],
        nodes: [
            {
                id: "vein",
                resource: "ore",
                amount: 100_000,
                ratePerHour: 3600,
                x: 6,
                y: 6,
                respawnSeconds: 60,
            },
        ],
    },
    base: { grants: { marches: 9, trainingQueues: 2 }, rallyWaitSeconds: [RALLY_WAIT] },
};

const start = new Date("2026-01-01T00:00:00Z");
let now = start;
let postgres: Awaited<ReturnType<typeof startPostgres>>;
let database: Connection;
/** The server whose clock is right, and the one behind. */
let servers: Array<FastifyInstance>;

beforeAll(async () => {
    postgres = await startPostgres();
    const databaseUrl = await postgres.createDatabase();
    const contentPackDir = await createPack(files);
    try {
        const server = (secondsBehind: number) =>
            createApp({
                databaseUrl,
                contentPackDir,
                authSecret: "test",
                maintenanceToken: "maintenance",
                clock: { now: () => addSeconds(now, -secondsBehind) },
            });
        servers = [await server(0), await server(SECONDS_BEHIND)];
    } finally {
        await rm(contentPackDir, { recursive: true, force: true });
    }
    database = connect(databaseUrl);
});

afterAll(async () => {
    await database?.close();
    await Promise.all((servers ?? []).map((server) => server.close()));
    await postgres?.stop();
});

/** A small, seeded pseudo-random generator, so a failing run can be repeated by its seed. */
function randomFrom(seed: number) {
    let state = seed;
    return (limit: number) => {
        state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
        return Math.floor((state / 0x80000000) * limit);
    };
}

type Units = Record<string, number>;
type Fight = { attackerLosses: Units; defenderLosses: Units };
type BaseRow = {
    id: string;
    version: number;
    units: Units;
    buildings: { hall: Array<number> };
    research: { study?: number };
    power: string;
    power_as_of: string;
    settled: boolean;
};
type MarchRow = {
    id: string;
    base_id: string;
    army: Units;
    node_id: string | null;
    result: (Partial<Fight> & { losses?: Units }) | null;
};
type DeploymentRow = {
    id: string;
    sender_base_id: string;
    army: Units;
    defences: Array<{ lost: Units }>;
};
type ReportRow = {
    id: string;
    base_id: string;
    type: string;
    at: string;
    payload: { marchId: string; reinforcementId: string; result: Fight; lost: Units };
};

const rowsOf = async <Row extends Record<string, unknown>>(query: string): Promise<Array<Row>> =>
    (await database.db.execute<Row>(query)).rows;

const savedBases = () =>
    rowsOf<BaseRow>(`
        select id, version, units, buildings, research, power, power_as_of,
            power_as_of is not distinct from resources_at as settled
        from bases
    `);

/** The rows that hold units away from home, and the reports of the fights they were in. */
async function readTables() {
    const [marches, deployments, reports] = await Promise.all([
        rowsOf<MarchRow>("select * from marches where not returned"),
        rowsOf<DeploymentRow>("select * from reinforcements where not returned"),
        rowsOf<ReportRow>(
            "select * from reports where type in ('march.attacked', 'garrison.fought')"
        ),
    ]);
    return { marches, deployments, reports };
}

const thousandths = (value: number) => Math.round(value * 1000);

/**
 * What the tables say the base's power is: each unit it has left somewhere, and its levels. What
 * troops at an ally lost is in the base's reports and in what the host stored `from` its fights.
 */
function countedPower(
    base: BaseRow,
    { marches, deployments, reports }: Awaited<ReturnType<typeof readTables>>,
    from: "reports" | "deployments"
): number {
    // Another base may have been saved later, by the server ahead, and tell of a later fight.
    const known = reports.filter(({ at }) => new Date(at) <= new Date(base.power_as_of));
    let sum = 0;
    const count = (units: Units, times: 1 | -1) => {
        for (const [unitId, amount] of Object.entries(units)) {
            sum += times * amount * thousandths(UNIT_POWER[unitId]);
        }
    };

    count(base.units, 1);
    for (const march of marches.filter(({ base_id }) => base_id === base.id)) {
        count(march.army, 1);
        count(march.result?.attackerLosses ?? march.result?.losses ?? {}, -1);
        if (march.node_id && !march.result) {
            // It is still on its node: only the reports of the fights there say what it lost.
            for (const { id, type, payload } of known) {
                if (type === "march.attacked" && payload.marchId === march.id) {
                    count(payload.result.defenderLosses, -1);
                } else if (type === "march.attacked" && id === march.id) {
                    count(payload.result.attackerLosses, -1);
                }
            }
        }
    }
    for (const row of deployments.filter(({ sender_base_id }) => sender_base_id === base.id)) {
        count(row.army, 1);
        const fights =
            from === "deployments"
                ? row.defences
                : known
                      .filter(
                          ({ base_id, type, payload }) =>
                              base_id === base.id &&
                              type === "garrison.fought" &&
                              payload.reinforcementId === row.id
                      )
                      .map(({ payload }) => payload);
        for (const { lost } of fights) {
            count(lost, -1);
        }
    }
    for (const level of base.buildings.hall) {
        sum += level > 0 ? thousandths(HALL_POWER[level - 1]) : 0;
    }
    sum += base.research.study ? thousandths(STUDY_POWER[base.research.study - 1]) : 0;

    return sum / 1000;
}

/** Settles and saves the base, as reading its quests does. */
const save = async ({ id, headers }: Player, server = servers[0]) => {
    const answer = await server.inject({ url: `/bases/${id}/quests`, headers });
    expect(answer.statusCode, answer.body).toBe(200);
};

it.each([
    { seed: 3, row: 3 },
    { seed: 17, row: 4 },
    { seed: 29, row: 7 },
])(
    "stores what a simple count of the units gives, after every save (seed $seed)",
    async ({ seed, row }) => {
        now = addSeconds(now, 86_400);
        const below = randomFrom(seed);
        const pick = <Value>(values: ReadonlyArray<Value>) => values[below(values.length)];
        const players: Array<Player> = [];
        for (let index = 0; index < 5; index++) {
            players.push(await foundPlayer(servers[0]));
        }
        const [first, second, third, fourth, fifth] = players;
        await allianceOf(first, second, third);
        await allianceOf(fourth, fifth);
        // Next to each other, the node and the camp, whatever their ids.
        for (const [index, { id }] of players.entries()) {
            await database.db.execute(
                `update bases set x = ${3 + 2 * index}, y = ${row} where id = '${id}'`
            );
        }
        const alliances = [
            [first, second, third],
            [fourth, fifth],
        ];
        const alliesOf = (player: Player) =>
            alliances
                .find((members) => members.includes(player))!
                .filter((ally) => ally !== player);
        const ids = players.map(({ id }) => id);

        const send = (player: Player, path: string, payload: object = {}) =>
            pick(servers).inject({
                method: "POST",
                url: `/bases/${player.id}${path}`,
                headers: player.headers,
                payload,
            });
        const army = () => ({ [pick(["sword", "shield"])]: 1 + below(20) });
        const idOf = async (query: string) => pick(await rowsOf<{ id: string }>(query))?.id;
        const outside = (player: Player) => pick(ids.filter((id) => id !== player.id));
        const actions: Record<string, (player: Player) => ReturnType<typeof send>> = {
            train: (player) =>
                send(player, "/training", { unitId: pick(["sword", "shield"]), count: 20 }),
            build: (player) => send(player, "/builds", { buildingId: "hall" }),
            research: (player) => send(player, "/research", { researchId: "study" }),
            heal: (player) =>
                send(player, "/heal", { unitId: pick(["sword", "shield"]), count: 1 }),
            attack: async (player) => {
                // Bases that host allies first, since a base without them has nobody to defend it.
                const host = await idOf(`
                    select host_base_id as id from reinforcements
                    where recalled_at is null and '${player.id}' not in (sender_base_id, host_base_id)
                        and host_base_id in (${ids.map((id) => `'${id}'`).join(", ")})
                    order by started_at, army::text
                `);
                return send(player, "/marches", {
                    baseId: host ?? outside(player),
                    army: army(),
                });
            },
            hunt: (player) => send(player, "/marches", { spawnId: "camp-1", army: army() }),
            gather: (player) => send(player, "/marches", { nodeId: "vein", army: army() }),
            recall: async (player) =>
                send(
                    player,
                    `/marches/${await idOf(`select id from marches where base_id = '${player.id}' and not returned order by started_at, army::text`)}/recall`
                ),
            reinforce: (player) =>
                send(player, "/reinforcements", {
                    baseId: pick(alliesOf(player)).id,
                    army: army(),
                }),
            withdraw: async (player) =>
                send(
                    player,
                    `/reinforcements/${await idOf(`select id from reinforcements where '${player.id}' in (sender_base_id, host_base_id) and recalled_at is null order by started_at, army::text`)}/recall`
                ),
            rally: (player) =>
                send(player, "/rallies", {
                    ...pick([{ spawnId: "camp-1" }, { baseId: outside(player) }]),
                    waitSeconds: RALLY_WAIT,
                    army: army(),
                }),
            join: async (player) =>
                send(player, `/rallies/${await rallyOf(alliesOf(player))}/join`, { army: army() }),
            disperse: async (player) => send(player, `/rallies/${await rallyOf([player])}/recall`),
        };
        /** The newest rally that gathers under one of these leaders, or one nobody has. */
        const rallyOf = async (leaders: Array<Player>) => {
            const [rally] = await rowsOf<{ id: string }>(`
                select id from rallies
                where leader_base_id in (${leaders.map(({ id }) => `'${id}'`).join(", ")})
                    and launch_at > '${now.toISOString()}'
                order by launch_at desc limit 1
            `);
            return rally?.id ?? crypto.randomUUID();
        };

        /** Half of the time just after something lands, where the two servers' clocks disagree. */
        const nextMoment = async () => {
            const [landing] = await rowsOf<{ at: Date | null }>(`
                select min(arrives_at) as at from marches
                where result is null and arrives_at > '${now.toISOString()}'
            `);
            return landing.at && below(2) === 0
                ? addSeconds(new Date(landing.at), below(SECONDS_BEHIND))
                : addSeconds(now, 1 + below(20));
        };
        const names = [
            ...Object.keys(actions),
            "attack",
            "attack",
            "attack",
            "gather",
            "gather",
            "gather",
            "reinforce",
            "reinforce",
            "rally",
            "train",
        ];
        const succeeded = new Map<string, number>();
        const own = async () => (await savedBases()).filter(({ id }) => ids.includes(id));
        for (const player of players) {
            await send(player, "/training", { unitId: "sword", count: 60 });
            await send(player, "/training", { unitId: "shield", count: 40 });
        }
        const versions = async () =>
            new Map((await own()).map(({ id, version }) => [id, version] as const));
        let before = await versions();
        let saves = 0;
        /** Compares every base saved since the last time with the count. */
        const compare = async (moment: { step: number; after: string }) => {
            const changed = (await own()).filter(({ id, version }) => version !== before.get(id));
            const tables = await readTables();
            // What it cost a march to take a node is only in the report of the holder it beat, which
            // is filed when that one is saved past the fight.
            for (const { base_id: id } of tables.marches.filter(({ node_id }) => node_id)) {
                const gatherer = players.find((player) => player.id === id);
                if (gatherer) {
                    await save(gatherer);
                }
            }
            const { reports } = await readTables();
            for (const base of changed) {
                const { settled } = base;
                expect({ ...moment, power: Number(base.power), settled }, `seed ${seed}`).toEqual({
                    ...moment,
                    power: countedPower(base, { ...tables, reports }, "reports"),
                    settled: true,
                });
            }
            saves += changed.length;
            before = await versions();
        };
        let leader: Player | null = null;

        for (let step = 0; step < STEPS; step++) {
            now = await nextMoment();
            const name = leader ? "join" : pick(names);
            const player = pick(leader ? alliesOf(leader) : players);
            const answer = await actions[name](player);
            expect(answer.statusCode, answer.body).toBeLessThan(500);
            // An ally joins each rally right away, or hardly any would have a join.
            leader = name === "rally" && answer.statusCode < 300 ? player : null;
            if (answer.statusCode < 300) {
                succeeded.set(name, (succeeded.get(name) ?? 0) + 1);
            }
            await compare({ step, after: name });

            // The server behind saves two bases that the one ahead may just have saved past a fight.
            for (const twice of new Set([pick(players), pick(players)])) {
                for (const server of servers) {
                    await save(twice, server);
                }
            }
            await compare({ step, after: "saves on both servers" });

            if (step % STEPS_PER_FULL_COUNT === 0) {
                for (const each of players) {
                    await save(each);
                }
                const saved = await readTables();
                for (const base of await own()) {
                    expect({ step, power: Number(base.power) }, `seed ${seed}`).toEqual({
                        step,
                        power: countedPower(base, saved, "deployments"),
                    });
                }
                before = await versions();
            }
        }

        // Otherwise the run says little.
        expect(saves).toBeGreaterThan(STEPS / 3);
        for (const name of ["attack", "gather", "reinforce", "rally", "join"]) {
            expect(succeeded.get(name) ?? 0, name).toBeGreaterThan(0);
        }
    }
);
