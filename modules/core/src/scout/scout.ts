export type Scout = {
    id: string;
    senderBaseId: string;
    targetBaseId: string;
    startedAt: Date;
    arrivesAt: Date;
    returnsAt: Date;
    recalledAt: Date | null;
};

/** From the moment it is saved, also when a clock ahead sent it and it starts after `now`. */
export function isScoutOut(scout: Scout, now: Date): boolean {
    return now < scout.returnsAt;
}
