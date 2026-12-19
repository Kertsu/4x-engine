import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { runMigrations, type Connection, type DatabaseLimits } from "@4x-engine/persistence";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/app.js";
import { serverLogger } from "../src/log/server-logger.js";
import { createAccount, type TestAccount } from "./accounts.js";
import { copyFixturePack } from "./content-packs.js";
import { spawnServer } from "./server-process.js";
import { createApp } from "./test-app.js";
import {
    connectForTest,
    expectSessions,
    startPostgres,
    terminateSessions,
    WAIT,
} from "./test-database.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * In a chat text and a base's name: letters only, as a name may hold. No log line may hold it, nor
 * a refresh token, its secret or the hash of it.
 */
const MARKER = "Qzvxmarker";

/** In seconds. Longer than a test may take, so a limit must cut it short. */
const FOREVER = 60;

/** No other limit may step in for the one a test sets. */
const PATIENT: DatabaseLimits = {
    connectionMs: FOREVER * 1000,
    queryMs: FOREVER * 1000,
    lockMs: FOREVER * 1000,
    transactionMs: FOREVER * 1000,
    longTransactionMs: FOREVER * 1000,
    idleTransactionMs: FOREVER * 1000,
};

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let contentPackDir: string;
let databaseUrl: string;
/** The test's own way in. Its sessions have no limits. */
let database: Connection["db"];

beforeAll(async () => {
    postgres = await startPostgres();
    contentPackDir = await copyFixturePack();
    await writeFile(join(contentPackDir, "chat.json"), JSON.stringify({ world: {} }));
    const rolePath = join(contentPackDir, "roles.json");
    const roles: unknown = JSON.parse(await readFile(rolePath, "utf8"));
    if (!Array.isArray(roles)) {
        throw new Error("the fixture has no list of roles");
    }
    await writeFile(rolePath, JSON.stringify([...roles, { id: "writer", grants: { rename: 1 } }]));
}, 120_000);

afterAll(async () => {
    if (contentPackDir) {
        await rm(contentPackDir, { force: true, recursive: true });
    }
    await postgres?.stop();
});

beforeEach(async () => {
    databaseUrl = await postgres.createDatabase();
    database = connectForTest(databaseUrl);
});

/** A server on the test's database, and every line it logs. */
async function startApp(
    databaseLimits: Partial<DatabaseLimits> = {},
    config: Partial<AppConfig> = {}
): Promise<{ app: FastifyInstance; log: () => string }> {
    const lines: Array<string> = [];
    const app = await createApp({
        databaseUrl,
        contentPackDir,
        authSecret: "test",
        databaseLimits: { ...PATIENT, ...databaseLimits },
        logger: serverLogger({ write: (line: string) => void lines.push(line) }),
        ...config,
    });
    onTestFinished(() => app.close());

    return { app, log: () => lines.join("") };
}

type Player = TestAccount & { baseId: string };

/** A player with a base and the fixture role that can rename it. */
async function playerWithRename(app: FastifyInstance): Promise<Player> {
    const account = await createAccount(app);
    const founded = await app.inject({ method: "POST", url: "/bases", headers: account.headers });
    expect(founded.statusCode).toBe(201);
    const baseId = founded.json<{ id: string }>().id;
    const assigned = await app.inject({
        method: "POST",
        url: `/bases/${baseId}/role`,
        headers: account.headers,
        payload: { roleId: "writer" },
    });
    expect(assigned.statusCode).toBe(200);
    return { ...account, baseId };
}

function rename(app: FastifyInstance, player: Player, name: string) {
    return app.inject({
        method: "PATCH",
        url: `/bases/${player.baseId}/profile`,
        headers: player.headers,
        payload: { name },
    });
}

/** A player whose base's name holds the marker, so that a chat post carries it twice. */
async function foundPlayer(app: FastifyInstance): Promise<Player> {
    const player = await playerWithRename(app);
    expect((await rename(app, player, MARKER)).statusCode).toBe(200);
    const { rows } = await database.execute(`select name from bases where id = '${player.baseId}'`);
    expect(rows).toEqual([{ name: MARKER }]);

    return player;
}

function post(app: FastifyInstance, player: { baseId: string; headers: object }, text: string) {
    return app.inject({
        method: "POST",
        url: `/bases/${player.baseId}/chat/world/messages`,
        headers: player.headers,
        payload: { text },
    });
}

/**
 * Makes a chat post do what its text says: "sleep" sleeps, "fail" fails with the text in its
 * message, detail and hint, and in the context Postgres adds.
 */
async function troubleChat() {
    await database.execute(`
        create function trouble_chat() returns trigger language plpgsql as $$ begin
            if new.text like 'sleep %' then
                perform pg_sleep(${FOREVER});
            elsif new.text like 'fail %' then
                raise exception 'told to fail: %', new.text using detail = new.text, hint = new.text;
            end if;
            return new;
        end $$;
        create trigger trouble_chat before insert on chat_messages
            for each row execute function trouble_chat();
    `);
}

/** `log` names the failed query and Postgres' code, and holds none of `secrets`. */
function expectWithoutValues(log: string, names: Array<string>, secrets: Array<string> = []) {
    for (const name of names) {
        expect(log).toContain(name);
    }
    for (const secret of [MARKER, ...secrets]) {
        expect(log).not.toContain(secret);
    }
    expect(log).not.toContain("params");
}

describe("a failed query logs its SQL and Postgres' code, without its values", () => {
    it("over the query limit", async () => {
        const { app, log } = await startApp({ queryMs: 1000 });
        const player = await foundPlayer(app);
        await troubleChat();

        const answer = await post(app, player, `sleep ${MARKER}`);

        expect(answer.statusCode).toBe(503);
        expect(answer.json()).toEqual({ error: "SERVER_BUSY", message: expect.any(String) });
        expect(answer.body).not.toContain(MARKER);
        expectWithoutValues(log(), [
            '"reason":"query_limit"',
            'Failed query: insert into \\"chat_messages\\"',
            '"code":"57014"',
            "at async",
        ]);
    });

    it("on a lost connection", async () => {
        const { app, log } = await startApp();
        const player = await foundPlayer(app);
        await troubleChat();

        const lost = post(app, player, `sleep ${MARKER}`);
        await expectSessions(database, "wait_event = 'PgSleep'", 1);
        await terminateSessions(database, "wait_event = 'PgSleep'");

        const answer = await lost;
        expect(answer.statusCode).toBe(503);
        expect(answer.body).not.toContain(MARKER);
        expectWithoutValues(log(), [
            '"reason":"connection_lost"',
            'Failed query: insert into \\"chat_messages\\"',
            '"code":"57P01"',
        ]);
    });

    it("that fails for any other reason", async () => {
        const { app, log } = await startApp();
        const player = await foundPlayer(app);
        await troubleChat();

        const answer = await post(app, player, `fail ${MARKER}`);

        expect(answer.statusCode).toBe(500);
        expect(answer.json()).toEqual({ error: "INTERNAL" });
        expectWithoutValues(log(), [
            'Failed query: insert into \\"chat_messages\\"',
            '"code":"P0001"',
            '"routine"',
        ]);
    });

    it("on a broken constraint", async () => {
        const { app, log } = await startApp();
        const player = await playerWithRename(app);
        await database.execute(
            `alter table bases add constraint no_marker check (name not like '%${MARKER}%') not valid`
        );

        const answer = await rename(app, player, MARKER);

        expect(answer.statusCode).toBe(500);
        expect(answer.json()).toEqual({ error: "INTERNAL" });
        expectWithoutValues(log(), [
            'Failed query: update \\"bases\\"',
            '"code":"23514"',
            '"constraint":"no_marker"',
            '"table":"bases"',
        ]);
    });

    it("that holds the hash of a refresh token", async () => {
        const { app, log } = await startApp({ lockMs: 1000 });
        const { refreshToken } = await createAccount(app);
        const secret = refreshToken.split(".")[1];
        const hash = createHash("sha256").update(secret).digest("hex");
        const holder = await database.$client.connect();
        onTestFinished(() => holder.release());
        await holder.query("begin; lock table spent_refresh_tokens in access exclusive mode");

        const answer = await app.inject({
            method: "POST",
            url: "/auth/refresh",
            payload: { refreshToken },
        });
        await holder.query("rollback");

        expect(answer.statusCode).toBe(503);
        expectWithoutValues(
            log(),
            ['"reason":"lock_limit"', 'spent_refresh_tokens\\"', '"code":"55P03"'],
            [secret, hash]
        );
    });

    it("in a loop", async () => {
        const { app, log } = await startApp({}, { pruneIntervalMs: 50 });
        const { refreshToken } = await createAccount(app);
        const hash = createHash("sha256").update(refreshToken.split(".")[1]).digest("hex");
        await database.execute(`
            create function keep_session() returns trigger language plpgsql as $$ begin
                raise exception 'told to keep %', old.refresh_token_hash
                    using detail = old.refresh_token_hash;
            end $$;
            create trigger keep_session before delete on sessions
                for each row execute function keep_session();
            update sessions set last_refreshed_at = '2000-01-01';
        `);

        await expect.poll(log, WAIT).toContain("maintenance failed");

        expectWithoutValues(
            log(),
            ['Failed query: delete from \\"sessions\\"', '"code":"P0001"'],
            [hash]
        );
    });

    it("at the boot, in a server process", async () => {
        await runMigrations(database);
        await database.execute(`
            create function no_world() returns trigger language plpgsql as $$ begin
                raise exception 'told to fail: %', new.name using detail = '${MARKER}';
            end $$;
            create trigger no_world before insert on worlds
                for each row execute function no_world();
        `);

        const server = spawnServer(databaseUrl);

        expect(await server.exited).toBe(1);
        expectWithoutValues(server.output(), [
            "the server failed to start",
            'Failed query: insert into \\"worlds\\"',
            '"code":"P0001"',
        ]);
    });
});
