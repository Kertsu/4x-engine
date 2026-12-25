# Alliances

An alliance member can lead or join a [rally](rallies.md). A rally uses membership at launch to decide who actually fights, not membership at the time it is read.

The roster includes each current member's live [public profile](profiles.md), with the alliance's current tag. To the members, and to nobody else, it also shows how much each of them may still receive today, `intakeLeft` (see [the daily limit](transfers.md#the-daily-limit)). Pending join requests are not members.

Membership writes, a founding among them, lock the existing alliance before the bases that change. An attack or a rally that one of those is in needs no other lock: its [launch](rallies.md#the-launch) and its [landing](attacking-bases.md#when-it-lands) judge the alliances once, under the locks of everybody in it, and save every side. A disband also locks every base the alliance has invited. A departure also locks both ends of every active reinforcement it recalls, retrying if a send or recall changed that set while it waited.

An alliance is a named group of bases that don't fight each other. A base is in at most one. The base that creates an alliance is its leader; any other joins as the alliance's [join policy](#joining) says, up to `allianceSize` members if `base.json` sets it (`ALLIANCE_FULL`, 409; no cap otherwise). A base in no alliance has at most one pending request (a new one replaces it) and can cancel it; the leader, or a member whose rank has `approveRequests` (see [Ranks and titles](#ranks-and-titles)), can approve or reject it, and any member can list the requests. Requests don't expire, and an approval that is refused keeps the request. A request goes when the base joins or founds an alliance, and every request to an alliance goes when it closes or disbands; approving or rejecting one that is gone, or asks another alliance, is `UNKNOWN_REQUEST` (404). Any member can leave. The leader can kick any other member, and a member whose rank has `kick` can kick members of a lower rank (`NOT_PERMITTED`, 409, otherwise; `UNKNOWN_MEMBER`, 400, for a base that isn't another member). A leader who leaves hands over to the highest-ranked member left, the longest-standing of them on a tie (so the longest-standing member when there are no ranks), and the last member to leave disbands the alliance. The leader can also hand the lead to another member at any time, and that member's rank and title go to the old leader, minus the title. The leader can disband the alliance at once, with no confirmation and no delay. A disband ends every stint, so every member waits out the cooldown, and every request and invite to the alliance goes. The leader can set a description of up to 500 characters (`DESCRIPTION_TOO_LONG`, 400); it starts empty. Anyone else trying these gets `NOT_PERMITTED` (409). If `base.json` sets `allianceCooldownSeconds`, a base whose stint ended for any reason (it left, was kicked, or was the last member of a disbanded alliance) can't found an alliance, ask to join one or join an open one until that many seconds after the end of its latest stint (`ALLIANCE_COOLDOWN`, 409); no wait otherwise. The wait is computed from the stored `leftAt`, so nothing ticks and nothing new is stored. Approval needs no check of its own: a base with a pending request has been in no alliance since it made the request. Requesting or creating while already in an alliance is `ALREADY_IN_ALLIANCE` (409), and leaving or kicking while in none is `NOT_IN_ALLIANCE` (409). Membership changes lock the alliance's row, so two approvals can't pass the cap together. Leaving, a kick or a disband also recalls every [reinforcement](reinforcements.md) sent by or to a departing base. Every stint of a base in an alliance is kept with its `joinedAt` and `leftAt` (null while it lasts), dated at the request that made the change (or [a little later](#when-a-change-counts)), so the past never changes. A stint covers `(joinedAt, leftAt]`: a change takes effect just after the moment it is made, since a read at that moment may already have used the old membership.

### When a change counts

A founding, a join, a leave, a kick, a disband and the deletion of an account count from the server's time, read after their locks. When the base that changes, or either base of a [reinforcement](reinforcements.md) the change sends home, was saved to a later moment by a server whose clock is ahead, the change counts from that moment instead. So it always comes after the launches and fights that are saved for that base, which judged it by the alliance it was in. The reinforcements sent home by the change turn around at that moment too.

No change of a base counts from before its last one, which a server whose clock is ahead may have made. A base that has just left an alliance joins or founds the next one from the end of its last stint at the earliest, and one that has just joined leaves, is kicked or loses its alliance from its join at the earliest. A disband counts from the latest join among its members, for all of them. So a base is never in two alliances at once, and no stint ends before it began. The answer, the reports and the events of the change carry that moment, so it can be up to a few seconds later than the server's time.

A change of a [rank or title](#ranks-and-titles) counts from the server's time too, or from the change of membership that brings it. It never counts from before the join of the base that gets the seat, nor from before the last change of a seat it touches: when a seat that ends began, when the base last lost a rank or title of the same kind, in any alliance, and when anyone last lost the same one in this alliance. Everything that ends and begins with one change does so at one moment, such as a rank and the title lost with it, or the seats of an old and a new leader. In a disband, which gives nobody a seat, one that began later than the disband ends when it began, and all others end with the disband. So no rank or title ends before it began, and one with a single seat never has two holders at once. After a change by a server whose clock is ahead, a rank can therefore begin or end up to a few seconds after the join or the leave that it comes with.

## Joining

An alliance's `joinPolicy` says who may join it. A new alliance starts with `request`.

| `joinPolicy` | A base of its world that is in no alliance        |
| ------------ | ------------------------------------------------- |
| `open`       | Joins at once. It can still ask, as below.        |
| `request`    | Asks, and joins when a member approves.           |
| `closed`     | Can do neither: both are `ALLIANCE_CLOSED` (409). |

Under any policy, a base that has an [invite](#invites) can accept it.

Joining at once an alliance that isn't open is `ALLIANCE_NOT_OPEN` (409). The leader, or a member whose rank has `editJoinSettings`, changes the policy (`NOT_PERMITTED`, 409, for anyone else); setting the one it has changes nothing. Closing an alliance drops every request to join it, and each base that had asked gets an unread `alliance.requestDropped` report, `{ allianceId }`. A pack can also [push](notifications.md#alliances) a request to the members who may approve it. Opening one lets nobody in by itself: the requests stay, to be approved or rejected, and a base that waits can join.

However a base comes in, the same holds: it starts at the lowest rank, or at the one its invite names, needs a free place there and in the alliance (`RANK_FULL` and `ALLIANCE_FULL`, 409), and loses its request and all invites it has. Every member, the new one included, gets an unread `alliance.memberJoined` report, `{ allianceId, baseId, joinedBy }`, where `joinedBy` is `request`, `open` or `invite`. An inbox has one per base that joined: the next join of that base, into any alliance and by any way in, takes the place of the one before, as the newest and unread. It shows at most 10 of them: the next base's takes the place of the oldest. So joining and leaving again and again pushes no other report out, whether one base does it or many (see [Report inbox](map-encounters-marches.md#report-inbox)). The bases that only get a report are not settled or saved. A pack can also [push](notifications.md#alliances) an approval to the player of the base that was let in.

### Requirements

An alliance's `requirements` say what a base needs to join it at once, or to ask. There is one so far: `minPower`, the least [power](power.md), a whole number from 0, or null for none. A new alliance has none. Whoever may change the join policy sets it, in the same way; what a change leaves out stays as it is.

A base below it gets `REQUIREMENTS_NOT_MET` (409). The base is settled first, so units that finished training meanwhile count, and when it is let through it is saved too, so its profile shows the power that was checked. A `minPower` of null or 0 stops nobody, and then the base is neither settled nor saved.

- **The order of the refusals.** This one comes last, so a base that hears it could join or ask otherwise:
    - joining at once: `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE`, `ALLIANCE_CLOSED` or `ALLIANCE_NOT_OPEN`, `WRONG_WORLD`, `ALLIANCE_COOLDOWN`, `ALLIANCE_FULL`, `RANK_FULL`, `REQUIREMENTS_NOT_MET`;
    - asking: `UNKNOWN_ALLIANCE`, `ALREADY_IN_ALLIANCE`, `WRONG_WORLD`, `ALLIANCE_CLOSED`, `ALLIANCE_COOLDOWN`, `REQUIREMENTS_NOT_MET`.
- **Members decide for themselves.** An approval and an [invite](#invites) don't look at the requirements.
- **Requests that wait stay** when `minPower` is raised, and can still be approved. Asking the same alliance again is a new request, and is checked. One that is refused leaves the request the base has, to whichever alliance.
- **A member stays**, whatever its power does later.
- **A server of the version before**, running beside a new one during a deploy, doesn't know the requirements: it lets in a base, and takes its request, as the join policy alone says, leaves `requirements` out of its answers and `joinPolicy` out of the browser, and refuses to set them (400). It keeps what a new server has set.

## Invites

The leader, or a member whose rank has `invite`, invites a base that is in no alliance (`ALREADY_IN_ALLIANCE`, 409), of the alliance's world (`WRONG_WORLD`, 409), under any join policy and also while the alliance is full: an invite holds no place. An unknown base, or one of a deleted account, is `UNKNOWN_BASE` (400). `base.json` may set two limits:

| Setting                 | Meaning                                                                                                                                                                       | Default          |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `allianceInviteSeconds` | How long an invite waits, at most 31,536,000 (a year). From its end on it counts for nothing and is in no list; [pruning](pruning.md#alliance-invites) deletes it.            | 604,800 (7 days) |
| `allianceInviteLimit`   | How many invites of one alliance may wait at once (`INVITE_LIMIT_REACHED`, 409), at most 1,000, since a disband locks the base of each. Those that a base has aren't limited. | 50               |

Both are positive whole numbers; the pack is rejected at load otherwise, or above the maximum. An invite keeps the end it was sent with when a new pack changes them.

- **Rank.** An invite may name the rank the base will start at (`UNKNOWN_RANK`, 400), which is fixed when it is sent. The leader names any rank, others only ranks below their own (`NOT_PERMITTED`, 409). Without one it is the lowest, which is what every other way in gives. So a member of the lowest rank can invite too if that rank has `invite`, without naming a rank. If the pack has dropped the rank by the time the base accepts, it starts at the lowest.
- **The newest invite counts.** Inviting a base again while an invite waits replaces it, with the new sender, rank and end, also when the new rank is lower and whoever sent the one before. It takes no second place in the limit.
- **Report.** The base gets an unread `alliance.invited` report, `{ allianceId, byBaseId, rankId, expiresAt }`. An inbox has one per alliance: each new invite's takes the place of the one before, also after a revoke or a decline, as the newest and unread. So it tells the rank and the end that count now. An inbox shows at most 10 of them: the next alliance's takes the place of the oldest, whose invite stays and can still be accepted. So nobody pushes other reports out by inviting again and again, or by founding an alliance, inviting and disbanding (see [Report inbox](map-encounters-marches.md#report-inbox)).
- **Accepting** joins as [above](#joining). The invite stays when the alliance or the rank is full, or while the base waits out its cooldown (`ALLIANCE_COOLDOWN`, 409). A base has any number of invites, and accepts one.
- **An invite is the alliance's.** It stays when the member who sent it leaves, is kicked, loses the rank or deletes the account, and any member with `invite` can revoke it, whoever sent it. It goes when it is accepted, declined or revoked, when the base joins or founds any alliance or its account is [deleted](accounts.md#when-it-is-carried-out), and when the alliance disbands. Accepting, declining or revoking one that is gone is `UNKNOWN_INVITE` (404).

A base lists the invites it has, and every member those of the alliance. A pack can also [push](notifications.md#alliances) an invite to the base's player.

## Worlds

An alliance belongs to its founder's [home world](worlds.md#home-world) for good. A base can join, ask to join or be invited to only an alliance of its own home world (`WRONG_WORLD`, 409). No base ever changes world, so a request stays one to an alliance of the base's world.

## Identity

An alliance's name is trimmed and must not be blank (`INVALID_NAME`, 400) or match the [profile](profiles.md) `bannedNamePatterns` (`NAME_NOT_ALLOWED`, 400). Names are unique within a [world](#worlds), compared case-insensitively on the trimmed text (`NAME_TAKEN`, 409). This holds in every pack. The leader, or a member whose rank has `editIdentity`, renames the alliance (`NOT_PERMITTED`, 409, for anyone else). A name equal to the current one after trimming changes nothing; a case-only change counts. A rename or a disband frees the old name at once. Without [`allianceTag`](#tags), renames are free and have no cooldown. With it, every change of name or tag waits out `changeCooldownSeconds` since the alliance's last change (`IDENTITY_COOLDOWN`, 409) and the acting base pays `changeCost` (`INSUFFICIENT_RESOURCES` or `INSUFFICIENT_ITEMS`, 409). One request that changes both charges once and starts one cooldown; an unchanged request costs nothing and needs no wait. Founding starts no cooldown, and neither does a change while the pack has no `allianceTag`.

## Tags

A pack opts in to alliance tags, a short code such as `[ABC]` shown with member names, in `base.json`:

```json
{
    "allianceTag": {
        "minLength": 2,
        "maxLength": 4,
        "changeCooldownSeconds": 86400,
        "changeCost": { "resources": { "gems": 50 }, "items": { "rename-token": 1 } }
    }
}
```

`minLength` and `maxLength` count code points; `changeCooldownSeconds` and `changeCost` are optional. The pack is rejected at load for a value that isn't a positive whole number, a `minLength` above `maxLength`, an unknown key, or an unknown resource or item. A tag holds Unicode letters and decimal digits only, keeps its case, and must not match the [profile](profiles.md) `bannedNamePatterns` (`INVALID_TAG` and `TAG_NOT_ALLOWED`, 400). With `allianceTag`, founding an alliance needs a tag; without it, alliances have no tag (null) and asking for one is `INVALID_TAG`. Tags are unique within a world, compared case-insensitively (`TAG_TAKEN`, 409); a tag change or a disband frees the old tag at once. The leader, or a member whose rank has `editIdentity`, changes the tag as it renames the alliance (see [Identity](#identity)): an unchanged tag changes nothing, and a case-only change counts. An alliance founded before the pack had tags keeps none until it sets one. A tag change scores an [`alliance.tagChanged`](events.md#facts) fact for the acting base and files an unread `alliance.tagChanged` report, `{ allianceId, oldTag, newTag, byBaseId }`, to every member, the acting one included. An inbox has one per alliance: the next change takes the place of the one before, as the newest and unread, and it shows at most 10 of them, as with [joins](#joining). So changing the tag to and fro pushes no other report out. A tag change locks the alliance and the acting base; the other members' bases only get the report. Every replaced tag is kept with the moment it was replaced, and so is the tag an alliance had when it disbanded, so the tag at any past moment can be read, as [reports](profiles.md#public-display) do; as with membership, a change at a moment takes effect just after it. Kept tags are never pruned.

## Ranks and titles

`base.json` may list `allianceRanks`, lowest first, each `{ id, cap?, permissions?, reward? }`: `cap` is the most members one alliance may have at that rank (no cap if unset), and `permissions` picks from `approveRequests` (approve and reject join requests), `kick` (remove members of a lower rank), `postAnnouncements` (publish to the alliance feed), `editIdentity` (rename the alliance, see [Identity](#identity)), `editJoinSettings` (change its [join policy](#joining) and [requirements](#requirements)) and `invite` (send and revoke [invites](#invites)). It may also list `allianceTitles`, each `{ id, seats, minRank?, reward? }`: a seat, such as an officer post, that the leader gives to at most `seats` members ranked at least `minRank`. The leader is one seat above every rank and can do everything. A new member, and one who rejoins, starts at the lowest rank, or the one its [invite](#invites) names, with no title (`RANK_FULL`, 409, when that rank is at its cap, and the request or invite stays). Only the leader moves another member to a rank (`RANK_FULL` at the cap, `UNKNOWN_RANK`, 400) or gives or takes a title (`RANK_TOO_LOW` below its `minRank`, `TITLE_FULL` when its seats are taken, 409; `UNKNOWN_TITLE`, 400). A member demoted below its title's `minRank` loses the title. Leaving frees the member's rank and title. The member who takes over as leader leaves its rank and title. Rank and title stints are independent of membership history and never affect who was allied when. The engine knows no rank or title names; the client names them. The pack is rejected at load for duplicate rank or title ids, a cap or seat count that isn't a positive whole number, an unknown or repeated permission, or a `minRank` that isn't a rank. With no ranks, the alliance works as described above: the leader can do everything, and other members can do none of it.

## Interval rewards

A rank or title's optional `reward` is `{ intervalSeconds, resources?, items? }`. Intervals and quantities are positive whole numbers; at least one known resource or item is required. If any seat has a reward, `base.json` must set `allianceRewardExpirySeconds` to a positive whole number. Each seat earns its fixed payout after every full interval held, counted from when the base gained that seat. Rank and title payouts stack and their clocks run independently. Changing or losing a seat ends its clock and forfeits the unfinished interval. A completed payout stays claimable, even after leaving, until its own expiry. The leader seat pays nothing. Seats that existed before the feature start their reward clocks at migration, not retroactively.

Nothing ticks or credits rewards automatically. A client lists available payouts and can claim one or all, including any beyond the first page. A claim adds resources up to their [storage caps](README.md#resources) (overflow is lost) and adds items to inventory. The credit and claim are saved together, so a payout can never be claimed twice. Maintenance removes closed rank and title stints once no payout they could have earned can still be claimed (`roleStints` in the prune counts). Open stints and membership pruning are unchanged by reward expiry.

## Announcements

Every current member can read the alliance's feed, including posts from before joining. Leaving or being kicked removes access but does not erase posts. The leader or a member whose rank grants `postAnnouncements` can post. Text is trimmed, must be nonblank, and is limited to 500 Unicode code points. Clients render it as plain text. Each alliance can post once per 60 seconds, shared across all authors. A successful post keeps only the newest 50; nothing expires by age or needs scheduled pruning. Disbanding deletes the feed. Individual posts cannot be edited or deleted.

Clients read the first page over HTTP, and can pass the returned cursor to read older posts. Members' live sockets get each new post, members who join or leave, and new rallies as they happen (see [the alliance feed](../live-updates.md#the-alliance-feed)); polling keeps working without them.

## Build help

A pack opts in with `"allianceBuildHelp": { "secondsPerHelp": 30, "maxHelpers": 5 }` in `base.json`; both values must be positive whole numbers. A current member asks for help on one running upgrade using its `buildingId`, its [`slot`](building-slots.md) and its `targetLevel`; `slot` may be left out for a building with one slot, as for a build, and the request shows it. Other current members of the same alliance can each shorten that upgrade once, regardless of rank, up to the configured cap. A help cannot finish a build before the time it is given. The feed includes capped requests until the upgrade ends, with the count and whether the caller has helped.

Each help saves `secondsPerHelp` plus the requester's `buildHelpBonusSeconds` from current settled levels (one per built instance of a building, and one per research) and perks active when help is given. Bonuses are positive whole seconds; omission adds zero. Each level sets its full bonus, not an increase from the previous level. Different perk groups stack; perks in the same group replace one another. A perk expiring exactly when help is given doesn't count. A `secondsPerHelp` value of 30 plus 10 from research, 5 from a building and 5 from an active perk saves 50 seconds, or 45 after the perk expires. A level finishing or a perk starting, being replaced, or expiring never changes the target timer on its own. Bonuses don't enable build help without `allianceBuildHelp`.

Requests are scoped to the requester's current membership stint. Leaving, being kicked, or disbanding closes the request. A fresh request after joining does not reset the upgrade's helper count or allow repeat help. Completed builds disappear from the feed even before the base saves; the next save drops their help state with the job. A help moves the [push](notifications.md#jobs) of the build it shortens, for the requester. No rewards, training or research help, ticks, or push notifications about requests and helps themselves.

## Member count

Each alliance stores how many members it has. Every change to an alliance counts its current memberships again in the same transaction, under its lock, and never adds or subtracts one. So a count that is wrong, as a server of the version before can leave it during a rolling deploy, is right again after the alliance's next change.

## Browser

A player who looks for an alliance can list and search those of its base's [world](#worlds), in every pack and whether the base is in an alliance or not. The list shows each alliance's name, tag, description, [join policy](#joining), [requirements](#requirements), current member count, `allianceSize`, whether it is full, its [power](power.md#an-alliances-power), and its leader's live [public profile](profiles.md), without a [VIP level](vip.md#public-level). Closed alliances are listed too, and so are those whose requirements the base doesn't meet. It doesn't list the members; read the alliance itself for those. Reading the list takes no locks.

The alliances with the most power come first. Among equals, those with room come before full ones, then those with the most members, then the newest. In a pack that gives no power all are equal, so only the rest of the order counts. A search finds a part of a name or tag. It is trimmed, may have up to 50 characters (`INVALID_QUERY`, 400), and an empty one finds every alliance. The alliance whose tag is exactly the search comes first, also when it is full or weak. Case is ignored by the rule that keeps [names](#identity) and [tags](#tags) unique, which lowers one letter to one letter in any script: `ÉLAN` finds `Élan`, but `elan` doesn't, nor does `strasse` find `Straße`. `%`, `_` and `\` stand for themselves.

A page has 20 alliances and a cursor to the next one, which belongs to its search. The cursor is a place in the order, not an alliance, so it works on when that alliance disbands or its power changes. An alliance that gains or loses power or members between two pages can show up twice or not at all.

Every page works out the power of every alliance in the world, or of every one the search finds, so it is a [heavy read](power.md#what-a-page-costs): only a few run at once on a server, and the others wait for their turn, at most 5 seconds by default, before they get `503 SERVER_BUSY`. A search that finds few alliances is fast by itself, but waits in the same line.

A server of the version before power knows neither the number nor the order. Its cursor holds no power, so the pages after it keep to the order without power up to the last one: a list that began on such a server shows every alliance once, whichever servers answer. It takes a cursor of a new server too, and goes on from that alliance in its own order, so a list that began by power and meets such a server on the way can miss alliances, or show some twice, until it is read again from the start.
