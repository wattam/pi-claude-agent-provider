import assert from "node:assert/strict";
import test from "node:test";
import { INTERRUPT_TIMEOUT_MS } from "../../src/constants.js";
import { extraUsageBlocked, extraUsageWarning } from "../../src/messages.js";
import { FOCUS, startCompactionPi, STANDALONE_MESSAGE, SUMMARY, summarize } from "../fixtures/compaction-pi.js";
import type { FakeTurn } from "../fixtures/fake-claude.js";
import { captureTimers, eventually } from "../fixtures/pi-host.js";

const EMPTY = /returned an empty compaction summary/i;
const INCOMPLETE = /did not complete the compaction summary/i;
const TOOL = /compaction summary attempted to call a tool/i;

function toolFrame(turn: FakeTurn): void {
    turn.streamEvent({ type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} } });
}

function streamSummary(turn: FakeTurn, text: string, { blockStop = true, messageStop = true } = {}): void {
    const usage = { input_tokens: 10, output_tokens: 5 };
    turn.streamEvent({ type: "message_start", message: {
        id: "msg_summary", type: "message", role: "assistant", model: "sonnet", content: [], stop_reason: null, usage,
    } });
    turn.streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
    turn.streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
    if (blockStop) turn.streamEvent({ type: "content_block_stop", index: 0 });
    if (messageStop) {
        turn.streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage });
        turn.streamEvent({ type: "message_stop" });
    }
    turn.finish({ result: SUMMARY });
}

function userToolResult(turn: FakeTurn, structured: boolean): void {
    turn.emit({
        type: "user", message: { role: "user", content: structured ? "" : [{ type: "tool_result", tool_use_id: "toolu_1", content: "output" }] },
        ...(structured ? { tool_use_result: { output: "output" } } : {}),
    });
}

function assistantBlock(turn: FakeTurn, block: Record<string, unknown>, envelope: Record<string, unknown> = {}): void {
    turn.emit({
        type: "assistant", ...envelope,
        message: {
            id: "msg_blockwise_summary", type: "message", role: "assistant", model: "sonnet",
            content: [block], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
        },
    });
}

const cases: { name: string; reply(turn: FakeTurn): Promise<void> | void; diagnostic: RegExp }[] = [
    { name: "summary error", reply: turn => { throw new Error("summary rejected"); }, diagnostic: /summary rejected/i },
    { name: "blank summary", reply: turn => summarize(turn, " \t\n "), diagnostic: EMPTY },
    { name: "result output cap", reply: async turn => { await summarize(turn); turn.finish({ stop_reason: "max_tokens" }); }, diagnostic: /token cap/i },
    { name: "latched output cap", reply: async turn => { await turn.reply("Partial", { stopReason: "max_tokens" }); }, diagnostic: /token cap/i },
    { name: "context window cap", reply: async turn => { await turn.reply("Partial", { stopReason: "model_context_window_exceeded" }); }, diagnostic: /token cap/i },
    { name: "assistant output cap", reply: async turn => { await turn.reply("Partial", { error: "max_output_tokens" }); }, diagnostic: /token cap/i },
    { name: "assistant error before a success result", reply: async turn => { await turn.reply("Partial", { error: "unknown" }); }, diagnostic: INCOMPLETE },
    { name: "exit without result", reply: async turn => {
        await summarize(turn);
        turn.process.exit();
    }, diagnostic: /did not complete the compaction summary|stopped before finishing|exited|terminated/i },
    { name: "aborted assistant frame", reply: turn => {
        assistantBlock(turn, { type: "text", text: "Partial summary" }, { aborted: true });
        turn.finish();
    }, diagnostic: INCOMPLETE },
    { name: "incomplete stop", reply: async turn => { await summarize(turn); turn.finish({ stop_reason: "pause_turn" }); }, diagnostic: INCOMPLETE },
    { name: "conflicting incomplete stop", reply: async turn => { await turn.reply("Partial", { stopReason: "pause_turn" }); }, diagnostic: INCOMPLETE },
    { name: "unclosed streamed message", reply: turn => streamSummary(turn, "Partial", { blockStop: false, messageStop: false }), diagnostic: INCOMPLETE },
    { name: "missing message stop", reply: turn => streamSummary(turn, "Partial", { messageStop: false }), diagnostic: INCOMPLETE },
    { name: "unclosed streamed block", reply: turn => streamSummary(turn, "Partial", { blockStop: false }), diagnostic: INCOMPLETE },
    { name: "skipped first result", reply: async turn => { await summarize(turn); turn.finish({ result_index: 1 }); }, diagnostic: INCOMPLETE },
    { name: "multiple turns", reply: async turn => { await summarize(turn); turn.finish({ num_turns: 2 }); }, diagnostic: INCOMPLETE },
    { name: "queued turn", reply: async turn => { await summarize(turn); turn.finish({ queued_turn_count: 1 }); }, diagnostic: INCOMPLETE },
    { name: "tool in stream", reply: async turn => { toolFrame(turn); await summarize(turn); }, diagnostic: TOOL },
    { name: "tool in stream message start", reply: async turn => {
        turn.streamEvent({ type: "message_start", message: { content: [{ type: "mcp_tool_use", id: "mcp_1", name: "tool", input: {} }], stop_reason: null } });
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "tool in assistant", reply: async turn => {
        await turn.assistant([{ type: "tool_use", id: "toolu_attempted", name: "read", input: { path: "irrelevant" } }], { stream: false, stopReason: "end_turn" });
    }, diagnostic: TOOL },
    { name: "tool stop without a block", reply: async turn => {
        await summarize(turn);
        turn.finish({ stop_reason: "tool_use" });
    }, diagnostic: TOOL },
    { name: "tool progress", reply: async turn => {
        turn.emit({ type: "tool_progress", tool_use_id: "toolu_1", tool_name: "Read", elapsed_time_seconds: 1 });
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "tool denial frame", reply: async turn => {
        turn.emit({ type: "system", subtype: "permission_denied", tool_name: "Read", tool_use_id: "toolu_1", message: "Denied" });
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "tool-linked task start", reply: async turn => {
        turn.emit({ type: "system", subtype: "task_started", task_id: "task_1", tool_use_id: "toolu_1", description: "Task started" });
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "task progress with tool usage", reply: async turn => {
        turn.emit({ type: "system", subtype: "task_progress", task_id: "task_1", description: "Task running",
            usage: { total_tokens: 7, tool_uses: 1, duration_ms: 12 } });
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "tool-linked task notification during drain", reply: async turn => {
        turn.process.fake.onStdinEnd = child => {
            if (child === turn.process) turn.emit({
                type: "system", subtype: "task_notification", task_id: "task_1", tool_use_id: "toolu_1",
                status: "completed", output_file: "", summary: "Task completed",
            });
            child.exit();
        };
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "tool denial metadata", reply: async turn => {
        await summarize(turn);
        turn.finish({ permission_denials: [{ tool_name: "Read", tool_use_id: "toolu_1", tool_input: {} }] });
    }, diagnostic: TOOL },
    { name: "deferred tool", reply: async turn => { await summarize(turn); turn.finish({ stop_reason: "deferred_tool_use" }); }, diagnostic: TOOL },
    { name: "server tool usage", reply: async turn => {
        await summarize(turn);
        turn.finish({ usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } } });
    }, diagnostic: TOOL },
    { name: "user tool result", reply: async turn => {
        userToolResult(turn, false);
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "structured user tool output", reply: async turn => {
        userToolResult(turn, true);
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "user tool result after result", reply: async turn => {
        await summarize(turn);
        turn.finish();
        userToolResult(turn, false);
    }, diagnostic: TOOL },
    { name: "subagent assistant frame", reply: async turn => {
        assistantBlock(turn, { type: "text", text: "Subagent output" }, { parent_tool_use_id: "toolu_parent" });
        await summarize(turn);
    }, diagnostic: TOOL },
    { name: "subagent user frame after result", reply: async turn => {
        await summarize(turn);
        turn.finish();
        turn.emit({ type: "user", parent_tool_use_id: "toolu_parent", message: { role: "user", content: "Subagent input" } });
    }, diagnostic: TOOL },
    { name: "second result", reply: async turn => {
        await summarize(turn);
        turn.finish();
        turn.emit({ type: "result", subtype: "success", is_error: false, num_turns: 1, stop_reason: "end_turn", result: "Extra result" });
    }, diagnostic: INCOMPLETE },
    { name: "tool use summary after result", reply: async turn => {
        await summarize(turn);
        turn.finish();
        turn.emit({ type: "tool_use_summary", summary: "Tool completed", preceding_tool_use_ids: ["toolu_1"] });
    }, diagnostic: TOOL },
    { name: "assistant output after result", reply: async turn => {
        await summarize(turn);
        turn.finish();
        await turn.reply("Late assistant output", { stream: false });
    }, diagnostic: INCOMPLETE },
    { name: "stream output after result", reply: async turn => {
        await summarize(turn);
        turn.finish();
        turn.streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Late output" } });
    }, diagnostic: INCOMPLETE },
];

for (const { name, reply, diagnostic } of cases) {
    test(`${name} does not replace the previous boundary`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        await pi.session.compact();
        await pi.prompt("Verify the deployment independently.");
        const oldSave = pi.saves[0].id;
        const records = pi.records.length;
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) await reply(turn);
            else await turn.reply("Continued.");
        };
        await assert.rejects(pi.session.compact(FOCUS), diagnostic);
        assert.deepEqual(pi.saves.map(entry => entry.id), [oldSave]);
        assert.equal(pi.records.length, records);
        assert.equal(pi.ends.at(-1)?.aborted, false);
        assert.equal(pi.ends.at(-1)?.result, undefined);
        assert.match(pi.ends.at(-1)?.errorMessage ?? "", diagnostic);
        assert.deepEqual(pi.failures.map(event => [event.reason, event.aborted, event.fromExtension]), [["manual", false, false]]);
        assert.match(pi.failures[0].errorMessage ?? "", diagnostic);
        await pi.prompt("Continue after failed summary.");
        assert.equal(pi.session.getLastAssistantText(), "Continued.");
        assert.equal(pi.records.length, records + 1);
    });
}

for (const resultStop of ["stop_sequence", null] as const) {
    test(`a complete summary accepts result stop ${resultStop ?? "from the assistant"}`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        let informationalFrame = false;
        pi.fake.onTurn = async turn => {
            await turn.reply(SUMMARY, { stopReason: resultStop ?? "end_turn" });
            turn.finish({ stop_reason: resultStop, result_index: 0 });
        };
        pi.fake.onStdinEnd = child => {
            if (!child.persist) {
                child.write({ type: "system", subtype: "status", status: null, session_id: child.sessionId });
                informationalFrame = true;
            }
            child.exit();
        };
        await pi.session.compact();
        assert.equal(informationalFrame, true);
        assert.deepEqual(pi.saves.map(entry => entry.summary), [SUMMARY]);
        assert.equal(pi.summaries.length, 1);
    });
}

for (const streamed of [false, true]) {
    test(`a summary can complete with ${streamed ? "stream events only" : "an assistant frame only"}`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        pi.fake.onTurn = async turn => {
            if (streamed) streamSummary(turn, SUMMARY);
            else await turn.reply(SUMMARY, { stream: false });
        };
        await pi.session.compact();
        assert.deepEqual(pi.saves.map(entry => entry.summary), [SUMMARY]);
    });
}

test("assistant-only blocks with the same API message ID save all text in order", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    pi.fake.onTurn = async turn => {
        assistantBlock(turn, { type: "thinking", thinking: "Plan the summary.", signature: "fixture-signature" });
        assistantBlock(turn, { type: "text", text: SUMMARY });
        assistantBlock(turn, { type: "text", text: "Retain the test verification." });
        turn.finish();
    };
    await pi.session.compact();
    assert.deepEqual(pi.saves.map(entry => entry.summary), [`${SUMMARY}\nRetain the test verification.`]);
});

test("a late reader error invalidates a successful summary result", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    const records = pi.records.length;
    let exitedDuringDrain = false;
    pi.fake.onStdinEnd = child => {
        if (!child.persist) {
            exitedDuringDrain = true;
            child.exit(17);
        } else child.exit();
    };
    await assert.rejects(pi.session.compact(), /(?:exited|exit code|17)/i);
    assert.equal(exitedDuringDrain, true);
    assert.equal(pi.saves.length, 0);
    assert.equal(pi.records.length, records);
    assert.equal(pi.failures[0].aborted, false);
    const signal = pi.preparations[0].signal;
    assert.equal(signal.aborted, false);
    const spawned = pi.fake.processes.length;
    const rejected = await pi.session.modelRuntime.streamSimple(pi.session.model!, { messages: [{ role: "user", content: FOCUS, timestamp: 1 }] }, {
        sessionId: "failed-compaction", cacheRetention: "none", signal,
    }).result();
    assert.equal(rejected.errorMessage, STANDALONE_MESSAGE);
    assert.equal(pi.fake.processes.length, spawned);
});

for (const stuck of [false, true]) {
    test(`cancel while waiting for a summary result (stuck child=${stuck})`, { timeout: 15_000 }, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        const records = pi.records.length;
        const timer = captureTimers(t, 2 * INTERRUPT_TIMEOUT_MS);
        if (stuck) pi.fake.onStdinEnd = child => { if (child.persist) child.exit(); };
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) await turn.untilAborted();
            else await turn.reply("Still usable.");
        };
        const attempted = pi.session.compact();
        const outcome = assert.rejects(attempted);
        await eventually(() => pi.summaries.length === 1);
        const [child] = pi.summaries;
        assert.equal(child.turns[0].finished, false);
        pi.session.abortCompaction();
        if (stuck) {
            try {
                await eventually(() => timer.active().length === 1 && child.stdin.readableEnded);
                assert.equal(child.exited, false);
                timer.fire();
            } catch (error) {
                child.exit();
                await outcome;
                throw error;
            }
        }
        await outcome;
        assert.equal(child.exited, true);
        if (stuck) assert.equal(child.killed, true);
        assert.equal(pi.saves.length, 0);
        assert.equal(pi.records.length, records);
        assert.equal(pi.ends.at(-1)?.aborted, true);
        assert.equal(pi.ends.at(-1)?.errorMessage, undefined);
        assert.equal(pi.failures.at(-1)?.aborted, true);
        await pi.prompt("Continue after cancelling.");
        assert.equal(pi.session.getLastAssistantText(), "Still usable.");
    });
}

for (const shutdown of [false, true]) {
    test(`a stuck summary fails without a Pi cancellation (shutdown=${shutdown})`, { timeout: 15_000 }, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        const records = pi.records.map(entry => entry.id);
        const timer = captureTimers(t, 2 * INTERRUPT_TIMEOUT_MS);
        pi.fake.onStdinEnd = child => { if (child.persist) child.exit(); };
        if (shutdown) pi.fake.onTurn = turn => turn.untilAborted();
        const outcome = assert.rejects(pi.session.compact(), /Claude Agent could not stop the compaction process\./);
        await eventually(() => pi.summaries.length === 1);
        const [child] = pi.summaries;
        const teardown = shutdown ? pi.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }) : undefined;
        try {
            await eventually(() => timer.active().length === 1 && child.stdin.readableEnded);
            assert.equal(child.exited, false);
            timer.fire();
            await outcome;
            await teardown;
            assert.equal(child.killed, true);
            assert.equal(pi.preparations[0].signal.aborted, false);
            assert.equal(pi.ends.at(-1)?.aborted, false);
            assert.equal(pi.failures.at(-1)?.aborted, false);
            assert.equal(pi.saves.length, 0);
            assert.deepEqual(pi.records.map(entry => entry.id), records);
        } finally {
            child.exit();
            await Promise.allSettled([outcome, teardown]);
        }
    });
}

test("cancelling during summary drain does not save an otherwise successful result", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    await pi.session.compact();
    await pi.prompt("Check the first summary.");
    const oldSave = pi.saves[0].id;
    const records = pi.records.length;
    let cancelledAfterResult = false;
    pi.fake.onStdinEnd = child => {
        if (!child.persist) {
            cancelledAfterResult = child.turns[0]?.finished === true;
            pi.session.abortCompaction();
        }
        child.exit();
    };
    await assert.rejects(pi.session.compact());
    assert.equal(cancelledAfterResult, true);
    assert.deepEqual(pi.saves.map(entry => entry.id), [oldSave]);
    assert.equal(pi.records.length, records);
    assert.equal(pi.ends.at(-1)?.aborted, true);
    assert.equal(pi.failures.at(-1)?.aborted, true);
    assert.equal(pi.preparations.at(-1)?.signal.aborted, true);
});

test("transient summary failure uses Pi's retry budget and callbacks without retrying chat", async t => {
    const pi = await startCompactionPi(t, { settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } } });
    await pi.seed();
    let attempts = 0;
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist && ++attempts === 1) throw new Error("socket hang up");
        await summarize(turn);
    };
    await pi.session.compact();
    assert.equal(pi.saves.length, 1);
    assert.equal(pi.summaries.length, 2);
    assert.equal(pi.fake.sessionProcesses.flatMap(child => child.turns).length, 2);
    assert.equal(pi.preparations.length, 1);
    assert.equal(pi.failures.length, 0);
    assert.deepEqual(pi.events.map(event => event.type).filter(type => type.startsWith("summarization_retry_")), [
        "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished",
    ]);
    assert.equal(pi.events.some(event => event.type === "auto_retry_start"), false);
});

for (const timing of ["during startup", "during response", "during drain"] as const) {
    test(`extra usage ${timing} prevents saving and blocks the same account after reload`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        const savedRecords = pi.records.length;
        const resetsAt = Math.floor(Date.now() / 1000) + 3600;
        const report = { type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true, rateLimitType: "five_hour", resetsAt } };
        const warnings: string[] = [];
        const original = process.stderr.write.bind(process.stderr);
        const mock = t.mock.method(process.stderr, "write", (chunk: string) => {
            if (String(chunk).includes(extraUsageWarning())) { warnings.push(String(chunk).trim()); return true; }
            return original(chunk);
        });
        const sent = pi.fake.userMessages.length;
        if (timing === "during startup") {
            pi.fake.onInitialize = child => { if (!child.persist) child.write({ ...report, session_id: child.sessionId }); };
        } else {
            pi.fake.onTurn = async turn => {
                if (timing === "during drain") await summarize(turn);
                else { turn.emit(report); await turn.untilAborted(); }
            };
        }
        if (timing === "during drain") {
            pi.fake.onStdinEnd = child => {
                if (!child.persist) child.write({ ...report, session_id: child.sessionId });
                child.exit();
            };
        }
        try {
            await assert.rejects(pi.session.compact(), /Claude Agent stopped this compaction:/);
            assert.equal(pi.saves.length, 0);
            assert.equal(pi.records.length, savedRecords);
            assert.equal(pi.fake.processes.at(-1)?.persist, false);
            assert.equal(pi.fake.processes.at(-1)?.exited, true);
            assert.equal(pi.fake.userMessages.length, sent + Number(timing !== "during startup"));
            const spawned = pi.fake.processes.length;
            await assert.rejects(pi.session.compact(), /Claude Agent blocked this request:/);
            assert.equal(pi.fake.processes.length, spawned);
            await pi.session.reload();
            await pi.prompt("Do not send under extra usage.");
            const last = pi.messages.at(-1)?.message;
            assert.equal(last?.role === "assistant" && last.errorMessage, extraUsageBlocked(resetsAt));
            assert.equal(pi.fake.processes.length, spawned);
            assert.deepEqual(warnings, [extraUsageWarning()]);
        } finally { mock.mock.restore(); }
    });
}
