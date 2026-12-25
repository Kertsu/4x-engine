import { createServer, connect as openSocket, type Socket } from "node:net";

import { connect, schema, type Connection, type ConnectOptions } from "@4x-engine/persistence";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { expect, onTestFinished } from "vitest";

/** Long enough that a slow machine doesn't fail a wait that only needs time. */
export const WAIT = { timeout: 20_000, interval: 20 };

/**
 * A Postgres of the test file's own, where every test gets an empty database. Its data is in
 * memory: on disk, removing the tens of thousands of files that many databases leave can take
 * longer than a hook may on a busy machine.
 */
export async function startPostgres() {
    const container = await new PostgreSqlContainer("postgres:17-alpine")
        .withTmpFs({ "/var/lib/postgresql/data": "rw" })
        .start();

    return {
        stop: () => container.stop(),
        async createDatabase(): Promise<string> {
            const name = `test_${crypto.randomUUID().replaceAll("-", "")}`;
            const admin = connect(container.getConnectionUri());
            await admin.db.execute(`create database ${name}`);
            await admin.close();

            const url = new URL(container.getConnectionUri());
            url.pathname = name;
            return url.href;
        },
    };
}

/** A connection pool of the test itself, closed when the test ends. */
export function connectForTest(url: string, options?: ConnectOptions): Connection["db"] {
    const { db, close } = connect(url, options);
    onTestFinished(close);

    return db;
}

/** Waits until `count` other sessions of this database match the condition on pg_stat_activity. */
export async function expectSessions(
    database: Connection["db"],
    where: string,
    count: number,
    limit = WAIT
) {
    await expect
        .poll(async () => {
            const { rows } = await database.execute<{ count: number }>(`
                select count(*)::int as count from pg_stat_activity
                where datname = current_database() and pid <> pg_backend_pid() and ${where}
            `);
            return rows[0].count;
        }, limit)
        .toBe(count);
}

/** Ends every other session of this database that matches, as a database restart would. */
export async function terminateSessions(
    database: Connection["db"],
    where: string
): Promise<number> {
    const { rows } = await database.execute(`
        select pg_terminate_backend(pid) from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and ${where}
    `);
    return rows.length;
}

/**
 * Makes creating an account take as long as the device label of its session says: "sleep 5"
 * sleeps 5 seconds in the insert of the session and "commit 5" in the commit. "fail" fails.
 */
export async function slowDownAccounts(database: Connection["db"]) {
    await database.execute(`
        create function slow_account() returns trigger language plpgsql as $$ begin
            if new.device_label like tg_argv[0] || ' %' then
                perform pg_sleep(split_part(new.device_label, ' ', 2)::float);
            elsif new.device_label = 'fail' then
                raise exception 'told to fail';
            end if;
            return new;
        end $$;
        create trigger slow_insert before insert on sessions
            for each row execute function slow_account('sleep');
        create constraint trigger slow_commit after insert on sessions
            deferrable initially deferred for each row execute function slow_account('commit');
    `);
}

/**
 * A way to the database that can freeze: connections stay open and new ones are accepted, but
 * nothing gets through in either direction, as when the database hangs or fails over.
 */
export async function startProxy(databaseUrl: string) {
    const target = new URL(databaseUrl);
    const sockets = new Set<Socket>();
    let frozen = false;

    const forward = (from: Socket, to: Socket) => {
        sockets.add(from);
        from.on("data", (chunk) => to.write(chunk));
        // Nothing to do: "close" always follows.
        from.on("error", () => {});
        from.on("close", () => {
            sockets.delete(from);
            to.destroy();
        });
        if (frozen) {
            from.pause();
        }
    };
    const server = createServer((client) => {
        const upstream = openSocket(Number(target.port), target.hostname);
        forward(client, upstream);
        forward(upstream, client);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => {
        server.close();
        for (const socket of sockets) {
            socket.destroy();
        }
    });

    const address = server.address();
    const url = new URL(databaseUrl);
    url.hostname = "127.0.0.1";
    url.port = String(address !== null && typeof address === "object" ? address.port : 0);

    return {
        url: url.href,
        freeze() {
            frozen = true;
            for (const socket of sockets) {
                socket.pause();
            }
        },
        /** Ends every connection. New ones get through again. */
        cut() {
            frozen = false;
            for (const socket of sockets) {
                socket.destroy();
            }
        },
        thaw() {
            frozen = false;
            for (const socket of sockets) {
                socket.resume();
            }
        },
    };
}

/** Leaves the first step, for node-1, one row to delete, and the later memberships step too. */
export async function insertOldRows(
    database: Pick<Connection["db"], "insert" | "execute">,
    baseId: string
) {
    const [first, second] = [new Date("2020-01-01"), new Date("2020-01-02")];
    const {
        rows: [{ worldId }],
    } = await database.execute<{ worldId: string }>(
        `select map_world_id as "worldId" from bases where id = '${baseId}'`
    );
    await database.insert(schema.nodeArrivals).values(
        [first, second].map((arrivesAt) => ({
            // node-1 on the base's map.
            worldId,
            nodeId: "node-1",
            baseId,
            marchId: crypto.randomUUID(),
            arrivesAt,
            // Enough to empty it, so it has refilled before the next one.
            army: { "unit-a": 3 },
            modifiers: [],
            loadPercent: 0,
            speedPercent: 0,
        }))
    );
    await database.insert(schema.allianceMemberships).values({
        baseId,
        allianceId: crypto.randomUUID(),
        // Over before the first of those rows, which may ask about it.
        joinedAt: new Date("2019-12-30"),
        leftAt: new Date("2019-12-31"),
    });
}
