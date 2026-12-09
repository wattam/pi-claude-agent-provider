import assert from "node:assert/strict";
import test from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { INTERRUPT_TIMEOUT_MS } from "../../src/constants.js";
import { ACCOUNT_CHANGED } from "../../src/messages.js";
import type { ContinuationRecord } from "../../src/record.js";
import {
    assertInOrder, FOCUS, OLD, RECENT, startCompactionPi, SUMMARY, summarize, userText,
} from "../fixtures/compaction-pi.js";
import { ACCOUNT_B } from "../fixtures/fake-claude.js";
import { captureTimers, eventually, READ_TOOL, startPi, toolCallsOf } from "../fixtures/pi-host.js";

const TOOL_TURN = "Inspect the records before deploying.";
const STEERING = "Steer toward the staging environment.";
const FOLLOW = "Follow up with the deployment report.";
const KEEP = "KEPT";

function testTools(pi: ExtensionAPI, calls: string[]): void {
    for (const name of ["read", "write"]) {
        pi.registerTool({
            ...READ_TOOL, name, label: name,
            execute: async (_id, { path }) => {
                calls.push(`${name}:${path}`);
                return { content: [{ type: "text", text: path === "keep.txt" ? KEEP : "BODY" }], details: {} };
            },
        });
    }
}

for (const offset of [0, 1]) {
    test(`between-tool threshold uses strict greater-than (offset=${offset})`, async t => {
        const calls: string[] = [];
        const pi = await startCompactionPi(t, {
            tools: ["read"], extension: extension => testTools(extension, calls),
            settings: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 8 } },
        });
        await pi.seed();
        const oldNative = pi.fake.sessionProcesses[0];
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) return summarize(turn);
            if (turn.process === oldNative) {
                await turn.callTools([{ name: "read", input: { path: "keep.txt" }, id: "toolu_keep" }], {
                    usage: { input_tokens: 189_998 + offset, output_tokens: 1 },
                });
            }
            await turn.reply("Tool turn finished.");
        };
        await pi.prompt(TOOL_TURN);
        assert.deepEqual(calls, ["read:keep.txt"]);
        assert.equal(pi.saves.length, offset);
        if (offset) {
            assert.deepEqual(pi.preparations.map(event => [event.reason, event.willRetry]), [["threshold", false]]);
            assert.equal(pi.saves[0].tokensBefore, 190_001);
            const replay = pi.fake.sessionProcesses.at(-1)!;
            assert.notEqual(replay, oldNative);
            assert.equal(replay.flags.has("resume"), false);
            assert.equal(userText(replay).match(/"output":"KEPT"/g)?.length, 1);
            assert.equal(oldNative.toolCalls.length, 0);
        } else {
            assert.equal(pi.fake.sessionProcesses.length, 1);
            assert.equal(oldNative.toolCalls.length, 1);
        }
    });
}

for (const mode of ["error", "save", "account change"] as const) {
    const success = mode !== "error";
    const name = mode === "account change" ? "a login change after between-tool compaction discards queued native input"
        : `between-tool compaction preserves steering and follow-up (save=${success})`;
    test(name, async t => {
        const calls: string[] = [];
        let savedRecords: string[] = [];
        const pi = await startCompactionPi(t, {
            tools: ["read"], settings: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 8 } },
            extension: extension => {
                testTools(extension, calls);
                extension.on("turn_end", async event => {
                    if (event.toolResults.some(result => result.toolCallId === "toolu_first")) await pi.session.steer(STEERING);
                });
                extension.on("session_before_compact", async event => {
                    if (event.reason === "threshold") await pi.session.followUp(FOLLOW);
                });
                extension.on("session_compact", () => {
                    if (mode !== "account change") return;
                    savedRecords = pi.records.map(entry => entry.id);
                    pi.fake.login(ACCOUNT_B);
                });
            },
        });
        await pi.seed();
        const native = pi.fake.sessionProcesses[0];
        pi.fake.queueAdditionalInput = true;
        const delivered: string[] = [];
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) {
                if (!success) throw new Error("summary rejected");
                await summarize(turn);
            } else if (turn.text === TOOL_TURN) {
                await turn.callTool("read", { path: "first.txt" }, "toolu_first");
                const [result] = await turn.callTools([{ name: "read", input: { path: "keep.txt" }, id: "toolu_keep" }], {
                    usage: { input_tokens: 190_005, output_tokens: 1 },
                });
                delivered.push(JSON.stringify(result.content));
                await turn.reply("Tools complete.");
            } else await turn.reply("Queued input handled.");
        };
        await pi.prompt(TOOL_TURN);
        assert.deepEqual(calls, ["read:first.txt", "read:keep.txt"]);
        assert.equal(native.turns.filter(turn => turn.text === TOOL_TURN).length, 1);
        assert.ok(native.userMessages.some((_message, index) => userText(native, index) === STEERING));
        assert.equal(pi.saves.length, Number(success));
        assert.equal(pi.failures.length, success ? 0 : 1);
        if (success) {
            assert.equal(native.turns.length, 3, "the accepted steering input never starts a second native turn on the retired child");
            assert.equal(native.exited, true);
            assert.deepEqual(native.toolCalls.map(call => call.id), ["toolu_first"]);
            if (mode === "account change") {
                assert.equal(native.killed, true);
                assert.deepEqual(native.requests("interrupt"), []);
                assert.deepEqual(pi.fake.sessionProcesses, [native]);
                assert.deepEqual(pi.records.map(entry => entry.id), savedRecords);
                const last = pi.messages.at(-1)?.message;
                assert.equal(last?.role === "assistant" && last.errorMessage, ACCOUNT_CHANGED);
                return;
            }
            const replay = pi.fake.sessionProcesses.at(-1)!;
            assert.notEqual(replay.sessionId, native.sessionId);
            assertInOrder(userText(replay), [SUMMARY, STEERING, `"output":"${KEEP}"`]);
            assert.equal(userText(replay).match(/"output":"KEPT"/g)?.length, 1);
            assert.equal(userText(replay, 1), FOLLOW);
        } else {
            assert.equal(pi.fake.sessionProcesses.length, 1);
            assert.deepEqual(native.toolCalls.map(call => call.id), ["toolu_first", "toolu_keep"]);
            assert.deepEqual(delivered, ['[{"type":"text","text":"KEPT"}]']);
            assertInOrder(native.userMessages.map((_message, index) => userText(native, index)).join("\n"), [STEERING, FOLLOW]);
        }
    });
}

const queuedRetirements = [
    ["settle", false, false], ["shutdown", false, false], ["shutdown", true, false],
    ["settle", false, true], ["shutdown", true, true],
] as const;
for (const [teardown, completed, offBranch] of queuedRetirements) {
    const suffix = offBranch ? " on a sibling branch" : "";
    test(`${teardown} discards queued native input when a saved boundary supersedes a ${completed ? "completed" : "parked"} turn${suffix}`, async t => {
        const { chat, fake, host } = await startPi(t);
        const manager = host.sessionManager;
        fake.queueAdditionalInput = true;
        fake.onTurn = async turn => {
            await turn.callTool("read", { path: "first.txt" }, "toolu_first");
            if (!completed) await turn.callTool("read", { path: "keep.txt" }, "toolu_keep");
            await turn.reply("Finished.");
            if (completed) {
                turn.finish();
                // Keep the accepted steering queued when Pi sees the result.
                await turn.untilAborted();
            }
        };
        chat.user(TOOL_TURN);
        manager.appendMessage(chat.messages[0]);
        const first = await chat.send();
        manager.appendMessage(first.message);
        const [call] = toolCallsOf(first.message);
        chat.toolResult(call, "First result").user(STEERING);
        for (const message of chat.messages.slice(-2)) manager.appendMessage(message);
        const next = await chat.send();
        assert.equal(next.message.stopReason, completed ? "stop" : "toolUse");
        if (!completed) assert.deepEqual(toolCallsOf(next.message).map(tool => tool.id), ["toolu_keep"]);
        const priorLeaf = manager.appendMessage(next.message);
        const save = manager.appendCompaction(SUMMARY, null, 30);
        if (offBranch) {
            manager.branch(priorLeaf);
            assert.ok(!manager.getBranch().some(entry => entry.id === save));
        }
        const [native] = fake.sessionProcesses;
        assert.equal(native.turns[0].finished, completed);
        assert.deepEqual(native.userMessages.map((_message, index) => userText(native, index)), [TOOL_TURN, STEERING]);
        try {
            if (teardown === "settle") await host.emit("agent_settled", {});
            else await host.shutdown();
            assert.equal(native.killed, true);
            assert.equal(native.exited, true);
            assert.deepEqual(native.requests("interrupt"), []);
            assert.equal(native.turns.length, 1, "the queued steering never starts a turn on the old child");
            assert.deepEqual(native.toolCalls.map(tool => tool.id), ["toolu_first"]);
        } finally {
            native.exit();
        }
    });
}

for (const retirement of ["replay", "settle"] as const) {
    test(`${retirement} kills a superseded native child that stays alive after EOF`, { timeout: 15_000 }, async t => {
        const pi = await startCompactionPi(t, { settings: { compaction: { enabled: false, reserveTokens: 10_000, keepRecentTokens: 8 } } });
        await pi.seed();
        const [native] = pi.fake.sessionProcesses;
        if (retirement === "replay") await pi.session.compact();
        else pi.session.setAutoCompactionEnabled(true);
        pi.fake.onTurn = async turn => {
            if (turn.process === native) await turn.reply("Finished before compaction.", { usage: { input_tokens: 190_000, output_tokens: 1 } });
            else if (turn.process.persist) await turn.reply("Continued after compaction.");
            else await summarize(turn);
        };
        let sawEof = false;
        pi.fake.onStdinEnd = child => {
            if (child === native) sawEof = true;
            else child.exit();
        };
        const timer = captureTimers(t, 2 * INTERRUPT_TIMEOUT_MS);
        const turn = pi.prompt(TOOL_TURN);
        try {
            await eventually(() => sawEof);
            assert.equal(pi.saves.length, 1);
            assert.equal(native.exited, false);
            assert.deepEqual(pi.fake.sessionProcesses, [native]);
            assert.equal(timer.active().length, 1);
            timer.fire();
            await eventually(() => native.killed);
            await turn;
            assert.equal(native.exited, true);
            assert.deepEqual(native.requests("interrupt"), []);
            if (retirement === "settle") await pi.prompt("Continue after settlement.");
            const [, replay] = pi.fake.sessionProcesses;
            assert.ok(replay);
            assert.equal(replay.flags.has("resume"), false);
            assert.match(userText(replay), /Deployment target: staging-eu/);
            assert.doesNotMatch(userText(replay), /Older deployment notes/);
            assert.equal(pi.session.getLastAssistantText(), "Continued after compaction.");
        } finally {
            native.exit();
            await turn;
        }
    });
}

test("replay preserves the order of text and images within a retained tool result", async t => {
    const firstImage = "aW1hZ2Utb25l";
    const secondImage = "aW1hZ2UtdHdv";
    let calls = 0;
    const pi = await startCompactionPi(t, {
        tools: ["read"], settings: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 8 } },
        extension: extension => extension.registerTool({
            ...READ_TOOL, label: "read",
            execute: async () => {
                calls++;
                return { content: [
                    { type: "text", text: "First page:" }, { type: "image", data: firstImage, mimeType: "image/png" },
                    { type: "text", text: "Second page:" }, { type: "image", data: secondImage, mimeType: "image/png" },
                ], details: {} };
            },
        }),
    });
    await pi.seed();
    const [native] = pi.fake.sessionProcesses;
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) return summarize(turn);
        if (turn.process === native) {
            await turn.callTools([{ name: "read", id: "toolu_pages", input: { path: "pages" } }], {
                usage: { input_tokens: 190_000, output_tokens: 1 },
            });
        }
        await turn.reply("Tool turn finished.");
    };
    await pi.prompt(TOOL_TURN);
    assert.equal(pi.saves.length, 1);
    assert.deepEqual(native.toolCalls, []);
    assert.equal(calls, 1);
    const [, replay] = pi.fake.sessionProcesses;
    const input = replay?.userMessages[0].message.content;
    assert.ok(Array.isArray(input));
    const rendered = JSON.stringify(input);
    assertInOrder(rendered, ["First page:", firstImage, "Second page:", secondImage]);
    for (const value of ["First page:", firstImage, "Second page:", secondImage]) assert.equal(rendered.split(value).length - 1, 1);
    assert.equal(pi.session.getLastAssistantText(), "Tool turn finished.");
});

test("manual split summaries include focus and accumulate file operations across two saves", async t => {
    const calls: string[] = [];
    const pi = await startCompactionPi(t, { tools: ["read", "write"], extension: extension => testTools(extension, calls) });
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) {
            await summarize(turn, turn.text.includes("ongoing conversation") ? "Resume the split turn with the file decisions." : SUMMARY);
        } else if (turn.text === OLD || turn.text.includes(TOOL_TURN)) {
            const first = turn.text === OLD;
            await turn.callTools([
                { name: "read", input: { path: first ? "old-read.txt" : "new-read.txt" } },
                { name: "write", input: { path: first ? "old-change.txt" : "new-change.txt" } },
            ]);
            await turn.reply(first ? "Done." : "Final retained progress for the ongoing work.");
        } else await turn.reply("Done.");
    };
    await pi.seed();
    await pi.session.compact();
    assert.deepEqual(pi.saves[0].details, { readFiles: ["old-read.txt"], modifiedFiles: ["old-change.txt"] });
    await pi.prompt(TOOL_TURN);
    await pi.session.compact(FOCUS);
    assert.equal(pi.preparations[1].preparation.isSplitTurn, true);
    const firstVisibleKept = pi.manager.buildSessionProjection().entries.find(entry => entry.messages.some(message => message.role === "assistant"));
    assert.equal(firstVisibleKept?.sourceEntry.id, pi.messages.at(-1)?.id);
    assert.equal(pi.summaries.length, 3);
    assert.match(userText(pi.summaries[1]), /<previous-summary>/);
    assertInOrder(userText(pi.summaries[2]), [TOOL_TURN, "new-read.txt", FOCUS]);
    assert.match(pi.saves[1].summary, /Turn Context \(split turn\)[\s\S]*Resume the split turn with the file decisions/);
    assert.deepEqual(pi.saves[1].details, { readFiles: ["new-read.txt", "old-read.txt"], modifiedFiles: ["new-change.txt", "old-change.txt"] });
    assert.deepEqual(calls, ["read:old-read.txt", "write:old-change.txt", "read:new-read.txt", "write:new-change.txt"]);
});

test("a prefix-only split merges the previous summary without a history update request", async t => {
    const calls: string[] = [];
    const pi = await startCompactionPi(t, {
        tools: ["read"], extension: extension => testTools(extension, calls),
        settings: { compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 14 } },
    });
    await pi.seed();
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) return summarize(turn, turn.text.includes("ongoing conversation") ? "Prefix checkpoint." : SUMMARY);
        if (turn.text === TOOL_TURN) {
            await turn.callTools([{ name: "read", input: { path: "keep.txt" }, id: "toolu_keep" }], { usage: { input_tokens: 190_000, output_tokens: 1 } });
        }
        await turn.reply("Final retained answer with enough text to keep only the last assistant response.");
    };
    await pi.prompt(TOOL_TURN);
    assert.equal(pi.saves.length, 1);
    assert.equal(pi.summaries.length, 1);
    assert.ok(userText(pi.summaries[0]).includes(RECENT));
    assert.ok(!userText(pi.summaries[0]).includes(TOOL_TURN));
    await pi.session.compact(FOCUS);
    assert.equal(pi.summaries.length, 2);
    assert.doesNotMatch(userText(pi.summaries[1]), /<previous-summary>/);
    assertInOrder(userText(pi.summaries[1]), [TOOL_TURN, KEEP, FOCUS]);
    assertInOrder(pi.saves[1].summary, [SUMMARY, "Turn Context (split turn)", "Prefix checkpoint."]);
});

test("a context hook edit after a proven compaction starts a new Claude session with the edited conversation as a replay", async t => {
    const calls: string[] = [];
    let rewrite = false;
    const pi = await startCompactionPi(t, {
        tools: ["read"], extension: extension => {
            testTools(extension, calls);
            extension.on("context", event => {
                if (!rewrite) return;
                assert.ok(event.messages.some(message => message.role === "toolResult" && message.toolName === "read"));
                return { messages: event.messages.map(message => message.role === "toolResult" ? { ...message, toolName: "nickname" } : message) };
            });
        },
        settings: { compaction: { enabled: false, keepRecentTokens: 14 } },
    });
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) return summarize(turn);
        if (turn.text === TOOL_TURN) await turn.callTool("read", { path: "keep.txt" });
        await turn.reply("Done.");
    };
    await pi.prompt(OLD);
    await pi.prompt(TOOL_TURN);
    await pi.session.compact();
    assert.ok(pi.manager.buildSessionProjection().messages.some(message => message.role === "toolResult" && message.toolName === "read"));
    const sessions = pi.fake.sessionProcesses.length;
    rewrite = true;
    await pi.prompt("Continue from the saved result.");
    const last = pi.messages.at(-1)?.message;
    assert.equal(last?.role === "assistant" && last.stopReason, "stop");
    assert.equal(pi.fake.sessionProcesses.length, sessions + 1);
    const replay = pi.fake.sessionProcesses.at(-1)!;
    assert.equal(replay.flags.has("resume"), false);
    const text = userText(replay);
    assert.match(text, /^<conversation-checkpoint>\nThe following is prior Pi conversation\./);
    assert.equal(text.match(/"name":"nickname"/g)?.length, 1);
    assert.match(text, /Continue from the saved result\.$/);
    assert.equal(replay.toolCalls.length, 0);
    assert.deepEqual(calls, ["read:keep.txt"]);
});

test("late extra usage preserves the replay request leaf in the failed checkpoint", async t => {
    const calls: string[] = [];
    const next = "Read the retained deployment record.";
    let reportLeaf: string | null = null;
    const pi = await startCompactionPi(t, { tools: ["read"], extension: extension => {
        testTools(extension, calls);
        extension.on("turn_end", async event => {
            if (!event.toolResults.some(result => result.toolCallId === "toolu_replay")) return;
            reportLeaf = pi.manager.getLeafId();
            const turn = pi.fake.sessionProcesses.at(-1)?.current;
            assert.ok(turn);
            turn.emit({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } });
            await eventually(() => (pi.records.at(-1)?.data as ContinuationRecord | undefined)?.failed === true);
        });
    } });
    await pi.seed();
    await pi.session.compact();
    const native = pi.fake.sessionProcesses[0];
    pi.fake.onTurn = async turn => {
        await turn.callTool("read", { path: "keep.txt" }, "toolu_replay");
        await turn.reply("Finished.");
    };
    await pi.prompt(next);
    const request = pi.messages.find(entry => entry.message.role === "user" && contentText(entry.message.content) === next);
    assert.ok(request);
    assert.ok(reportLeaf && reportLeaf !== request.id);
    const replay = pi.fake.sessionProcesses.at(-1)!;
    assert.notEqual(replay.sessionId, native.sessionId);
    const replayStates = pi.records.map(entry => entry.data as ContinuationRecord).filter(record => record.claudeSessionId === replay.sessionId);
    assert.deepEqual(replayStates.map(record => [record.failed, record.requestLeafId]), [[false, request.id], [true, request.id]]);
    assert.deepEqual(calls, ["read:keep.txt"]);
    assert.deepEqual(replay.toolCalls, []);
});

test("file lists do not make a whitespace-only summary valid", async t => {
    const calls: string[] = [];
    const pi = await startCompactionPi(t, { tools: ["read"], extension: extension => testTools(extension, calls) });
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) { await summarize(turn, " \n "); return; }
        if (turn.text === OLD) await turn.callTool("read", { path: "tracked.txt" });
        await turn.reply("Done.");
    };
    await pi.seed();
    await assert.rejects(pi.session.compact(), /returned an empty compaction summary/i);
    assert.deepEqual(calls, ["read:tracked.txt"]);
    assert.ok(pi.preparations[0].preparation.fileOps.read.has("tracked.txt"));
    assert.equal(pi.saves.length, 0);
    assert.equal(pi.failures[0].aborted, false);
});
