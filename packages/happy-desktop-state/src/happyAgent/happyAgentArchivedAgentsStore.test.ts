import {
    HappyAgentApiError,
    type HappyAgentClient,
    type SaveUserSettingRequest,
} from "@slopus/happy-agent-client";
import { afterEach, expect, it, vi } from "vitest";
import { connectHappyAgent } from "../happyAgentConnection/connectHappyAgent.js";
import type { HappyAgentConnection } from "../happyAgentConnection/types.js";
import {
    fakeHappyAgentDaemonCreate,
    type FakeHappyAgentDaemon,
} from "../testing/fakeHappyAgentDaemon.js";
import {
    happyAgentArchivedAgentsConnection,
    happyAgentArchivedAgentsStoreOwnedCreate,
    type HappyAgentArchivedAgentsStore,
} from "./happyAgentArchivedAgentsStore.js";
import { happyAgentAttentionStoreOwnedCreate } from "./happyAgentAttentionStore.js";
import type { HappyAgentBotId, HappyAgentSessionId } from "./happyAgentTypes.js";
import type { HappyAgentUserSettingsPersistence } from "./happyAgentUserSettings.js";

const connections: HappyAgentConnection[] = [];
const stops: (() => void)[] = [];

afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    for (const connection of connections.splice(0)) connection.close();
});

const CONNECTION = "local";
const ALPHA = "kalphaconversation" as HappyAgentSessionId;
const BETA = "kbetaconversation" as HappyAgentSessionId;
const GAMMA = "kgammaconversation" as HappyAgentSessionId;
const keyOf = (agentId: HappyAgentSessionId): string => `happy-desktop.agent.${agentId}`;

/** A standalone daemon (its one person is `null`) with ALPHA running in a project. */
function daemonOpen(owner: string | null = null): FakeHappyAgentDaemon {
    const daemon = fakeHappyAgentDaemonCreate();
    daemon.profileSet({ userId: owner });
    daemon.agentSeed(daemon.projectSeed().id, { id: ALPHA });
    return daemon;
}

/** Counts this window's own setting writes, which go through `client`. */
function clientCounted(
    daemon: FakeHappyAgentDaemon,
    save: HappyAgentClient["saveUserSetting"] = daemon.client.saveUserSetting,
) {
    const requests: { key: string; request: SaveUserSettingRequest }[] = [];
    const client = {
        ...daemon.client,
        async saveUserSetting(...args: Parameters<HappyAgentClient["saveUserSetting"]>) {
            requests.push({ key: args[0], request: args[1] });
            return save(...args);
        },
    } as HappyAgentClient;
    return { client, requests };
}

/**
 * Holds this window's next read of the person's settings once armed: the
 * daemon answers it at once, and the answer arrives only on release, so a
 * change made in between is newer than what the read reports.
 */
function readHeld(daemon: FakeHappyAgentDaemon) {
    let armed = false;
    let answered = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    return {
        arm: () => {
            armed = true;
        },
        answered: () => answered,
        release: () => release(),
        async getUserSettings(...args: Parameters<HappyAgentClient["getUserSettings"]>) {
            const answer = await daemon.client.getUserSettings(...args);
            if (!armed) return answer;
            armed = false;
            answered = true;
            await released;
            return answer;
        },
    };
}

/** One window's put-away conversations, following the person's settings on `daemon`. */
function windowOpen(
    daemon: FakeHappyAgentDaemon,
    options: {
        readonly client?: HappyAgentClient;
        readonly listed?: (agentId: HappyAgentSessionId) => boolean;
        readonly persistence?: HappyAgentUserSettingsPersistence;
        readonly following?: boolean;
        readonly now?: () => number;
    } = {},
) {
    const connection = connectHappyAgent({
        endpoint: "http://happy-agent.test/",
        token: "token",
        client: daemon.client,
        wait: () => new Promise((resolve) => setTimeout(resolve, 0)),
    });
    connections.push(connection);
    const owned = happyAgentArchivedAgentsStoreOwnedCreate({
        agentListed: (connectionId, agentId) =>
            connectionId === CONNECTION && (options.listed?.(agentId) ?? true),
        ...(options.persistence ? { persistence: options.persistence } : {}),
        ...(options.now ? { now: options.now } : {}),
    });
    const follow = (): void => {
        stops.push(
            owned.connectionFollow(CONNECTION, {
                client: options.client ?? daemon.client,
                sync: connection.sync,
            }),
        );
    };
    if (options.following !== false) follow();
    return { store: owned.store, follow };
}

const away = (store: HappyAgentArchivedAgentsStore) =>
    happyAgentArchivedAgentsConnection(store.get(), CONNECTION);
const heldValue = (daemon: FakeHappyAgentDaemon, agentId: HappyAgentSessionId) =>
    daemon.userSettingsGet().find((setting) => setting.key === keyOf(agentId))?.value ?? null;

it("puts a conversation away and back as the person's own setting, never touching the agent", async () => {
    const daemon = daemonOpen();
    const { client, requests } = clientCounted(daemon);
    const { store } = windowOpen(daemon, { client });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    const archiving = store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    // Shown at once, before the daemon answers.
    expect(away(store).agents.has(ALPHA)).toBe(true);
    expect(await archiving).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    expect(heldValue(daemon, ALPHA)).toEqual({ archived: true });

    // Another window of the same person follows it.
    const other = windowOpen(daemon);
    await vi.waitFor(() => expect(away(other.store).agents).toEqual(new Set([ALPHA])));

    expect(await store.agentsArchivedUpdate(CONNECTION, [ALPHA], false)).toEqual(
        new Map([[ALPHA, { type: "saved" }]]),
    );
    expect(heldValue(daemon, ALPHA)).toBeNull();
    expect(away(store).agents.size).toBe(0);
    await vi.waitFor(() => expect(away(other.store).agents.size).toBe(0));

    // One request per change, each carrying the time the person made it.
    expect(requests.map(({ request }) => request.value)).toEqual([{ archived: true }, null]);
    expect(requests.every(({ request }) => typeof request.updatedAt === "number")).toBe(true);
    // The conversation itself is never archived, stopped, or changed.
    expect(daemon.callCount("archiveAgent")).toBe(0);
    expect(daemon.callCount("unarchiveAgent")).toBe(0);
    expect(daemon.agentGet(ALPHA).archivedAt).toBeNull();
});

it("takes a repeat whose time equals the stored one, which is why a lost answer is never repeated", async () => {
    // The daemon's own rule, on which everything below rests: an equal time
    // is not older, so a repeat lands after a newer change and reverses it.
    const daemon = daemonOpen();
    const archived = await daemon.client.saveUserSetting(keyOf(ALPHA), {
        value: { archived: true },
        updatedAt: 1_000,
    });
    await daemon.client.saveUserSetting(keyOf(ALPHA), {
        value: null,
        updatedAt: archived.setting.updatedAt ?? undefined,
    });
    await daemon.client.saveUserSetting(keyOf(ALPHA), {
        value: { archived: true },
        updatedAt: archived.setting.updatedAt ?? undefined,
    });
    expect(heldValue(daemon, ALPHA)).toEqual({ archived: true });
});

it("settles a change whose answer was lost by reading the daemon, never by sending it again", async () => {
    const daemon = daemonOpen();
    let lose = true;
    const { client, requests } = clientCounted(daemon, async (...args) => {
        const answer = await daemon.client.saveUserSetting(...args);
        if (!lose) return answer;
        lose = false;
        throw new TypeError("The network connection was lost.");
    });
    const { store } = windowOpen(daemon, { client });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));
    const reads = daemon.callCount("getUserSettings");

    expect(await store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).toEqual(
        new Map([[ALPHA, { type: "saved" }]]),
    );
    expect(daemon.callCount("getUserSettings")).toBeGreaterThan(reads);
    expect(away(store).agents).toEqual(new Set([ALPHA]));

    // A reconnect reads the daemon again and still sends nothing more.
    const boots = daemon.callCount("getDesktopBootstrap");
    daemon.daemonReplace();
    await vi.waitFor(() => expect(daemon.callCount("getDesktopBootstrap")).toBeGreaterThan(boots));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(1);
});

it("reports a change that never reached the daemon as failed, and does not send it again", async () => {
    const daemon = daemonOpen();
    const { client, requests } = clientCounted(daemon);
    const { store } = windowOpen(daemon, { client });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));
    daemon.failOnce("saveUserSetting", new TypeError("fetch failed"));

    const outcome = (await store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).get(ALPHA);
    expect(outcome).toMatchObject({ type: "failed", error: { message: "fetch failed" } });
    expect(heldValue(daemon, ALPHA)).toBeNull();
    expect(away(store).agents.size).toBe(0);
    // Past the moment the ordinary queue would send it again.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(requests).toHaveLength(1);
});

it("sends a change made offline once the daemon still holds what it was made on", async () => {
    const daemon = daemonOpen();
    const { client, requests } = clientCounted(daemon);
    const offline = windowOpen(daemon, { client, following: false });

    const archiving = offline.store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    expect(away(offline.store).agents.has(ALPHA)).toBe(true);
    expect(requests).toHaveLength(0);

    offline.follow();
    expect(await archiving).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    expect(requests).toHaveLength(1);
    expect(heldValue(daemon, ALPHA)).toEqual({ archived: true });
});

it("drops a change made offline once another device changed the same conversation", async () => {
    const daemon = daemonOpen();
    const { client, requests } = clientCounted(daemon);
    const offline = windowOpen(daemon, { client, following: false });
    const archiving = offline.store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);

    // Meanwhile the phone puts it away and brings it back.
    await daemon.client.saveUserSetting(keyOf(ALPHA), { value: { archived: true } });
    await daemon.client.saveUserSetting(keyOf(ALPHA), { value: null });

    offline.follow();
    expect(await archiving).toEqual(new Map([[ALPHA, { type: "superseded" }]]));
    expect(requests).toHaveLength(0);
    expect(heldValue(daemon, ALPHA)).toBeNull();
    await vi.waitFor(() => expect(away(offline.store).agents.size).toBe(0));
});

it("drops a waiting change the moment another device's newer change arrives", async () => {
    const daemon = daemonOpen();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const { client, requests } = clientCounted(daemon, async (...args) => {
        // ALPHA's request stays out, so BETA's change waits behind it.
        if (args[0] === keyOf(ALPHA)) await held;
        return daemon.client.saveUserSetting(...args);
    });
    const { store } = windowOpen(daemon, { client });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));
    const alpha = store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const beta = store.agentsArchivedUpdate(CONNECTION, [BETA], true);
    expect(away(store).agents).toEqual(new Set([ALPHA, BETA]));

    // The phone shows BETA again while this window's change to it waits.
    await daemon.client.saveUserSetting(keyOf(BETA), { value: null, mutationId: "phone" });
    expect(await beta).toEqual(new Map([[BETA, { type: "superseded" }]]));
    expect(away(store).agents).toEqual(new Set([ALPHA]));

    release();
    expect(await alpha).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    expect(requests.map(({ key }) => key)).toEqual([keyOf(ALPHA)]);
});

it("withdraws a waiting change whose conversation is no longer listed", async () => {
    const daemon = daemonOpen();
    const { client, requests } = clientCounted(daemon);
    let alphaListed = true;
    const offline = windowOpen(daemon, {
        client,
        following: false,
        listed: (agentId) => agentId !== ALPHA || alphaListed,
    });
    const archiving = offline.store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    // Closed elsewhere before this window was back.
    alphaListed = false;

    offline.follow();
    expect(await archiving).toEqual(
        new Map([[ALPHA, { type: "withdrawn", reason: "notAdmitted" }]]),
    );
    expect(requests).toHaveLength(0);
    expect(daemon.userSettingsGet()).toEqual([]);
});

it("never sends one person's change as another's", async () => {
    // This window last saw the connection as Alice's.
    const persistence: HappyAgentUserSettingsPersistence = {
        read: () => ({
            connections: {
                [CONNECTION]: {
                    device: [],
                    userSettings: "supported",
                    owner: "alice",
                    settings: [],
                },
            },
        }),
        write: () => undefined,
    };
    const daemon = daemonOpen("bob");
    const { client, requests } = clientCounted(daemon);
    const offline = windowOpen(daemon, { client, persistence, following: false });
    const archiving = offline.store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);

    // The connection now signs in as Bob.
    offline.follow();
    expect(await archiving).toEqual(
        new Map([[ALPHA, { type: "withdrawn", reason: "ownerChanged" }]]),
    );
    expect(requests).toHaveLength(0);
    expect(daemon.userSettingsGet()).toEqual([]);

    // Bob's own change goes as Bob's.
    expect(await offline.store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).toEqual(
        new Map([[ALPHA, { type: "saved" }]]),
    );
    expect(requests).toHaveLength(1);
});

it("keeps the choice on this device for a daemon without user settings", async () => {
    const write = vi.fn<HappyAgentUserSettingsPersistence["write"]>();
    const daemon = daemonOpen();
    daemon.userSettingsSupportedSet(false);
    const { client, requests } = clientCounted(daemon);
    const { store } = windowOpen(daemon, {
        client,
        persistence: { read: () => undefined, write },
    });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    expect(await store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).toEqual(
        new Map([[ALPHA, { type: "savedOnDevice" }]]),
    );
    expect(away(store).agents).toEqual(new Set([ALPHA]));
    expect(requests).toHaveLength(0);
    expect(write).toHaveBeenLastCalledWith({
        connections: {
            [CONNECTION]: expect.objectContaining({ device: [ALPHA], userSettings: "unsupported" }),
        },
    });
});

it("keeps a change on this device when the daemon turns out to have no user settings", async () => {
    const daemon = daemonOpen();
    const { store } = windowOpen(daemon);
    await vi.waitFor(() => expect(away(store).ready).toBe(true));
    // An older daemon behind the same connection answers the write with 404.
    daemon.userSettingsSupportedSet(false);

    expect(await store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).toEqual(
        new Map([[ALPHA, { type: "savedOnDevice" }]]),
    );
    expect(away(store).agents).toEqual(new Set([ALPHA]));
});

/**
 * A window whose first change to ALPHA applies but loses its answer; the read
 * that settles it is held until the test releases it.
 */
function windowLosingAnswer(
    daemon: FakeHappyAgentDaemon,
    lost: (
        answer: Awaited<ReturnType<HappyAgentClient["saveUserSetting"]>>,
    ) => Promise<unknown> | void = () => undefined,
) {
    const read = readHeld(daemon);
    let lose = true;
    const { client: counted, requests } = clientCounted(daemon, async (...args) => {
        const answer = await daemon.client.saveUserSetting(...args);
        if (!lose) return answer;
        lose = false;
        read.arm();
        await lost(answer);
        throw new TypeError("The request timed out.");
    });
    const client = { ...counted, getUserSettings: read.getUserSettings } as HappyAgentClient;
    return { read, requests, ...windowOpen(daemon, { client }) };
}

it("never brings back what another device restored while this window's answer was lost", async () => {
    const daemon = daemonOpen();
    // The phone shows the conversation again at the very same time, while
    // this window never hears back from its own request.
    const { read, requests, store } = windowLosingAnswer(daemon, (answer) =>
        daemon.client.saveUserSetting(keyOf(ALPHA), {
            value: null,
            updatedAt: answer.setting.updatedAt ?? undefined,
            mutationId: "phone",
        }),
    );
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    // Its own echo tells it the change applied; the phone's came after it.
    expect(await store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).toEqual(
        new Map([[ALPHA, { type: "saved" }]]),
    );
    read.release();
    await vi.waitFor(() => expect(away(store).agents.size).toBe(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(1);
    expect(heldValue(daemon, ALPHA)).toBeNull();
    expect(away(store).agents.size).toBe(0);
});

it("keeps another device's change that lands while a lost answer is being read back", async () => {
    const daemon = daemonOpen();
    const { read, requests, store } = windowLosingAnswer(daemon);
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    const archiving = store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    await vi.waitFor(() => expect(read.answered()).toBe(true));
    // The phone brings it back after the daemon answered the read, and the
    // window shows that at once, with the read still out.
    await daemon.client.saveUserSetting(keyOf(ALPHA), { value: null, mutationId: "phone" });
    await vi.waitFor(() => expect(away(store).agents.size).toBe(0));
    read.release();

    expect(await archiving).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The read's older answer does not put it away again.
    expect(away(store).agents.size).toBe(0);
    expect(heldValue(daemon, ALPHA)).toBeNull();
    expect(requests).toHaveLength(1);
});

it("keeps another device's change over an older read-back that holds a clear", async () => {
    const daemon = daemonOpen();
    await daemon.client.saveUserSetting(keyOf(ALPHA), { value: { archived: true } });
    const { read, requests, store } = windowLosingAnswer(daemon);
    await vi.waitFor(() => expect(away(store).agents).toEqual(new Set([ALPHA])));

    const restoring = store.agentsArchivedUpdate(CONNECTION, [ALPHA], false);
    await vi.waitFor(() => expect(read.answered()).toBe(true));
    // The read holds the clear; the phone puts it away again before it arrives.
    await daemon.client.saveUserSetting(keyOf(ALPHA), {
        value: { archived: true },
        mutationId: "phone",
    });
    await vi.waitFor(() => expect(away(store).agents).toEqual(new Set([ALPHA])));
    read.release();

    expect(await restoring).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(away(store).agents).toEqual(new Set([ALPHA]));
    expect(heldValue(daemon, ALPHA)).toEqual({ archived: true });
    expect(requests).toHaveLength(1);
});

it("sends nothing more once the read-back finds someone else signed in", async () => {
    const daemon = daemonOpen("alice");
    // Bob signs in on this connection as Alice's answer is lost.
    const { read, requests, store } = windowLosingAnswer(daemon, () =>
        daemon.profileSet({ userId: "bob" }),
    );
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    const archiving = store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    await vi.waitFor(() => expect(read.answered()).toBe(true));
    // Alice's change did apply, as its echo says.
    expect(await archiving).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    read.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // A change made now waits for the window to learn who is signed in.
    const later = store.agentsArchivedUpdate(CONNECTION, [BETA], true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(requests).toHaveLength(1);

    daemon.daemonReplace();
    expect(await later).toEqual(new Map([[BETA, { type: "withdrawn", reason: "ownerChanged" }]]));
    expect(requests).toHaveLength(1);
});

it("lets a change made after this one elsewhere win, even when it reaches the daemon first", async () => {
    const daemon = daemonOpen();
    const touched = Date.now() - 10_000;
    const { client, requests } = clientCounted(daemon, async (...args) => {
        // Five seconds after this window's touch the phone brought it back,
        // and its request reaches the daemon before this one.
        await daemon.client.saveUserSetting(args[0], {
            value: null,
            updatedAt: touched + 5_000,
            mutationId: "phone",
        });
        return daemon.client.saveUserSetting(...args);
    });
    const { store } = windowOpen(daemon, { client, now: () => touched });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    expect(await store.agentsArchivedUpdate(CONNECTION, [ALPHA], true)).toEqual(
        new Map([[ALPHA, { type: "superseded" }]]),
    );
    expect(heldValue(daemon, ALPHA)).toBeNull();
    expect(away(store).agents.size).toBe(0);
    expect(requests.map(({ request }) => request.updatedAt)).toEqual([touched]);
});

it("answers a batch conversation by conversation", async () => {
    const daemon = daemonOpen();
    daemon.agentSeed(daemon.projectSeed().id, { id: BETA });
    const { client, requests } = clientCounted(daemon);
    const { store } = windowOpen(daemon, {
        client,
        listed: (agentId) => agentId !== GAMMA,
    });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));
    daemon.failOnce(
        "saveUserSetting",
        new HappyAgentApiError(409, "You can keep at most 1,000 settings.", "settings_full", null),
    );

    const outcomes = await store.agentsArchivedUpdate(CONNECTION, [ALPHA, BETA, GAMMA], true);
    expect(outcomes.get(ALPHA)).toMatchObject({
        type: "failed",
        error: { message: "You can keep at most 1,000 settings." },
    });
    expect(outcomes.get(BETA)).toEqual({ type: "saved" });
    expect(outcomes.get(GAMMA)).toEqual({ type: "withdrawn", reason: "notAdmitted" });
    expect(requests.map(({ key }) => key)).toEqual([keyOf(ALPHA), keyOf(BETA)]);
    expect(away(store).agents).toEqual(new Set([BETA]));
});

it("sends a change made while an earlier one to the same conversation was out after it", async () => {
    const daemon = daemonOpen();
    const { client, requests } = clientCounted(daemon);
    const { store } = windowOpen(daemon, { client });
    await vi.waitFor(() => expect(away(store).ready).toBe(true));

    const release = daemon.pause("saveUserSetting");
    const archiving = store.agentsArchivedUpdate(CONNECTION, [ALPHA], true);
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    // Undone before the daemon answered.
    const restoring = store.agentsArchivedUpdate(CONNECTION, [ALPHA], false);
    expect(away(store).agents.size).toBe(0);
    release();

    expect(await archiving).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    expect(await restoring).toEqual(new Map([[ALPHA, { type: "saved" }]]));
    expect(requests.map(({ request }) => request.value)).toEqual([{ archived: true }, null]);
    expect(heldValue(daemon, ALPHA)).toBeNull();
});

it("reads a conversation as away only from exactly its own key and value", async () => {
    const daemon = daemonOpen();
    for (const [key, value] of [
        [keyOf(ALPHA), { archived: true }],
        [keyOf(BETA), { archived: "yes" }],
        [keyOf(GAMMA), { archived: true, pinned: true }],
        ["happy-desktop.agent.Not-An-Agent", { archived: true }],
        [`happy-desktop.bot.${BETA}`, { hidden: true }],
    ] as const)
        await daemon.client.saveUserSetting(key, { value });
    const { store } = windowOpen(daemon);
    await vi.waitFor(() => expect(away(store).agents).toEqual(new Set([ALPHA])));
});

it("leaves the other preferences on their queue, which sends a change again", async () => {
    // Hidden bots keep the ordinary queue: the same change, sent again after
    // a failure that may not have applied.
    const daemon = daemonOpen();
    const connection = connectHappyAgent({
        endpoint: "http://happy-agent.test/",
        token: "token",
        client: daemon.client,
        wait: () => new Promise((resolve) => setTimeout(resolve, 0)),
    });
    connections.push(connection);
    const attention = happyAgentAttentionStoreOwnedCreate();
    stops.push(
        attention.connectionFollow(CONNECTION, { client: daemon.client, sync: connection.sync }),
    );
    await vi.waitFor(() => expect(daemon.callCount("getDesktopBootstrap")).toBeGreaterThan(0));
    daemon.failOnce("saveUserSetting", new TypeError("fetch failed"));

    attention.store.botHiddenUpdate(CONNECTION, "kbot" as HappyAgentBotId, true);
    await vi.waitFor(
        () =>
            expect(daemon.userSettingsGet()).toContainEqual(
                expect.objectContaining({ key: "happy-desktop.bot.kbot" }),
            ),
        { timeout: 3_000 },
    );
    const sent = daemon.calls.filter(({ method }) => method === "saveUserSetting");
    expect(sent).toHaveLength(2);
    expect((sent[1]!.args[1] as SaveUserSettingRequest).mutationId).toBe(
        (sent[0]!.args[1] as SaveUserSettingRequest).mutationId,
    );
});
