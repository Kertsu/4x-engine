import { randomUUID } from "node:crypto";

import { ArrivalService, DomainEventBus, type ArrivalKind } from "@4x-engine/application";
import { addMilliseconds, type Clock, type ContentPack, type Repositories } from "@4x-engine/core";
import {
    isTemporaryDatabaseError,
    openFirstWorld,
    PgUnitOfWork,
    runMigrations,
    schema,
    type Connection,
    type DatabaseLimits,
} from "@4x-engine/persistence";
import { afterAll, beforeAll, beforeEach } from "vitest";

import { loadContentPack } from "../src/app.js";
import { addArrival, TEST_REPORT, testArrival } from "./arrival-kinds.js";
import { fixturePack } from "./content-packs.js";
import { connectForTest, startPostgres } from "./test-database.js";

/** Longer than a test may take, so that nothing but what a test holds makes anything wait. */
export const PATIENT: DatabaseLimits = {
    connectionMs: 60_000,
    queryMs: 60_000,
    lockMs: 60_000,
    transactionMs: 60_000,
    longTransactionMs: 60_000,
    idleTransactionMs: 60_000,
};

export const pack = loadContentPack(fixturePack);
export const start = new Date("2026-01-01T00:00:00Z");
export const after = (ms: number) => addMilliseconds(start, ms);

/**
 * A database for each test of the file, with its first world opened at `start`, and a clock that
 * the test moves: `now` starts a minute after `start`.
 */
export function arrivalDatabase() {
    let postgres: Awaited<ReturnType<typeof startPostgres>>;
    let database: Connection["db"] | null = null;
    const state = {
        databaseUrl: "",
        /** The test's own way in. */
        get database(): Connection["db"] {
            if (!database) {
                throw new Error("the database is made before each test");
            }
            return database;
        },
        now: after(60_000),
        clock: { now: () => state.now } satisfies Clock,
    };

    beforeAll(async () => {
        postgres = await startPostgres();
    }, 120_000);

    afterAll(() => postgres?.stop());

    beforeEach(async () => {
        state.databaseUrl = await postgres.createDatabase();
        database = connectForTest(state.databaseUrl);
        await runMigrations(database);
        await openFirstWorld(database, start);
        state.now = after(60_000);
    });

    return state;
}

type ArrivalDatabase = ReturnType<typeof arrivalDatabase>;

/** A server's worker, on a connection pool of its own, as on another server. */
export function startWorker(
    { databaseUrl, clock }: ArrivalDatabase,
    kinds: ReadonlyArray<ArrivalKind>,
    options: {
        lockWaitMs?: number;
        /** Without it, a pass goes on for as long as it finds something, however slow the machine. */
        passMs?: number;
        clock?: Clock;
        limits?: Partial<DatabaseLimits>;
        poolSize?: number;
        pack?: ContentPack;
        /** Whose listeners get the events of its arrivals; without it, one with none. */
        domainEvents?: DomainEventBus;
    } = {}
): ArrivalService {
    const { poolSize = 2 } = options;
    const unitOfWork = new PgUnitOfWork(connectForTest(databaseUrl, { poolSize }), {
        ...PATIENT,
        ...options.limits,
    });

    return new ArrivalService(
        options.pack ?? pack,
        options.clock ?? clock,
        unitOfWork,
        options.domainEvents ?? new DomainEventBus(() => {}),
        kinds,
        {
            lockWaitMs: options.lockWaitMs ?? PATIENT.lockMs,
            passMs: options.passMs ?? Infinity,
            isTemporary: isTemporaryDatabaseError,
        }
    );
}

/**
 * Makes saving the arrived report of these arrivals take `seconds`, as a long settle would: past
 * any query limit below that. Their safe endings stay quick.
 */
export async function slowDown(
    { database }: ArrivalDatabase,
    ids: ReadonlyArray<string>,
    seconds = 1
) {
    await database.execute(`
        create table if not exists slow_arrivals (id text primary key);
        create or replace function slow_report() returns trigger language plpgsql as $$ begin
            if new.type = '${TEST_REPORT}'
                and exists (select 1 from slow_arrivals where id = new.payload->>'arrivalId') then
                perform pg_sleep(${seconds});
            end if;
            return new;
        end $$;
        create or replace trigger slow_report before insert on reports
            for each row execute function slow_report();
    `);
    for (const id of ids) {
        await database.execute(`insert into slow_arrivals values ('${id}')`);
    }
}

/** Ends what slowDown did: the database is quick again. */
export async function speedUp({ database }: ArrivalDatabase) {
    await database.execute("delete from slow_arrivals");
}

/** Work of the test's own, such as a player's action that holds locks meanwhile. */
export function transaction<T>(
    { database }: ArrivalDatabase,
    work: (repositories: Repositories) => Promise<T>
): Promise<T> {
    return new PgUnitOfWork(database, PATIENT).run(work);
}

/** Bases saved at `start`, with nothing going on, in id order as arrivals list them. */
export async function insertBases(
    { database }: ArrivalDatabase,
    count: number
): Promise<Array<string>> {
    const [world] = await database.select().from(schema.worlds);
    const bases = Array.from({ length: count }, (_, index) => ({
        id: randomUUID(),
        accountId: randomUUID(),
        homeWorldId: world.id,
        mapWorldId: world.id,
        name: `base ${index}`,
        resources: {},
        resourcesAt: start,
        buildings: {},
        x: index * 4,
        y: 0,
        version: 1,
    }));
    await database
        .insert(schema.accounts)
        .values(bases.map(({ accountId }) => ({ id: accountId, createdAt: start })));
    await database.insert(schema.bases).values(bases);

    return bases.map(({ id }) => id).toSorted();
}

/** Adds an arrival of the test kind under the locks of its bases; returns its id. */
export function add(
    state: ArrivalDatabase,
    plan: Parameters<typeof testArrival>[0]
): Promise<string> {
    return transaction(state, (repositories) => addArrival(repositories, testArrival(plan)));
}

/** The test kind's reports, as the inbox has them: which arrival, on which base, dated when. */
export async function testReports({ database }: ArrivalDatabase, type: string = TEST_REPORT) {
    const { rows } = await database.execute<{ arrivalId: string; baseId: string; at: Date }>(`
        select payload->>'arrivalId' as "arrivalId", base_id as "baseId", at from reports
        where type = '${type}' order by at, base_id
    `);
    return rows.map((row) => ({ ...row, at: new Date(row.at) }));
}

/** The ids of the arrivals on the list. */
export async function waitingIds({ database }: ArrivalDatabase): Promise<Array<string>> {
    const rows = await database.select({ id: schema.arrivals.id }).from(schema.arrivals);
    return rows.map(({ id }) => id).toSorted();
}

function dateOf(value: string | null): Date | null {
    return value === null ? null : new Date(value);
}

/** An arrival on the list as the database has it, with its tries. */
export async function listed({ database }: ArrivalDatabase, id: string) {
    const { rows } = await database.execute<{
        tries: number;
        failures: number;
        lastError: string | null;
        retryAt: string | null;
        failedAt: string | null;
    }>(
        `select tries, failures, last_error as "lastError", retry_at as "retryAt",
            failed_at as "failedAt" from arrivals where id = '${id}'`
    );
    const [row] = rows;
    return row ? { ...row, retryAt: dateOf(row.retryAt), failedAt: dateOf(row.failedAt) } : null;
}

/** The arrivals ended safely, as the database keeps them. */
export async function endedArrivals({ database }: ArrivalDatabase) {
    return database.select().from(schema.endedArrivals).orderBy(schema.endedArrivals.dueAt);
}

/** When a base was last settled. */
export async function settledAt({ database }: ArrivalDatabase, baseId: string): Promise<Date> {
    const { rows } = await database.execute<{ at: Date }>(
        `select resources_at as at from bases where id = '${baseId}'`
    );
    return new Date(rows[0].at);
}
