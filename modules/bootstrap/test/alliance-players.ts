import type { AllianceView } from "@4x-engine/application";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";

import { createAccount } from "./accounts.js";

type Method = "GET" | "POST" | "PATCH" | "DELETE";

type ReportView = { id: string; type: string; at: string; payload: Record<string, unknown> };

/** A new account with a base on `app`, and helpers to call its alliance routes. */
export async function foundPlayer(app: FastifyInstance) {
    const { accountId, headers } = await createAccount(app);
    const base = await app.inject({ method: "POST", url: "/bases", headers });
    expect(base.statusCode, base.body).toBe(201);
    const { id } = base.json<{ id: string }>();
    /** `on` is another server on the same database. */
    const send = (method: Method, path: string, payload?: object, on = app) =>
        on.inject({
            method,
            url: `/bases/${id}/alliance${path}`,
            headers,
            ...(payload ? { payload } : {}),
        });

    return {
        id,
        accountId,
        headers,
        send,
        get: (path = "") => send("GET", path),
        post: (path: string, payload?: object) => send("POST", path, payload),
        /** Its reports of `type`, newest first; those of one moment in any order. */
        async reports(type: string): Promise<Array<ReportView>> {
            const inbox = await app.inject({ url: `/bases/${id}/reports`, headers });
            return inbox
                .json<{ reports: Array<ReportView> }>()
                .reports.filter((report) => report.type === type);
        },
    };
}

/** The reports but those of bases joining an alliance, for a test about something else. */
export function withoutJoins<Report extends { type: string }>(
    reports: ReadonlyArray<Report>
): Array<Report> {
    return reports.filter(({ type }) => type !== "alliance.memberJoined");
}

export type Player = Awaited<ReturnType<typeof foundPlayer>>;

/** An alliance led by `leader`, with the `others` admitted in their order. */
export async function allianceOf(leader: Player, ...others: Array<Player>): Promise<string> {
    const created = await leader.post("", { name: `A ${crypto.randomUUID().slice(0, 8)}` });
    expect(created.statusCode, created.body).toBe(201);
    const { id } = created.json<{ id: string }>();
    for (const other of others) {
        const asked = await other.post("/request", { allianceId: id });
        expect(asked.statusCode, asked.body).toBe(200);
        const approved = await leader.post("/approve", { baseId: other.id });
        expect(approved.statusCode, approved.body).toBe(200);
    }

    return id;
}

/** The members' base ids, sorted, as `viewer` reads the alliance. */
export async function memberIds(
    app: FastifyInstance,
    allianceId: string,
    viewer: Player
): Promise<Array<string>> {
    const alliance = await app.inject({ url: `/alliances/${allianceId}`, headers: viewer.headers });
    expect(alliance.statusCode, alliance.body).toBe(200);

    return alliance
        .json<AllianceView>()
        .members.map(({ baseId }) => baseId)
        .toSorted();
}
