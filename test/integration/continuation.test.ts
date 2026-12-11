import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { STATE_ENTRY_TYPE } from "../../src/constants.js";
import {
    ACCOUNT_CHANGED, FORKED, HANDOFF, HISTORY_CHANGED, INVALID_STATE, NO_NEW_INPUT, TRANSCRIPT_LOST,
    TRANSCRIPT_MISSING,
} from "../../src/messages.js";
import { startCompactionPi, userText } from "../fixtures/compaction-pi.js";
import { ACCOUNT_A, ACCOUNT_B } from "../fixtures/fake-claude.js";
import { Chat, CWD, eventually, PiHost, startPi, textOf, toolCallsOf } from "../fixtures/pi-host.js";

const texts = (content: unknown): string[] =>
    (content as { type: string; text?: string }[])
        .filter(block => block.type === "text")
        .map(block => block.text ?? "");

const foreignReply = (text: string): AssistantMessage => ({
    role: "assistant", api: "openai-responses", provider: "openai", model: "gpt", content: [{ type: "text", text }],
    usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop", timestamp: Date.now(),
});

test("each turn appends continuation state without account identifiers or prompt text", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("secret question");
    await chat.ask("second question");
    const records = host.records;
    assert.deepEqual(records.map(record => record.revision), [1, 2]);
    const [first, second] = records;
    const child = fake.processes[0];
    assert.equal(first.version, 1);
    assert.equal(first.piSessionId, host.sessionManager.getSessionId());
    assert.equal(first.claudeSessionId, child.sessionId);
    assert.match(first.accountKey, /^[0-9a-f]{64}$/);
    assert.equal(first.failed, false);
    assert.equal(first.seen.count, 2);
    assert.deepEqual(first.good, { ...first.seen, claudeMessageId: child.assistantUuids[0] });
    assert.equal(second.seen.count, 4);
    assert.equal(second.good.claudeMessageId, child.assistantUuids[1]);
    const serialized = JSON.stringify(records);
    const secrets = [ACCOUNT_A.email, ACCOUNT_A.orgId, ACCOUNT_A.organization, "secret question", chat.systemPrompt];
    for (const secret of secrets) {
        assert.equal(serialized.includes(secret), false, secret);
    }
});

test("reload resumes the same Claude session and sends only the new message", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("first");
    const sessionId = fake.processes[0].sessionId;
    await host.reload();
    const run = await chat.ask("second");
    assert.equal(run.message.stopReason, "stop");
    const resumed = fake.sessionProcesses.at(-1);
    assert.equal(resumed?.flags.get("resume"), sessionId);
    assert.equal(resumed?.flags.has("session-id"), false);
    assert.equal(resumed?.userMessages.length, 1);
    assert.deepEqual(texts(resumed?.userMessages[0].message.content), ["second"]);
});

test("a Pi restart and session resume continue the stored Claude session", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("first");
    const sessionId = fake.processes[0].sessionId;
    await host.shutdown();
    PiHost.newProcess();
    const restarted = new PiHost(fake.io(), host.sessionManager);
    await restarted.start("resume");
    t.after(() => restarted.shutdown());
    const resumedChat = new Chat(restarted);
    resumedChat.messages.push(...chat.messages);
    const run = await resumedChat.ask("after restart");
    assert.equal(run.message.stopReason, "stop");
    const resumed = fake.sessionProcesses.at(-1);
    assert.equal(resumed?.flags.get("resume"), sessionId);
    assert.deepEqual(texts(resumed?.userMessages[0].message.content), ["after restart"]);
});

test("a completed tool turn survives reload without executing the tool again", async (t) => {
    const { fake, host, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        if (turn.text === "read a.txt") {
            await turn.callTool("read", { path: "a.txt" });
            await turn.reply("read done");
        } else {
            await turn.reply(`follow-up: ${turn.text}`);
        }
    };
    const first = await chat.ask("read a.txt");
    const [call] = toolCallsOf(first.message);
    await chat.toolResult(call, "contents").send();
    await host.reload();
    const followUp = await chat.ask("summarize it");
    assert.equal(textOf(followUp.message), "follow-up: summarize it");
    assert.equal(fake.processes.reduce((sum, child) => sum + child.toolCalls.length, 0), 1);
    assert.deepEqual(texts(fake.sessionProcesses.at(-1)?.userMessages[0].message.content), ["summarize it"]);
});

test("a reload while a tool runs keeps Pi's result for the resumed session without re-running the tool", async (t) => {
    const { fake, host, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        if (turn.text === "read a.txt") await turn.callTool("read", { path: "a.txt" });
        else await turn.reply("resumed with result");
    };
    const first = await chat.ask("read a.txt");
    const [call] = toolCallsOf(first.message);
    await host.reload();
    const next = await chat.toolResult(call, "contents").send();
    assert.equal(textOf(next.message), "resumed with result");
    const resumed = fake.sessionProcesses.at(-1);
    assert.equal(resumed?.flags.get("resume"), fake.processes[0].sessionId);
    assert.match(texts(resumed?.userMessages[0].message.content).join("\n"), /<tool-result>[\s\S]*contents/);
    assert.equal(fake.processes.reduce((sum, child) => sum + child.toolCalls.length, 0), 0);
});

test("a failed turn restarts at the last successful reply and resends the unseen messages", async (t) => {
    const { fake, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        if (turn.text === "fails") turn.finish({ is_error: true, result: "Internal failure", api_error_status: 500 });
        else await turn.reply(`ok: ${texts(turn.content).join(" | ")}`);
    };
    await chat.ask("works");
    const good = fake.processes[0].assistantUuids[0];
    const failed = await chat.ask("fails");
    assert.equal(failed.message.stopReason, "error");
    const retry = await chat.ask("retry");
    assert.equal(textOf(retry.message), "ok: fails | retry");
    const restarted = fake.sessionProcesses.at(-1);
    assert.equal(restarted?.flags.get("resume"), fake.processes[0].sessionId);
    assert.equal(restarted?.flags.get("resume-session-at"), good);
});

test("a prompt or tool change restarts Claude Code on the same session with the new declarations", async (t) => {
    const { fake, chat } = await startPi(t);
    await chat.ask("first");
    const sessionId = fake.processes[0].sessionId;
    chat.systemPrompt = "You are Pi. A new extension changed this prompt.";
    await chat.ask("second");
    const promptRestart = fake.sessionProcesses.at(-1);
    assert.equal(fake.sessionProcesses.length, 2);
    assert.equal(promptRestart?.flags.get("resume"), sessionId);
    assert.match(promptRestart?.systemPrompt ?? "", /A new extension changed this prompt\./);
    chat.tools = [];
    await chat.ask("third");
    const toolRestart = fake.sessionProcesses.at(-1);
    assert.equal(fake.sessionProcesses.length, 3);
    assert.equal(toolRestart?.flags.get("resume"), sessionId);
    assert.equal(toolRestart?.initialize?.sdkMcpServers, undefined);
});

test("a system prompt change while a tool runs restarts Claude Code and tells Claude the interruption was not the user's", async (t) => {
    const { fake, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        if (turn.text === "load the web tools") await turn.callTool("read", { path: "tools.json" });
        else await turn.reply("continued");
    };
    const first = await chat.ask("load the web tools");
    const [call] = toolCallsOf(first.message);
    const [parked] = fake.sessionProcesses;
    chat.systemPrompt = "You are Pi. A new extension changed this prompt.";
    const next = await chat.toolResult(call, "loaded").send();
    assert.equal(textOf(next.message), "continued");
    assert.equal(parked.requests("interrupt").length, 1);
    assert.equal(fake.sessionProcesses.length, 2);
    const resumed = fake.sessionProcesses[1];
    assert.equal(resumed.flags.get("resume"), parked.sessionId);
    const input = texts(resumed.userMessages[0].message.content).join("\n");
    assert.match(input, /Pi restarted Claude Code[^\n]*not from the user/);
    assert.match(input, /"output":"loaded"/);
});

test("separate Pi sessions use separate Claude sessions and never see each other's prompts", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("private to session one");
    await host.switchSession("new", SessionManager.inMemory(CWD));
    await new Chat(host).ask("session two");
    const [one, two] = fake.sessionProcesses;
    assert.notEqual(one.sessionId, two.sessionId);
    assert.equal(two.flags.has("resume"), false);
    assert.deepEqual(two.userMessages.map(message => texts(message.message.content)), [["session two"]]);
});

const REPLAY = /^<conversation-checkpoint>\nThe following is prior Pi conversation\./;
const HARNESS = "[harness] round 1 | last request 1.2k / 200k tokens | total in 1.2k, out 10, cached 0 | cost $0.00 | 2s";

const edit = (chat: Chat, index: number, content: string): void => {
    chat.messages[index] = { role: "user", content, timestamp: Date.now() };
};

test("an unedited chat that only gains user messages continues the same Claude session with plain input", async (t) => {
    const { fake, chat } = await startPi(t);
    await chat.ask("first");
    chat.user(HARNESS);
    await chat.ask("second");
    const [native] = fake.sessionProcesses;
    assert.equal(fake.sessionProcesses.length, 1);
    assert.deepEqual(native.userMessages.map(message => texts(message.message.content)), [["first"], [HARNESS, "second"]]);
});

test("an edited conversation starts one new saved Claude session that receives it as a replay checkpoint", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("original question");
    const [original] = fake.sessionProcesses;
    const before = host.records.at(-1);
    edit(chat, 0, "edited question");
    const run = await chat.ask("next");
    assert.equal(run.message.stopReason, "stop");
    assert.equal(fake.sessionProcesses.length, 2);
    const rebuilt = fake.sessionProcesses[1];
    assert.equal(rebuilt.flags.has("resume"), false);
    assert.notEqual(rebuilt.sessionId, original.sessionId);
    assert.equal(rebuilt.userMessages.length, 1);
    const input = texts(rebuilt.userMessages[0].message.content);
    assert.match(input[0], REPLAY);
    assert.ok(input.includes("edited question"));
    assert.equal(input.includes("original question"), false);
    assert.equal(input.at(-2), "</conversation-checkpoint>");
    assert.equal(input.at(-1), "next");
    const after = host.records.at(-1);
    assert.equal(after?.claudeSessionId, rebuilt.sessionId);
    assert.equal(after?.piSessionId, before?.piSessionId);
    assert.equal(after?.accountKey, before?.accountKey);
    assert.equal(original.userMessages.length, 1);
    assert.ok(original.sessionId && fake.sessions.has(original.sessionId));
    await eventually(() => original.exited);
});

test("requests after an edit rebuild continue the new Claude session, including after a reload", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("original question");
    edit(chat, 0, "edited question");
    await chat.ask("next");
    const rebuilt = fake.sessionProcesses[1];
    chat.user(HARNESS);
    assert.equal((await chat.ask("third")).message.stopReason, "stop");
    assert.equal(fake.sessionProcesses.length, 2);
    assert.deepEqual(texts(rebuilt.userMessages.at(-1)?.message.content), [HARNESS, "third"]);
    await host.reload();
    assert.equal((await chat.ask("fourth")).message.stopReason, "stop");
    assert.equal(fake.sessionProcesses.length, 3);
    const resumed = fake.sessionProcesses[2];
    assert.equal(resumed.flags.get("resume"), rebuilt.sessionId);
    assert.deepEqual(texts(resumed.userMessages[0].message.content), ["fourth"]);
});

test("a turn parked on a Pi tool during an edit is retired and its result arrives once inside the replay", async (t) => {
    const { fake, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        if (turn.text === "run the tests") await turn.callTool("read", { path: "test.log" });
        else await turn.reply("continued");
    };
    await chat.ask("long log request");
    const parkedTurn = await chat.ask("run the tests");
    const [call] = toolCallsOf(parkedTurn.message);
    const [parked] = fake.sessionProcesses;
    edit(chat, 0, "short request");
    const next = await chat.toolResult(call, "FAIL test_login").send();
    assert.equal(textOf(next.message), "continued");
    assert.equal(fake.sessionProcesses.length, 2);
    const rebuilt = fake.sessionProcesses[1];
    assert.equal(rebuilt.flags.has("resume"), false);
    assert.equal(rebuilt.userMessages.length, 1);
    const input = texts(rebuilt.userMessages[0].message.content).join("\n");
    assert.match(input, REPLAY);
    assert.equal(input.match(/<tool-result>/g)?.length, 1);
    assert.equal(input.match(/"output":"FAIL test_login"/g)?.length, 1);
    assert.match(input, /short request/);
    assert.doesNotMatch(input, /long log request/);
    assert.equal(parked.toolCalls.length, 0);
    assert.equal(rebuilt.toolCalls.length, 0);
    await eventually(() => parked.exited);
});

test("editing an assistant reply without changing its identity rebuilds Claude's checkpoint", async (t) => {
    const { fake, chat } = await startPi(t);
    const { message } = await chat.ask("first");
    chat.messages[1] = { ...message, content: [{ type: "text", text: "edited assistant text" }] };
    assert.equal((await chat.ask("next")).message.stopReason, "stop");
    assert.equal(fake.sessionProcesses.length, 2);
    assert.match(userText(fake.sessionProcesses[1]), /<assistant>\s*edited assistant text/);
});

test("editing only the arguments of a parked tool call rebuilds without executing it again", async (t) => {
    const { fake, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        if (turn.text === "read") await turn.callTool("read", { path: "original.txt" });
        else await turn.reply("continued");
    };
    const { message } = await chat.ask("read");
    const [call] = toolCallsOf(message);
    chat.messages[1] = { ...message, content: [{ ...call, arguments: { path: "edited.txt" } }] };
    assert.equal((await chat.toolResult(call, "contents").send()).message.stopReason, "stop");
    assert.equal(fake.sessionProcesses.length, 2);
    const input = userText(fake.sessionProcesses[1]);
    assert.match(input, /<tool-call>[\s\S]*edited\.txt/);
    assert.doesNotMatch(input, /original\.txt/);
    assert.equal(input.match(/<tool-result>/g)?.length, 1);
    assert.deepEqual(fake.sessionProcesses.map((child) => child.toolCalls.length), [0, 0]);
});

test("restoring the raw Pi projection after a rebuild starts a new Claude session", async (t) => {
    let rewrite = false;
    const pi = await startCompactionPi(t, { extension: (extension) => {
        extension.on("context", (event) => rewrite ? {
            messages: event.messages.map((message, i) => i === 0 && message.role === "user" ? { ...message, content: "rewritten question" } : message),
        } : undefined);
    } });
    await pi.prompt("original question");
    rewrite = true;
    await pi.prompt("use edited context");
    assert.match(userText(pi.fake.sessionProcesses[1]), /rewritten question/);
    rewrite = false;
    await pi.prompt("restore context");
    assert.equal(pi.session.getLastAssistantText(), "Chat reply.");
    assert.equal(pi.fake.sessionProcesses.length, 3);
    const input = userText(pi.fake.sessionProcesses[2]);
    assert.match(input, /original question/);
    assert.doesNotMatch(input, /rewritten question/);
});

test("an edited replay labels retained user history even when no assistant replies remain", async (t) => {
    let stripReplies = false;
    const pi = await startCompactionPi(t, { extension: (extension) => {
        extension.on("context", (event) => stripReplies ? { messages: event.messages.filter((message) => message.role !== "assistant") } : undefined);
    } });
    await pi.prompt("retained question");
    stripReplies = true;
    await pi.prompt("pending question");
    assert.equal(pi.session.getLastAssistantText(), "Chat reply.");
    assert.equal(pi.fake.sessionProcesses.length, 2);
    const input = userText(pi.fake.sessionProcesses[1]);
    assert.match(input, REPLAY);
    assert.match(input, /<user>\s*retained question\s*<\/user>\s*<\/conversation-checkpoint>\s*pending question$/);
});

test("Pi retries a rate limit after a rebuild using the proven raw omission and the edited native checkpoint", async (t) => {
    let rewrite = false;
    const pi = await startCompactionPi(t, {
        settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
        extension: (extension) => {
            extension.on("context", (event) => rewrite ? {
                messages: event.messages.map((message, i) => i === 0 && message.role === "user" ? { ...message, content: "rewritten question" } : message),
            } : undefined);
        },
    });
    await pi.prompt("original question");
    rewrite = true;
    await pi.prompt("rebuild");
    const rebuilt = pi.fake.sessionProcesses[1];
    assert.match(userText(rebuilt), /rewritten question/);
    let attempts = 0;
    pi.fake.onTurn = async (turn) => {
        if (++attempts === 1) turn.finish({ is_error: true, result: "429 rate limit exceeded", api_error_status: 429 });
        else await turn.reply("retry succeeded");
    };
    await pi.prompt("retry this prompt");
    assert.equal(pi.session.getLastAssistantText(), "retry succeeded");
    assert.equal(attempts, 2);
    assert.equal(pi.manager.getEntries().filter((entry) => entry.type === "context_edit" && entry.replacement === null).length, 1);
    assert.equal(pi.fake.sessionProcesses.length, 3);
    const retry = pi.fake.sessionProcesses[2];
    assert.equal(retry.flags.get("resume"), rebuilt.sessionId);
    assert.equal(userText(retry), "retry this prompt");
});

for (const change of ["startup account", "payload account", "payload branch"] as const) {
    test(`edited replay after proven compaction rejects a change to the ${change}`, async (t) => {
        let armed = false;
        let payloadSeen = false;
        const pi = await startCompactionPi(t, { extension: (extension) => {
            extension.on("context", (event) => armed ? {
                messages: [{ role: "user", content: "edited history text", timestamp: 0 }, ...event.messages],
            } : undefined);
            extension.on("before_provider_request", async () => {
                if (!armed) return;
                payloadSeen = true;
                await Promise.resolve();
                if (change === "payload account") pi.fake.login(ACCOUNT_B);
                if (change === "payload branch") pi.manager.appendCustomEntry("changed-leaf");
            });
        } });
        await pi.seed();
        await pi.session.compact();
        const sent = pi.fake.userMessages.length;
        const records = pi.records.length;
        armed = true;
        if (change === "startup account") pi.fake.onInitialize = () => { pi.fake.account.email = ACCOUNT_B.email; };
        await pi.prompt("continue");
        const last = pi.messages.at(-1)?.message;
        assert.equal(last?.role === "assistant" && last.errorMessage, change === "payload branch" ? HISTORY_CHANGED : ACCOUNT_CHANGED);
        assert.equal(payloadSeen, change !== "startup account");
        assert.equal(pi.fake.userMessages.length, sent);
        assert.equal(pi.records.length, records);
    });
}

test("history from another provider cannot be taken over", async (t) => {
    const { fake, chat } = await startPi(t);
    chat.user("hello");
    chat.messages.push(foreignReply("from another provider"));
    assert.equal((await chat.ask("switch to Claude")).message.errorMessage, HANDOFF);
    assert.equal(fake.processes.length, 0);
});

test("a reply from another provider inside a Claude chat cannot be handed back", async (t) => {
    const { chat } = await startPi(t);
    await chat.ask("on Claude");
    chat.messages.push(foreignReply("switched away"));
    assert.equal((await chat.ask("back to Claude")).message.errorMessage, HANDOFF);
});

test("a forked session cannot continue the source session's Claude chat", async (t) => {
    const { host, chat } = await startPi(t);
    await chat.ask("before fork");
    const fork = SessionManager.inMemory(CWD);
    for (const record of host.records) fork.appendCustomEntry(STATE_ENTRY_TYPE, record);
    await host.switchSession("fork", fork);
    const forked = new Chat(host);
    forked.messages.push(...chat.messages);
    assert.equal((await forked.ask("after fork")).message.errorMessage, FORKED);
});

test("navigating back to an older branch revision fails instead of reusing newer native history", async (t) => {
    const { host, chat } = await startPi(t);
    await chat.ask("one");
    const firstEntry = host.sessionManager.getLeafId();
    await chat.ask("two");
    assert.ok(firstEntry);
    host.sessionManager.branch(firstEntry);
    chat.messages.splice(2);
    const run = await chat.ask("alternate two");
    assert.equal(run.message.errorMessage, HISTORY_CHANGED);
    assert.match(run.message.errorMessage ?? "", /\/new/);
    assert.doesNotMatch(run.message.errorMessage ?? "", /edited history/i);
});

test("an edited conversation after navigating back to an older branch revision still fails", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("one");
    const firstEntry = host.sessionManager.getLeafId();
    await chat.ask("two");
    assert.ok(firstEntry);
    host.sessionManager.branch(firstEntry);
    chat.messages.splice(2);
    edit(chat, 0, "edited one");
    assert.equal((await chat.ask("alternate two")).message.errorMessage, HISTORY_CHANGED);
    assert.equal(fake.sessionProcesses.length, 1);
});

test("an edited conversation with another provider's reply on the Pi branch is not rebuilt", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("on Claude");
    const reply = foreignReply("switched away");
    host.sessionManager.appendMessage(reply);
    chat.messages.push(reply);
    edit(chat, 0, "edited on Claude");
    assert.equal((await chat.ask("back to Claude")).message.errorMessage, HISTORY_CHANGED);
    assert.equal(fake.sessionProcesses.length, 1);
});

test("a missing Claude transcript fails instead of starting an empty chat", async (t) => {
    const { fake, host, chat } = await startPi(t);
    await chat.ask("first");
    await host.reload();
    fake.sessions.clear();
    const run = await chat.ask("second");
    assert.equal(run.message.errorMessage, TRANSCRIPT_MISSING);
    assert.equal(fake.userMessages.length, 1);
});

test("a transcript Claude Code could not save stops the chat from resuming", async (t) => {
    const { fake, host, chat } = await startPi(t);
    fake.onTurn = async (turn) => {
        await turn.reply("ok");
        turn.emit({ type: "system", subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"] });
    };
    assert.equal((await chat.ask("first")).message.stopReason, "stop");
    await eventually(() => host.warnings.length > 0);
    assert.deepEqual(host.warnings, [TRANSCRIPT_LOST]);
    assert.equal((await chat.ask("second")).message.errorMessage, TRANSCRIPT_LOST);
});

test("unreadable continuation state fails with an actionable error", async (t) => {
    const { host, chat } = await startPi(t);
    await chat.ask("first");
    host.sessionManager.appendCustomEntry(STATE_ENTRY_TYPE, { version: 1, piSessionId: 7 });
    assert.equal((await chat.ask("second")).message.errorMessage, INVALID_STATE);
});

test("a request without new user input or tool results is rejected", async (t) => {
    const { fake, chat } = await startPi(t);
    await chat.ask("first");
    assert.equal((await chat.send()).message.errorMessage, NO_NEW_INPUT);
    assert.equal(fake.userMessages.length, 1);
});

test("a login change fails the existing chat before Claude Code starts for the new account", async (t) => {
    const { fake, chat } = await startPi(t);
    await chat.ask("on account A");
    fake.login(ACCOUNT_B);
    const run = await chat.ask("on account B");
    assert.equal(run.message.errorMessage, ACCOUNT_CHANGED);
    assert.equal(fake.userMessages.length, 1);
    assert.equal(fake.processes.filter(child => child.persist).length, 1);
    await eventually(() => fake.running.length === 0);
});
