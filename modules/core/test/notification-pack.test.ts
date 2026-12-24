import { expect, it } from "vitest";

import {
    enabledNotificationTriggers,
    parseContentPack,
    requireDisablable,
    wantsNotification,
} from "../src/index.js";

const files = {
    resources: [{ id: "food", defaultStorage: 100 }],
    buildings: [{ id: "hall", levels: [{ buildSeconds: 1 }, { buildSeconds: 1 }] }],
};

it("pushes nothing without notifications.json, or a trigger it doesn't list", () => {
    const without = parseContentPack(files);
    expect(without.notifications).toBeUndefined();
    expect(enabledNotificationTriggers(without)).toEqual([]);
    expect(wantsNotification(without, "job.done", [])).toBe(false);

    const pack = parseContentPack({ ...files, notifications: { triggers: { "job.done": {} } } });
    expect(pack.notifications).toEqual({
        triggers: { "job.done": { collapseSeconds: 0, playerCanDisable: true } },
    });
    expect(enabledNotificationTriggers(pack)).toEqual(["job.done"]);
    expect(wantsNotification(pack, "attack.incoming", [])).toBe(false);
});

it("lets a player turn off only what the pack lets them", () => {
    const pack = parseContentPack({
        ...files,
        notifications: {
            triggers: {
                "attack.incoming": { playerCanDisable: false },
                "job.done": { collapseSeconds: 60 },
            },
        },
    });

    expect(wantsNotification(pack, "job.done", ["job.done"])).toBe(false);
    expect(wantsNotification(pack, "attack.incoming", ["attack.incoming"])).toBe(true);
    expect(() => requireDisablable(pack, ["job.done"])).not.toThrow();
    expect(() => requireDisablable(pack, ["attack.incoming"])).toThrow(
        expect.objectContaining({ code: "NOTIFICATION_NOT_DISABLABLE" })
    );
    expect(() => requireDisablable(pack, ["march.returned"])).toThrow(
        expect.objectContaining({ code: "NOTIFICATION_NOT_DISABLABLE" })
    );
});

it.each([
    [{ triggers: { "attack.started": {} } }, /Unrecognized key.*attack\.started/],
    [{ triggers: { "job.done": { quietHours: 8 } } }, /Unrecognized key.*quietHours/],
    [{ triggers: { "job.done": { collapseSeconds: -1 } } }, /collapseSeconds/],
    [{ triggers: { "job.done": { collapseSeconds: 86_401 } } }, /collapseSeconds/],
    [{ triggers: { "job.done": { collapseSeconds: 1.5 } } }, /collapseSeconds/],
    [{ triggers: { "job.done": { playerCanDisable: "yes" } } }, /playerCanDisable/],
    [{ triggers: {}, sender: "fcm" }, /Unrecognized key.*sender/],
])("refuses %j", (notifications, message) => {
    expect(() => parseContentPack({ ...files, notifications })).toThrow(message);
});
