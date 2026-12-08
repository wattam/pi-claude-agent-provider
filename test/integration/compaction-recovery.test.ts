import assert from "node:assert/strict";
import test from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import { ACCOUNT_CHANGED, HISTORY_CHANGED } from "../../src/messages.js";
import { assertInOrder, OLD, RECENT, startCompactionPi, SUMMARY, summarize, userText } from "../fixtures/compaction-pi.js";
import { ACCOUNT_B, type FakeTurn } from "../fixtures/fake-claude.js";
import { eventually } from "../fixtures/pi-host.js";

const OVERFLOW = "Prompt is too long: 250000 tokens > 200000 maximum";
const ATTEMPT = "Request that needs recovery.";
const PARTIAL = "OMITTED_TRUNCATED_REPLY";
const CUSTOM = "Custom context after the length reply.";
const QUEUED = "Queued follow-up after recovery.";

async function failTurn(turn: FakeTurn, reason: "overflow" | "length"): Promise<void> {
    if (reason === "overflow") turn.finish({ is_error: true, result: OVERFLOW, api_error_status: 400 });
    else {
        await turn.reply(PARTIAL, { stopReason: "max_tokens", usage: { input_tokens: 10, output_tokens: 5 } });
        turn.finish({ stop_reason: "max_tokens" });
    }
}

for (const reason of ["overflow", "length"] as const) {
    for (const repeats of [false, true]) {
        test(`${reason} recovery saves before the only retry (repeat stop=${repeats})`, async t => {
            const pi = await startCompactionPi(t, {
                settings: { compaction: { enabled: true, keepRecentTokens: 8 } },
                extension: extension => {
                    extension.on("session_compact", async event => {
                        const savedAt = Date.parse(event.compactionEntry.timestamp);
                        await eventually(() => Date.now() > savedAt);
                    });
                    extension.on("turn_end", event => {
                        if (event.message.role === "assistant" && event.message.stopReason === "length" && !pi.saves.length) {
                            return { entries: [{ type: "custom_message", customType: "length-tail", display: false, content: CUSTOM }] };
                        }
                    });
                },
            });
            await pi.seed();
            const oldNative = pi.fake.sessionProcesses[0];
            const summaryOnly = reason === "overflow" && !repeats;
            const input = summaryOnly ? `${ATTEMPT} ${"Retain this decision in the summary. ".repeat(8)}` : ATTEMPT;
            const observed: string[] = [];
            pi.fake.onTurn = async turn => {
                if (!turn.process.persist) {
                    observed.push("summary");
                    assert.equal(pi.saves.length, 0);
                    const [edit] = pi.manager.getBranch().filter(entry => entry.type === "context_edit");
                    assert.ok(edit);
                    assert.equal(edit.replacement, null);
                    const abandoned = pi.manager.getEntry(edit.targetId);
                    assert.ok(abandoned?.type === "message" && abandoned.message.role === "assistant");
                    assert.equal(abandoned.message.stopReason, reason === "length" ? "length" : "error");
                    await summarize(turn);
                } else if (turn.process === oldNative) {
                    observed.push("attempt");
                    await failTurn(turn, reason);
                } else {
                    observed.push("retry");
                    assert.equal(pi.saves.length, 1);
                    if (repeats) await failTurn(turn, reason);
                    else await turn.reply("Recovered.");
                }
            };
            await pi.prompt(input);
            assert.equal(pi.saves.length, 1);
            assert.deepEqual(pi.preparations.map(event => [event.reason, event.willRetry]), [["overflow", true]]);
            const { isSplitTurn, turnPrefixMessages, messagesToSummarize } = pi.preparations[0].preparation;
            const hasPrefix = isSplitTurn && turnPrefixMessages.length > 0;
            const expectedSummaries = hasPrefix && messagesToSummarize.length > 0 ? 2 : 1;
            assert.equal(pi.summaries.length, expectedSummaries);
            assert.deepEqual(observed, ["attempt", ...Array<string>(expectedSummaries).fill("summary"), "retry"]);
            assert.deepEqual(pi.ends.map(event => [event.reason, event.willRetry, event.aborted]), repeats
                ? [["overflow", true, false], ["overflow", false, false]] : [["overflow", true, false]]);
            const retry = pi.fake.sessionProcesses.at(-1)!;
            assert.notEqual(retry.sessionId, oldNative.sessionId);
            assert.equal(retry.flags.has("resume"), false);
            assert.match(userText(retry), /Deployment target: staging-eu/);
            assert.doesNotMatch(userText(retry), /OMITTED_TRUNCATED_REPLY|Prompt is too long|Older deployment notes/);
            for (const summary of pi.summaries) assert.doesNotMatch(userText(summary), /OMITTED_TRUNCATED_REPLY|Prompt is too long/);
            if (summaryOnly) {
                assert.equal(hasPrefix, true);
                assert.ok(userText(pi.summaries.at(-1)!).includes(input.trimEnd()));
                assert.ok(!userText(retry).includes(ATTEMPT));
                assert.match(userText(retry), /<conversation-checkpoint>[\s\S]*<\/conversation-checkpoint>$/);
                assert.equal(pi.session.getLastAssistantText(), "Recovered.");
            }
            if (reason === "length") {
                assertInOrder(userText(retry), [SUMMARY, CUSTOM]);
                assert.ok(pi.manager.buildSessionProjection().messages.some(message => message.role === "custom" && message.content === CUSTOM));
            }
            assert.ok(pi.messages.some(({ message }) => message.role === "assistant" && (reason === "length"
                ? contentText(message.content) === PARTIAL : message.errorMessage === OVERFLOW)));
        });
    }

    test(`disabled auto-compaction does not omit or retry the ${reason} attempt`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        pi.fake.onTurn = turn => failTurn(turn, reason);
        await pi.prompt(ATTEMPT);
        assert.equal(pi.fake.userMessages.length, 3);
        assert.equal(pi.summaries.length, 0);
        assert.equal(pi.saves.length, 0);
        assert.equal(pi.manager.getEntries().some(entry => entry.type === "context_edit"), false);
        assert.deepEqual(pi.ends, []);
    });
}

for (const [reason, mode] of [["length", "error"], ["length", "cancel"], ["overflow", "cancel"]] as const) {
    test(`${reason} recovery keeps the omission and delivers queued input after summary ${mode}`, { timeout: 15_000 }, async t => {
        const pi = await startCompactionPi(t, { settings: { compaction: { enabled: true, keepRecentTokens: 8 } } });
        await pi.seed();
        let failSummary!: () => void;
        const release = new Promise<void>(resolve => { failSummary = resolve; });
        const observed: string[] = [];
        const continued: string[] = [];
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) {
                observed.push("summary");
                if (mode === "cancel") await turn.untilAborted();
                else {
                    await release;
                    turn.finish({ is_error: true, result: "summary rejected", api_error_status: 400 });
                }
            } else if (!observed.length) {
                observed.push("attempt");
                await failTurn(turn, reason);
            } else {
                assert.equal(pi.ends.at(-1)?.willRetry, false);
                assert.equal(pi.saves.length, 0);
                continued.push(turn.text);
                if (turn.text.includes(QUEUED)) {
                    observed.push("follow-up");
                    await turn.reply("Processed queue.");
                } else {
                    observed.push("pending turn");
                    await turn.reply("Continued pending turn.");
                }
            }
        };
        const run = pi.prompt(ATTEMPT);
        try {
            await eventually(() => pi.summaries.length === 1);
            await pi.session.followUp(QUEUED);
            if (mode === "cancel") pi.session.abortCompaction();
        } finally { failSummary(); }
        await run;
        assert.deepEqual(pi.ends.map(event => [event.reason, event.willRetry, event.aborted]), [["overflow", false, mode === "cancel"]]);
        assert.equal(pi.failures[0].aborted, mode === "cancel");
        assert.equal(pi.saves.length, 0);
        const [edit, extraEdit] = pi.manager.getEntries().filter(entry => entry.type === "context_edit");
        assert.ok(edit);
        assert.equal(extraEdit, undefined);
        assert.equal(edit.replacement, null);
        const rawAttempt = pi.manager.getEntry(edit.targetId);
        assert.ok(rawAttempt?.type === "message" && rawAttempt.message.role === "assistant");
        if (reason === "overflow") assert.equal(rawAttempt.message.errorMessage, OVERFLOW);
        else assert.equal(contentText(rawAttempt.message.content), PARTIAL);
        assert.deepEqual(observed, ["attempt", "summary", "pending turn", "follow-up"]);
        const [pending, followUp] = continued;
        assert.doesNotMatch(pending, /OMITTED_TRUNCATED_REPLY|Prompt is too long|Deployment target:/);
        assertInOrder(pending, reason === "overflow" ? [ATTEMPT] : [OLD, RECENT, ATTEMPT]);
        assert.equal(followUp, QUEUED);
        const [original] = pi.fake.sessionProcesses;
        const continuation = pi.fake.sessionProcesses.at(-1)!;
        assert.equal(continuation.flags.get("resume"), reason === "overflow" ? original.sessionId : undefined);
        assert.equal(pi.session.getLastAssistantText(), "Processed queue.");
    });
}

for (const reason of ["overflow", "length"] as const) {
    test(`without a save, the ${reason} omission survives reload and only length requires native replay`, async t => {
        const pi = await startCompactionPi(t, { settings: { compaction: { enabled: true, keepRecentTokens: 8 } } });
        await pi.seed();
        const native = pi.fake.sessionProcesses[0];
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) throw new Error("summary rejected");
            await failTurn(turn, reason);
        };
        await pi.prompt(ATTEMPT);
        assert.equal(pi.fake.sessionProcesses.flatMap(child => child.turns).length, 3);
        assert.equal(pi.saves.length, 0);
        await pi.session.reload();
        pi.fake.onTurn = turn => summarize(turn, "continued");
        await pi.prompt("Next permitted request.");
        const next = pi.fake.sessionProcesses.at(-1)!;
        assert.equal(next.flags.get("resume"), reason === "overflow" ? native.sessionId : undefined);
        assert.equal(next.flags.get("resume-session-at"), reason === "overflow" ? native.assistantUuids[1] : undefined);
        assertInOrder(userText(next), [ATTEMPT, "Next permitted request."]);
        assert.doesNotMatch(userText(next), /OMITTED_TRUNCATED_REPLY|Prompt is too long/);
        assert.equal(pi.session.getLastAssistantText(), "continued");
    });
}

for (const change of ["SDK email", "auth account", "auth route", "payload hook"] as const) {
    test(`overflow rollback rejects changed ${change} before sending input`, async t => {
        let armed = false;
        let payloadHookRan = false;
        const pi = await startCompactionPi(t, {
            settings: { compaction: { enabled: true, keepRecentTokens: 8 } },
            extension: extension => {
                extension.on("before_provider_request", () => {
                    if (armed && change === "payload hook") {
                        payloadHookRan = true;
                        pi.fake.login(ACCOUNT_B);
                    }
                });
            },
        });
        await pi.seed();
        const [original] = pi.fake.sessionProcesses;
        pi.fake.onTurn = async turn => {
            if (!turn.process.persist) throw new Error("summary rejected");
            await failTurn(turn, "overflow");
        };
        await pi.prompt(ATTEMPT);
        assert.equal(pi.saves.length, 0);
        assert.deepEqual(pi.ends.map(event => [event.reason, event.willRetry, event.aborted]), [["overflow", false, false]]);
        const edits = pi.manager.getEntries().filter(entry => entry.type === "context_edit");
        assert.equal(edits.length, 1);
        assert.equal(edits[0].replacement, null);
        const sent = pi.fake.userMessages.length;
        const records = pi.records.map(record => record.id);

        pi.fake.onInitialize = () => {
            if (change === "SDK email") pi.fake.account.email = ACCOUNT_B.email;
            if (change === "auth account") pi.fake.auth.orgId = ACCOUNT_B.orgId;
            if (change === "auth route") pi.fake.auth.apiProvider = "vertex";
        };
        pi.fake.onTurn = turn => summarize(turn, "Unexpected continuation.");
        armed = true;
        await pi.prompt("Continue after failed compaction.");
        assert.equal(payloadHookRan, change === "payload hook");
        const last = pi.messages.at(-1)?.message;
        const diagnostic = last?.role === "assistant" ? last.errorMessage ?? "" : "";
        if (change === "auth route") assert.match(diagnostic, /requires the Claude subscription login/);
        else assert.equal(diagnostic, ACCOUNT_CHANGED);
        const [, rollback] = pi.fake.sessionProcesses;
        assert.equal(pi.fake.sessionProcesses.length, 2);
        assert.equal(rollback.flags.get("resume"), original.sessionId);
        assert.equal(rollback.flags.get("resume-session-at"), original.assistantUuids[1]);
        assert.equal(rollback.exited, true);
        assert.equal(pi.fake.userMessages.length, sent);
        assert.deepEqual(pi.records.map(record => record.id), records);
        assert.deepEqual(pi.manager.getEntries().filter(entry => entry.type === "context_edit"), edits);
    });
}

test("branching before an unconsumed recovery omission is stale even without a save", async t => {
    const pi = await startCompactionPi(t, { settings: { compaction: { enabled: true, keepRecentTokens: 8 } } });
    await pi.seed();
    pi.fake.onTurn = async turn => {
        if (!turn.process.persist) throw new Error("summary rejected");
        await failTurn(turn, "length");
    };
    await pi.prompt(ATTEMPT);
    const edit = pi.manager.getEntries().find(entry => entry.type === "context_edit");
    assert.ok(edit?.parentId);
    assert.equal(pi.saves.length, 0);
    pi.manager.branch(edit.parentId);
    pi.session.refreshContext();
    pi.session.setAutoCompactionEnabled(false);
    const count = pi.fake.userMessages.length;
    await pi.prompt("Do not replay this branch.");
    const last = pi.messages.at(-1)?.message;
    assert.equal(last?.role === "assistant" && last.errorMessage, HISTORY_CHANGED);
    assert.equal(pi.fake.userMessages.length, count);
});
