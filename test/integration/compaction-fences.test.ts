import assert from "node:assert/strict";
import test from "node:test";
import { STATE_ENTRY_TYPE } from "../../src/constants.js";
import { ACCOUNT_CHANGED, FORKED, HANDOFF, HISTORY_CHANGED, INVALID_PAYLOAD, INVALID_STATE, TRANSCRIPT_LOST, TRANSCRIPT_MISSING } from "../../src/messages.js";
import type { ContinuationRecord } from "../../src/record.js";
import { startCompactionPi, summarize } from "../fixtures/compaction-pi.js";
import { ACCOUNT_B, type FakeClaude } from "../fixtures/fake-claude.js";

const NEXT = "Proceed with the recorded deployment.";

const logins: { name: string; change(fake: FakeClaude): void; error: RegExp | string; children: number }[] = [
    { name: "changed before startup", change: fake => fake.login(ACCOUNT_B), error: ACCOUNT_CHANGED, children: 0 },
    { name: "missing email", change: fake => { fake.auth.email = "   "; }, error: /login|account|identity/i, children: 0 },
    { name: "unsupported auth route", change: fake => { fake.auth.apiProvider = "vertex"; }, error: /subscription login/, children: 0 },
    { name: "different SDK email", change: fake => { fake.account.email = ACCOUNT_B.email; }, error: ACCOUNT_CHANGED, children: 1 },
    { name: "unsupported SDK route", change: fake => { fake.account.apiKeySource = "ANTHROPIC_API_KEY"; }, error: /subscription login/, children: 1 },
    { name: "missing SDK token source", change: fake => { fake.account.tokenSource = "none"; }, error: /subscription login/, children: 1 },
    { name: "login switches during startup", change: fake => {
        fake.onInitialize = () => {
            fake.auth = { ...fake.auth, email: ACCOUNT_B.email, orgId: ACCOUNT_B.orgId };
        };
    }, error: ACCOUNT_CHANGED, children: 1 },
];

for (const { name, change, error, children } of logins) {
    for (const operation of ["summary", "replay"] as const) {
        test(`${operation} fails before sending history: ${name}`, async t => {
            const pi = await startCompactionPi(t);
            await pi.seed();
            if (operation === "replay") await pi.session.compact();
            const { length: sent } = pi.fake.userMessages;
            const spawned = pi.fake.processes.length;
            const records = pi.records.length;
            change(pi.fake);
            const diagnostic = (message: string) => typeof error === "string" ? message.includes(error) : error.test(message);
            if (operation === "summary") await assert.rejects(pi.session.compact(), (failure: Error) => diagnostic(failure.message));
            else {
                await pi.prompt(NEXT);
                const last = pi.messages.at(-1)?.message;
                assert.ok(last?.role === "assistant" && diagnostic(last.errorMessage ?? ""));
            }
            assert.equal(pi.fake.userMessages.length, sent);
            assert.equal(pi.fake.processes.length - spawned, children);
            assert.equal(pi.records.length, records);
            assert.equal(pi.saves.length, Number(operation === "replay"));
        });
    }
}

for (const change of ["leaf", "sibling save", "sibling omission"] as const) {
    test(`a ${change} during summary invalidates proof before saving`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        let sibling: string | undefined;
        pi.fake.onTurn = async turn => {
            assert.equal(turn.process.persist, false);
            const leaf = pi.manager.getLeafId()!;
            if (change === "leaf") pi.manager.appendCustomEntry("move-leaf");
            else {
                sibling = change === "sibling save"
                    ? pi.manager.appendCompaction("Sibling summary", pi.preparations[0].preparation.firstKeptEntryId, 15)
                    : pi.manager.appendContextEdit(pi.messages.at(-1)!.id, null);
                pi.manager.branch(leaf);
            }
            await summarize(turn);
        };
        const records = pi.records.length;
        await assert.rejects(pi.session.compact(), (error: Error) => error.message.includes(HISTORY_CHANGED));
        if (change !== "leaf") {
            assert.ok(sibling);
            assert.ok(!pi.manager.getBranch().some(entry => entry.id === sibling));
        }
        assert.deepEqual(pi.saves.map(entry => entry.id), change === "sibling save" ? [sibling] : []);
        assert.equal(pi.records.length, records);
    });
}

test("a sibling save during summary startup stops the prompt before send", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    let sibling: string | undefined;
    pi.fake.onInitialize = child => {
        assert.equal(child.persist, false);
        const leaf = pi.manager.getLeafId()!;
        sibling = pi.manager.appendCompaction("Sibling summary", pi.preparations[0].preparation.firstKeptEntryId, 15);
        pi.manager.branch(leaf);
    };
    await assert.rejects(pi.session.compact(), (error: Error) => error.message.includes(HISTORY_CHANGED));
    assert.ok(sibling);
    assert.deepEqual(pi.saves.map(entry => entry.id), [sibling]);
    assert.equal(pi.fake.userMessages.length, 2);
});

for (const change of ["in place", "replacement", "tool results", "leaf", "sibling save", "sibling omission", "sibling record", "login"] as const) {
    test(`replay payload hook cannot change ${change} without rejecting the send`, async t => {
        let armed = false;
        let observed = 0;
        let injectedRecord: string | undefined;
        const pi = await startCompactionPi(t, { extension: extension => {
            extension.on("before_provider_request", event => {
                if (!armed) return;
                const payload = event.payload as { input: { type: string; text?: string }[] };
                assert.match(JSON.stringify(payload.input), /<conversation-checkpoint>/);
                observed++;
                if (change === "in place") payload.input[0].text = "Tampered";
                if (change === "replacement") return { ...payload, input: [{ type: "text", text: "Tampered" }] };
                if (change === "tool results") return { ...payload, toolResults: [{ toolCallId: "unexpected", result: { content: [] } }] };
                if (change === "leaf") pi.manager.appendCustomEntry("move-leaf");
                if (change === "sibling save" || change === "sibling omission" || change === "sibling record") {
                    const leaf = pi.manager.getLeafId()!;
                    const save = pi.saves[0];
                    pi.manager.branch(save.parentId!);
                    if (change === "sibling save") pi.manager.appendCompaction("Sibling summary", save.firstKeptEntryId, save.tokensBefore);
                    else if (change === "sibling omission") pi.manager.appendContextEdit(pi.messages.at(-2)!.id, null);
                    else injectedRecord = pi.manager.appendCustomEntry(STATE_ENTRY_TYPE, pi.records.at(-1)!.data);
                    pi.manager.branch(leaf);
                }
                if (change === "login") pi.fake.login(ACCOUNT_B);
            });
        } });
        await pi.seed();
        await pi.session.compact();
        const sent = pi.fake.userMessages.length;
        const records = pi.records.map(entry => entry.id);
        armed = true;
        await pi.prompt(NEXT);
        assert.equal(observed, 1);
        assert.equal(pi.fake.userMessages.length, sent);
        if (change === "sibling record") assert.ok(injectedRecord);
        assert.deepEqual(pi.records.map(entry => entry.id), injectedRecord ? [...records, injectedRecord] : records);
        const last = pi.messages.at(-1)?.message;
        const expected = change === "login" ? ACCOUNT_CHANGED : change === "leaf" || change.startsWith("sibling ") ? HISTORY_CHANGED : INVALID_PAYLOAD;
        assert.equal(last?.role === "assistant" && last.errorMessage, expected);
    });
}

test("a replay blocked by extra usage before send writes no new native checkpoint", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    await pi.session.compact();
    const before = pi.records.map(entry => entry.id);
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    pi.fake.onInitialize = child => child.write({ type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true, rateLimitType: "five_hour", resetsAt } });
    await pi.prompt(NEXT);
    assert.equal(pi.fake.sessionProcesses.length, 2);
    assert.equal(pi.fake.sessionProcesses.at(-1)?.userMessages.length, 0);
    assert.equal(pi.fake.sessionProcesses.at(-1)?.exited, true);
    assert.deepEqual(pi.records.map(entry => entry.id), before);
    const sent = pi.fake.processes.length;
    pi.fake.onInitialize = undefined;
    await pi.session.reload();
    await pi.prompt("Still blocked.");
    const last = pi.messages.at(-1)?.message;
    assert.match(last?.role === "assistant" ? last.errorMessage ?? "" : "", /Claude Agent blocked this request:/);
    assert.equal(pi.fake.processes.length, sent);
});

test("a saved boundary cannot authorize a fork copied from the same account", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    await pi.session.compact();
    const originalId = pi.manager.getSessionId();
    const fork = pi.manager.createBranchedSession(pi.saves[0].id);
    assert.ok(fork);
    await pi.restart(fork);
    assert.notEqual(pi.manager.getSessionId(), originalId);
    const sent = pi.fake.userMessages.length;
    await pi.prompt(NEXT);
    const last = pi.messages.at(-1)?.message;
    assert.equal(last?.role === "assistant" && last.errorMessage, FORKED);
    assert.equal(pi.fake.userMessages.length, sent);
});

for (const invalid of ["malformed state", "missing source", "known lost source", "unrelated edit", "hidden handoff", "branch summary"] as const) {
    test(`compaction does not accept ${invalid}`, async t => {
        const pi = await startCompactionPi(t);
        if (invalid === "known lost source") pi.fake.onTurn = async turn => {
            await turn.reply("Chat reply.");
            turn.emit({ type: "system", subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"] });
        };
        await pi.seed();
        const [old, recent] = pi.messages.filter(entry => entry.message.role === "user");
        let error: string;
        switch (invalid) {
            case "malformed state":
                pi.manager.appendCustomEntry(STATE_ENTRY_TYPE, { version: 9 });
                error = INVALID_STATE;
                break;
            case "missing source":
                await pi.session.reload();
                pi.fake.sessions.clear();
                error = TRANSCRIPT_MISSING;
                break;
            case "known lost source": error = TRANSCRIPT_LOST; break;
            case "unrelated edit":
                pi.manager.appendContextEdit(old.id, { content: "Replaced old input" });
                error = HISTORY_CHANGED;
                break;
            case "hidden handoff": {
                const reply = pi.messages.at(-1)?.message;
                assert.ok(reply?.role === "assistant");
                pi.manager.appendMessage({ ...reply, provider: "openai", api: "openai-responses", model: "gpt", timestamp: Date.now() });
                const kept = pi.manager.appendMessage({ role: "user", timestamp: Date.now(), content: "Retained after foreign reply." });
                pi.manager.appendCompaction("Already cut away the foreign reply.", kept, 15);
                pi.manager.appendMessage({ role: "user", timestamp: Date.now(), content: "More user input after the retained message." });
                error = HANDOFF;
                break;
            }
            case "branch summary":
                pi.manager.branchWithSummary(pi.manager.getLeafId(), "Branch summary");
                assert.equal(recent.message.role, "user");
                pi.manager.appendMessage(recent.message);
                error = HISTORY_CHANGED;
                break;
        }
        const saves = pi.saves.length;
        const count = pi.fake.userMessages.length;
        await assert.rejects(pi.session.compact(), (failure: Error) => failure.message.includes(error));
        assert.equal(pi.saves.length, saves);
        assert.equal(pi.fake.userMessages.length, count);
    });
}

for (const source of ["missing after reload", "lost during reload", "lost during retirement"] as const) {
    test(`a saved boundary does not authorize replay when the source transcript is ${source}`, async t => {
        const pi = await startCompactionPi(t);
        await pi.seed();
        await pi.session.compact();
        const native = pi.fake.sessionProcesses[0];
        const sourceId = native.sessionId;
        assert.ok(sourceId);
        if (source === "missing after reload") {
            await pi.session.reload();
            pi.fake.sessions.delete(sourceId);
        } else {
            pi.fake.onStdinEnd = child => {
                if (child === native) child.write({ type: "system", subtype: "session_writes_lost", error_code: "ENOSPC", lost: ["transcript"], session_id: sourceId });
                child.exit();
            };
            if (source === "lost during reload") await pi.session.reload();
            assert.ok(pi.fake.sessions.has(sourceId), "the transcript file still exists despite the loss report");
        }
        const sent = pi.fake.userMessages.length;
        const spawned = pi.fake.processes.length;
        const records = pi.records.map(entry => entry.id);
        await pi.prompt(NEXT);
        const last = pi.messages.at(-1)?.message;
        assert.equal(last?.role === "assistant" && last.errorMessage, source === "missing after reload" ? TRANSCRIPT_MISSING : TRANSCRIPT_LOST);
        assert.equal(pi.fake.userMessages.length, sent);
        assert.equal(pi.fake.processes.length, spawned);
        assert.equal(native.exited, true);
        assert.deepEqual(pi.records.map(entry => entry.id), records);
        assert.equal(pi.saves.length, 1);
    });
}

test("a compacted branch with no account-bound record cannot become a new chat", async t => {
    const pi = await startCompactionPi(t);
    pi.manager.appendMessage({ role: "user", content: "Prior input from outside Claude Agent.", timestamp: 1 });
    const save = pi.manager.appendCompaction("Summary without Claude Agent state.", null, 15);
    pi.session.refreshContext();
    await pi.prompt(NEXT);
    const last = pi.messages.at(-1)?.message;
    assert.equal(last?.role === "assistant" && last.errorMessage, HANDOFF);
    assert.equal(pi.fake.processes.length, 0);
    assert.equal(pi.records.length, 0);
    assert.deepEqual(pi.saves.map(entry => entry.id), [save]);
});

test("a stale branch cannot replay across different native IDs", async t => {
    const pi = await startCompactionPi(t);
    await pi.seed();
    const stale = pi.manager.getLeafId()!;
    await pi.session.compact();
    await pi.prompt(NEXT);
    const state = pi.records.map(entry => entry.data as ContinuationRecord);
    assert.notEqual(state[0].claudeSessionId, state.at(-1)?.claudeSessionId);
    pi.manager.branch(stale);
    pi.session.refreshContext();
    const count = pi.fake.userMessages.length;
    await pi.prompt("Cannot rewind past native replay.");
    const last = pi.messages.at(-1)?.message;
    assert.equal(last?.role === "assistant" && last.errorMessage, HISTORY_CHANGED);
    assert.equal(pi.fake.userMessages.length, count);
});
