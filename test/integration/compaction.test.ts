import assert from "node:assert/strict";
import test from "node:test";
import { contentText, createAssistantMessageEventStream, normalizeContext, type Model, type Provider } from "@earendil-works/pi-ai";
import { STATE_ENTRY_TYPE } from "../../src/constants.js";
import { ACCOUNT_CHANGED, HISTORY_CHANGED } from "../../src/messages.js";
import type { ContinuationRecord } from "../../src/record.js";
import {
    assertInOrder, FOCUS, OLD, RECENT, startCompactionPi, STANDALONE_MESSAGE, SUMMARY, summarize, userText,
} from "../fixtures/compaction-pi.js";
import { OPUS, READ_TOOL, SONNET } from "../fixtures/pi-host.js";

const CHATS = (pi: Awaited<ReturnType<typeof startCompactionPi>>) => pi.fake.sessionProcesses.flatMap(child => child.turns);
const NEXT = "Check the staging deployment next.";

for (const between of ["unchanged", "reload", "restart"] as const) {
    test(`manual compaction saves Pi's boundary and replays it after ${between}`, async t => {
        const model = between === "restart" ? OPUS : SONNET;
        let payloadHooks = 0;
        const pi = await startCompactionPi(t, { model, extension: extension => {
            extension.on("before_provider_request", () => { payloadHooks++; });
        } });
        await pi.seed();
        const managerId = pi.manager.getSessionId();
        const native = pi.fake.sessionProcesses[0];
        const raw = pi.messages.map(entry => ({ id: entry.id, serialized: JSON.stringify(entry) }));
        const checkpoints = pi.records.map(entry => entry.id);
        const state = pi.records.at(-1)?.data as ContinuationRecord;
        const recentEntry = pi.messages.find(entry => entry.message.role === "user" && contentText(entry.message.content) === RECENT);
        assert.ok(recentEntry);
        assert.equal(state.requestLeafId, recentEntry.id);
        assert.equal(payloadHooks, 2);
        const result = await pi.session.compact(FOCUS);
        assert.equal(payloadHooks, 2);
        assert.equal(pi.saves.length, 1);
        const [save] = pi.saves;
        assert.equal(save.fromHook, false);
        assert.equal(pi.preparations[0].preparation.firstKeptEntryId, recentEntry.id);
        assert.equal(save.firstKeptEntryId, recentEntry.id);
        assert.equal(save.tokensBefore, 15);
        assert.equal(save.tokensBefore, pi.preparations[0].preparation.tokensBefore);
        assert.deepEqual([save.usage?.input, save.usage?.output, save.usage?.totalTokens], [47, 13, 60]);
        assert.equal(result.summary, SUMMARY);
        assert.deepEqual(pi.messages.map(entry => ({ id: entry.id, serialized: JSON.stringify(entry) })), raw);
        assert.deepEqual(pi.records.map(entry => entry.id), checkpoints);
        assert.equal(native.turns.length, 2);
        assert.deepEqual(pi.ends.map(event => [event.reason, event.aborted, event.willRetry]), [["manual", false, false]]);
        const [summary] = pi.summaries;
        assert.equal(pi.summaries.length, 1);
        assert.equal(summary.model, model.id);
        assert.match(summary.systemPrompt ?? "", /You are a context summarization assistant/);
        assert.equal(summary.exited, true);
        assert.equal(summary.userMessages.length, 1);
        for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_OAUTH_TOKEN"]) {
            assert.equal(summary.options.env[name], undefined, name);
        }
        assert.equal(summary.flags.get("tools"), "");
        for (const flag of ["resume", "resume-session-at", "fork-session", "session-id"]) assert.equal(summary.flags.has(flag), false, flag);
        assert.deepEqual(summary.initialize?.sdkMcpServers ?? [], []);
        assert.deepEqual(summary.initialize?.hooks ?? {}, {});
        assert.deepEqual(summary.toolCalls, []);
        assert.match(userText(summary), /staging-eu/);
        assert.ok(userText(summary).includes(FOCUS));
        assert.ok(!userText(summary).includes(RECENT));
        if (between === "reload") await pi.session.reload();
        if (between === "restart") await pi.restart();
        assert.equal(pi.starts.at(-1), between === "restart" ? "resume" : between === "reload" ? "reload" : "startup");
        assert.equal(pi.saves[0].id, save.id);
        await pi.prompt(NEXT);
        assert.equal(payloadHooks, 3);
        const replay = pi.fake.sessionProcesses.at(-1)!;
        assert.notEqual(replay.sessionId, native.sessionId);
        assert.ok(replay.flags.has("session-id"));
        assert.equal(replay.flags.has("resume"), false);
        assert.equal(replay.flags.has("resume-session-at"), false);
        assert.equal(replay.flags.has("fork-session"), false);
        assertInOrder(userText(replay), ["<conversation-checkpoint>", SUMMARY, RECENT, "Chat reply.", "</conversation-checkpoint>", NEXT]);
        assert.ok(!userText(replay).includes(OLD));
        assert.equal(pi.manager.getSessionId(), managerId);
        for (const { id, serialized } of raw) assert.equal(JSON.stringify(pi.manager.getEntry(id)), serialized);
        const replayState = pi.records.at(-1)?.data as ContinuationRecord;
        assert.equal(replayState.accountKey, state.accountKey);
        assert.equal(replayState.revision, state.revision + 1);
        assert.equal(replayState.claudeSessionId, replay.sessionId);
        assert.ok(pi.fake.processes.every(child => child.options.env.DISABLE_AUTO_COMPACT === "1"));
        assert.doesNotMatch(JSON.stringify(pi.records), /ada@example\.test|staging-eu/);
    });
}

test("a legacy uncompacted record resumes its native session with only unseen input", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    const state = pi.records.at(-1)!.data as ContinuationRecord;
    const legacy = { ...state };
    delete legacy.requestLeafId;
    pi.manager.appendCustomEntry(STATE_ENTRY_TYPE, legacy);
    await pi.session.reload();
    await pi.prompt(NEXT);
    const resumed = pi.fake.sessionProcesses.at(-1)!;
    assert.equal(resumed.flags.get("resume"), state.claudeSessionId);
    assert.equal(resumed.userMessages.length, 1);
    assert.equal(userText(resumed), NEXT);
    assert.equal(pi.saves.length, 0);
});

test("uncompacted chat resumes after reload when auth status omits the SDK email", async t => {
    const pi = await startCompactionPi(t);
    assert.ok(pi.fake.account.email);
    delete pi.fake.auth.email;
    await pi.seed();
    const [original] = pi.fake.sessionProcesses;
    assert.deepEqual(original.turns.map(turn => turn.text), [OLD, RECENT]);
    await pi.session.reload();
    await pi.prompt(NEXT);
    const resumed = pi.fake.sessionProcesses.at(-1)!;
    assert.notEqual(resumed, original);
    assert.equal(resumed.flags.get("resume"), original.sessionId);
    assert.deepEqual(resumed.turns.map(turn => turn.text), [NEXT]);
    assert.equal(pi.session.getLastAssistantText(), "Chat reply.");

    const children = pi.fake.processes.length;
    await assert.rejects(pi.session.compact(), (error: Error) => error.message.includes(ACCOUNT_CHANGED));
    assert.equal(pi.fake.processes.length, children);
    assert.equal(pi.saves.length, 0);
});

test("manual no-op requests make no child and do not add a boundary", async t => {
    const pi = await startCompactionPi(t);
    await assert.rejects(pi.session.compact(), /Nothing to compact \(session too small\)/);
    assert.equal(pi.fake.processes.length, 0);
    assert.equal(pi.saves.length, 0);
    await pi.seed();
    await pi.session.compact();
    const count = pi.fake.processes.length;
    await assert.rejects(pi.session.compact(), /Already compacted/);
    assert.equal(pi.fake.processes.length, count);
    assert.equal(pi.saves.length, 1);
});

test("a second compaction updates the prior summary and retires the first replay boundary", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    await pi.session.compact();
    await pi.prompt(NEXT);
    const firstReplay = pi.fake.sessionProcesses.at(-1)!;
    const secondSummary = "Staging is verified; prepare the release.";
    pi.fake.onTurn = turn => turn.process.persist ? summarize(turn, "Chat reply.") : summarize(turn, secondSummary);
    await pi.session.compact();
    assert.equal(pi.saves.length, 2);
    assertInOrder(userText(pi.summaries[1]), [RECENT, "<previous-summary>", SUMMARY]);
    assert.ok(!userText(pi.summaries[1]).includes(NEXT));
    await pi.restart();
    await pi.prompt("Publish the release.");
    const replay = pi.fake.sessionProcesses.at(-1)!;
    assert.notEqual(replay.sessionId, firstReplay.sessionId);
    assert.equal(replay.flags.has("resume"), false);
    assertInOrder(userText(replay), [secondSummary, NEXT, "Publish the release."]);
    assert.ok(!userText(replay).includes(RECENT));
    assert.ok(!userText(replay).includes(OLD));
});

for (const timing of ["before prompt", "after run"] as const) {
    for (const offset of [0, 1]) {
        test(`threshold ${timing}: ${offset ? "above" : "at"} the reserve boundary`, async t => {
            const enabled = timing === "after run";
            const pi = await startCompactionPi(t, { settings: { compaction: { enabled, reserveTokens: 10_000, keepRecentTokens: 8 } } });
            pi.fake.onTurn = async turn => {
                if (!turn.process.persist) return summarize(turn);
                await turn.reply("Chat reply.", { usage: { input_tokens: turn.text === RECENT ? 189_999 + offset : 10, output_tokens: 1 } });
            };
            await pi.seed();
            assert.equal(pi.saves.length, enabled ? offset : 0);
            assert.equal(CHATS(pi).length, 2, "a completed response is not retried");
            if (!enabled) {
                pi.session.setAutoCompactionEnabled(true);
                await pi.prompt(NEXT);
                assert.equal(CHATS(pi).length, 3);
                assert.equal(pi.saves.length, offset);
                if (offset) {
                    assert.ok(userText(pi.fake.sessionProcesses.at(-1)!).includes(SUMMARY));
                    assert.ok(!userText(pi.summaries[0]).includes(NEXT));
                }
            }
            assert.deepEqual(pi.ends.map(event => [event.reason, event.willRetry]), offset ? [["threshold", false]] : []);
        });
    }
}

for (const override of [false, true]) {
    test(`matching model override changes reserve and kept span (override=${override})`, async t => {
        const pi = await startCompactionPi(t, { settings: { compaction: {
            enabled: true, reserveTokens: 5_000, keepRecentTokens: 8,
            ...(override ? { modelOverrides: { "claude-agent/sonnet": { reserveTokens: 10_000, keepRecentTokens: 1 } } } : {}),
        } } });
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) return summarize(turn);
            await turn.reply("Chat reply.", { usage: { input_tokens: turn.text === RECENT ? 190_000 : 10, output_tokens: 1 } });
        };
        await pi.seed();
        assert.equal(pi.saves.length, Number(override));
        const recent = pi.messages.find(entry => entry.message.role === "user" && contentText(entry.message.content) === RECENT);
        assert.ok(recent);
        if (!override) await pi.session.compact();
        const kept = override ? pi.messages.at(-1)!.id : recent.id;
        const firstVisibleKept = pi.manager.buildSessionProjection().entries.find(entry =>
            entry.messages.some(message => message.role === "user" || message.role === "assistant"));
        assert.equal(firstVisibleKept?.sourceEntry.id, kept);
        assert.equal(pi.preparations[0].preparation.settings.keepRecentTokens, override ? 1 : 8);
        assert.equal(pi.summaries.length, override ? 2 : 1);
    });
}

test("disabled auto-compaction ignores above-threshold usage before prompts and after runs", async t => {
    const pi = await startCompactionPi(t, { settings: { compaction: { enabled: false, reserveTokens: 10_000, keepRecentTokens: 8 } } });
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) return summarize(turn);
        await turn.reply("Chat reply.", { usage: { input_tokens: 190_000, output_tokens: 1 } });
    };
    await pi.seed();
    await pi.prompt(NEXT);
    assert.equal(CHATS(pi).length, 3);
    assert.deepEqual(pi.summaries, []);
    assert.deepEqual(pi.saves, []);
    await pi.session.compact();
    assert.equal(pi.saves.length, 1);
});

test("lookalikes cannot spend the active compaction authorization", async t => {
    const rejected: (string | undefined)[] = [];
    const pi = await startCompactionPi(t, { extension: extension => {
        extension.on("session_before_compact", async (event, ctx) => {
            assert.ok(ctx.model);
            const messages = [{ role: "user" as const, content: "# Conversation\nSummarize these messages", timestamp: 1 }];
            const runtime = pi.session.modelRuntime;
            const submit = async (context: Parameters<typeof runtime.streamSimple>[1], options: Parameters<typeof runtime.streamSimple>[2], model = ctx.model!) => {
                rejected.push((await runtime.streamSimple(model, context, options).result()).errorMessage);
            };
            const routing = { sessionId: "standalone-route", cacheRetention: "none" as const, signal: event.signal };
            await submit({ messages }, { ...routing, signal: new AbortController().signal });
            await submit({ messages }, { ...routing, sessionId: ctx.sessionManager.getSessionId(), signal: new AbortController().signal });
            await submit({ messages }, { ...routing, sessionId: ctx.sessionManager.getSessionId() });
            await submit({ messages }, { ...routing, cacheRetention: "short" });
            await submit({ messages: [...messages, ...messages] }, routing);
            await submit({ messages, tools: [READ_TOOL] }, routing);
            await submit({ messages }, routing, { ...ctx.model, id: "opus" });
            await submit({ messages }, routing);
            await submit({ messages }, { ...routing, transformHeaders: () => ({}) });
            assert.equal(pi.fake.processes.length, 1);
        });
    } });
    await pi.seed();
    const leaf = pi.manager.getLeafId();
    await assert.rejects(pi.session.summarizeForBugReport({ signal: new AbortController().signal }), /Standalone model calls/);
    await assert.rejects(pi.session.navigateTree(pi.messages.find(entry => entry.message.role === "assistant")!.id, { summarize: true }), /Standalone model calls/);
    assert.equal(pi.manager.getLeafId(), leaf);
    assert.equal(pi.fake.processes.length, 1);
    assert.equal(pi.fake.userMessages.length, 2);
    const authChecks = pi.fake.authStatusCalls;
    await pi.session.compact(FOCUS);
    assert.deepEqual(rejected, Array(9).fill(STANDALONE_MESSAGE));
    assert.equal(pi.fake.authStatusCalls - authChecks, 2, "only the built-in summary checks the Claude login");
    assertInOrder(userText(pi.summaries[0]), [OLD.trimEnd(), FOCUS]);
    const endedScope = pi.preparations[0].signal;
    const post = await pi.session.modelRuntime.streamSimple(SONNET, { messages: [{ role: "user", content: FOCUS, timestamp: 1 }] }, {
        sessionId: "standalone-route", cacheRetention: "none", signal: endedScope,
    }).result();
    assert.equal(post.errorMessage, STANDALONE_MESSAGE);
    assert.equal(pi.fake.processes.length, 2);
    assert.equal(pi.summaries.length, 1);
});

test("a raw standalone call cannot use the shared summary headers", async t => {
    let signal: AbortSignal | undefined;
    let rejection: string | undefined;
    const pi = await startCompactionPi(t, { extension: extension => {
        extension.on("session_before_compact", event => { signal = event.signal; });
        extension.on("before_provider_headers", async (event, ctx) => {
            if (!signal || !ctx.model) return;
            const provider = ctx.modelRegistry.getProvider(ctx.model.provider);
            assert.ok(provider);
            const response = await provider.streamSimple(ctx.model, normalizeContext({
                messages: [{ role: "user", content: "Caller-supplied summary request", timestamp: Date.now() }],
            }), { headers: event.headers, signal, sessionId: "standalone-route", cacheRetention: "none" }).result();
            rejection = response.errorMessage;
        });
    } });
    await pi.seed();
    await pi.session.compact();
    assert.equal(rejection, STANDALONE_MESSAGE);
    assert.equal(pi.fake.processes.length, 2);
    assert.equal(pi.summaries.length, 1);
    assert.match(userText(pi.summaries[0]), /staging-eu/);
});

test("a different provider still uses Pi's built-in compaction path", async t => {
    const model: Model<"offline-test-api"> = { ...SONNET, api: "offline-test-api", provider: "offline-test", id: "offline-model" };
    const requests: string[][] = [];
    const stream: Provider<"offline-test-api">["stream"] = (_model, context) => {
        const response = createAssistantMessageEventStream();
        requests.push(context.messages.filter(message => message.role === "user").map(message => contentText(message.content)));
        response.push({ type: "done", reason: "stop", message: {
            role: "assistant", api: model.api, provider: model.provider, model: model.id,
            content: [{ type: "text", text: "Offline provider response" }], stopReason: "stop", timestamp: Date.now(),
            usage: { input: 10, output: 6, cacheRead: 0, cacheWrite: 0, totalTokens: 16, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } });
        response.end();
        return response;
    };
    const pi = await startCompactionPi(t, { model, provider: {
        id: model.provider, name: "Offline provider", baseUrl: "https://offline.invalid", getModels: () => [model],
        refreshModels: async () => {}, stream, streamSimple: stream,
        auth: { apiKey: { name: "Offline", check: async () => ({ type: "api_key", source: "offline" }), resolve: async () => ({ auth: {}, source: "offline" }) } },
    } });
    await pi.seed();
    await pi.session.compact();
    assert.equal(pi.saves.length, 1);
    assert.equal(pi.saves[0].summary, "Offline provider response");
    assert.equal(requests.length, 3);
    assert.ok(requests[2][0].includes(OLD));
    assert.equal(pi.fake.processes.length, 0);
});

test("an unconsumed save makes its earlier Pi branch stale", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    const before = pi.manager.getLeafId()!;
    await pi.session.compact();
    pi.manager.branch(before);
    pi.session.refreshContext();
    await pi.prompt("Continue the old branch.");
    assert.equal(pi.session.messages.at(-1)?.role, "assistant");
    const last = pi.messages.at(-1)?.message;
    assert.equal(last?.role === "assistant" && last.errorMessage, HISTORY_CHANGED);
    assert.equal(CHATS(pi).length, 2);
});
