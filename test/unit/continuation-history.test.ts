import assert from "node:assert/strict";
import test from "node:test";
import { contentText, type AssistantMessage, type ToolResultMessage, type UserMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { STATE_ENTRY_TYPE } from "../../src/constants.js";
import { currentConversation, isBranchUnchangedSinceRecord, proveHistory } from "../../src/continuation-history.js";
import { HISTORY_CHANGED } from "../../src/messages.js";
import type { ContinuationRecord } from "../../src/record.js";
import { prefixHash, type ConversationMessage } from "../../src/transcript.js";

const user = (content: UserMessage["content"], timestamp = 1): UserMessage => ({ role: "user", content, timestamp });
const summary = "Saved Pi summary";
const assistant = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
    role: "assistant", provider: "claude-agent", api: "claude-agent-sdk", model: "sonnet", timestamp: 2,
    responseId: "native-msg", stopReason: "stop", content: [{ type: "text", text: "Original answer" }],
    usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 14, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    ...overrides,
});
const toolResult = (toolCallId: string, content: ToolResultMessage["content"]): ToolResultMessage => ({
    role: "toolResult", toolCallId, toolName: "read", content, isError: false, timestamp: 4,
});
const checkpoint = (messages: ConversationMessage[]) => ({ count: messages.length, hash: prefixHash(messages, messages.length) });

function saveRecord(manager: SessionManager, requestLeafId: string, checked: ConversationMessage[], failed = false) {
    const record: ContinuationRecord = {
        version: 1, piSessionId: manager.getSessionId(), claudeSessionId: "native-session", revision: 1, accountKey: "a".repeat(64),
        requestLeafId, seen: checkpoint(checked), good: { ...checkpoint(failed ? checked.slice(0, 2) : checked), claudeMessageId: "native-msg" }, failed,
    };
    const entryId = manager.appendCustomEntry(STATE_ENTRY_TYPE, record);
    return { record, entryId };
}

function normal() {
    const manager = SessionManager.inMemory("/work/project");
    const initial = user("Original input");
    const anchor = manager.appendMessage(initial);
    const reply = assistant();
    const state = saveRecord(manager, anchor, [initial, reply]);
    manager.appendMessage(reply);
    return { manager, anchor, state, initial, reply };
}

test("a self-retaining save proves a summary-only replay boundary", () => {
    const { manager, state } = normal();
    const saved = manager.appendCompaction(summary, null, 14);
    const result = proveHistory(manager, state, false);
    assert.equal(result.replayHistoryCount, 1);
    assert.equal(result.conversation.length, 1);
    const [message] = result.conversation;
    assert.equal(message.role, "user");
    assert.match(JSON.stringify(message.content), /Saved Pi summary/);
    assert.doesNotMatch(JSON.stringify(message.content), /Original input|Original answer/);
    assert.equal(manager.getLeafId(), saved);
});

test("two unconsumed saves use the latest retained range and separate later input", () => {
    const { manager, state } = normal();
    const firstKept = manager.appendMessage(user("First retained input", 3));
    manager.appendCompaction(summary, firstKept, 14);
    const nextKept = manager.appendMessage(user("Second retained input", 4));
    manager.appendCompaction("Updated Pi summary", nextKept, 18);
    manager.appendMessage(user("New request", 5));
    const proof = proveHistory(manager, state, false);
    assert.equal(proof.replayHistoryCount, 2);
    assert.equal(proof.conversation.length, 3);
    const visible = proof.conversation.map(message => contentText(message.content));
    assert.match(visible[0], /Updated Pi summary/);
    assert.deepEqual(visible.slice(1), ["Second retained input", "New request"]);
    assert.doesNotMatch(visible.join("\n"), /Original input|First retained input|Saved Pi summary/);
});

for (const invalid of ["blank", "nothing removed", "resurrected cut", "uncheckpointed reply", "foreign anchor"] as const) {
    test(`history proof rejects ${invalid}`, () => {
        const { manager, state, anchor } = normal();
        const kept = manager.appendMessage(user("Retained input", 3));
        if (invalid === "resurrected cut") manager.appendCompaction(summary, kept, 14);
        manager.appendCompaction(invalid === "blank" ? "   " : summary,
            invalid === "resurrected cut" || invalid === "nothing removed" ? anchor : kept, 14);
        if (invalid === "uncheckpointed reply") manager.appendMessage(assistant({ responseId: "unproven", timestamp: 5 }));
        if (invalid === "foreign anchor") state.record.requestLeafId = "missing-leaf";
        assert.throws(() => proveHistory(manager, state, false), { message: HISTORY_CHANGED });
    });
}

test("a later cut cannot hide a failed record's mismatched seen checkpoint", () => {
    const manager = SessionManager.inMemory("/work/project");
    const initial = user("Original input");
    manager.appendMessage(initial);
    const reply = assistant();
    manager.appendMessage(reply);
    const anchor = manager.appendMessage(user("Actual input", 3));
    const state = saveRecord(manager, anchor, [initial, reply, user("Different checkpointed input", 3)], true);
    manager.appendCompaction(summary, null, 14);
    assert.throws(() => proveHistory(manager, state, false), { message: HISTORY_CHANGED });
});

for (const variant of ["none", "retryable", "older error", "not retryable", "replacement", "missing result", "duplicate result", "unrelated result"] as const) {
    test(`recovery omission targets exactly the projected attempt and matching results (${variant})`, () => {
        const manager = SessionManager.inMemory("/work/project");
        const initial = user("Original input");
        manager.appendMessage(initial);
        const reply = assistant();
        manager.appendMessage(reply);
        const pending = user("Pending input", 3);
        const anchor = manager.appendMessage(pending);
        const state = saveRecord(manager, anchor, [initial, reply, pending], true);
        const errorMessage = variant === "not retryable" ? "Invalid parameter" : variant === "retryable" ? "socket hang up"
            : "Prompt is too long: 250000 tokens > 200000 maximum";
        const error = manager.appendMessage(assistant({
            timestamp: 4, responseId: "failed-msg", stopReason: "error", errorMessage,
            content: [{ type: "toolCall", id: "toolu_drop", name: "read", arguments: { path: "file" } }],
        }));
        const result = manager.appendMessage(toolResult("toolu_drop", [{ type: "text", text: "OMITTED TOOL RESULT" }]));
        const other = manager.appendMessage(toolResult("toolu_other", [{ type: "text", text: "Unrelated result" }]));
        if (variant === "older error") manager.appendMessage(assistant({ timestamp: 6, responseId: "later-message" }));
        manager.appendContextEdit(error, variant === "replacement" ? { content: "Edited failure" } : null);
        if (variant !== "missing result") manager.appendContextEdit(result, null);
        if (variant === "duplicate result") manager.appendContextEdit(result, null);
        if (variant === "unrelated result") manager.appendContextEdit(other, null);
        if (variant === "none" || variant === "retryable") {
            const proof = proveHistory(manager, state, false);
            assert.equal(proof.replayHistoryCount, undefined);
            assert.deepEqual(proof.conversation.map(message => message.role), ["user", "assistant", "user", "toolResult"]);
            assert.equal(proof.conversation.at(-1)?.role, "toolResult");
            assert.doesNotMatch(JSON.stringify(proof.conversation), /OMITTED TOOL RESULT|failed-msg/);
            const cut = manager.appendCompaction(summary, null, 14);
            const replay = proveHistory(manager, state, false);
            assert.equal(replay.replayHistoryCount, 1);
            assert.equal(manager.getLeafId(), cut);
            assert.doesNotMatch(JSON.stringify(replay.conversation), /OMITTED TOOL RESULT|failed-msg/);
        } else assert.throws(() => proveHistory(manager, state, false), { message: HISTORY_CHANGED });
    });
}

test("image blocking verifies the old checkpoint and canonical replay with Pi's placeholder deduplication", () => {
    const manager = SessionManager.inMemory("/work/project");
    const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };
    const blocked = { type: "text" as const, text: "Image reading is disabled." };
    const old = user([blocked, image, image]);
    const anchor = manager.appendMessage(old);
    const reply = assistant({ stopReason: "toolUse", content: [{ type: "toolCall", id: "toolu_image", name: "read", arguments: {} }] });
    const result = toolResult("toolu_image", [image, blocked, image]);
    const state = saveRecord(manager, anchor, [user([blocked]), reply, { ...result, content: [blocked] }]);
    const kept = manager.appendMessage(reply);
    manager.appendMessage(result);
    const repeatedText = user([blocked, blocked], 5);
    manager.appendMessage(repeatedText);
    manager.appendCompaction(summary, kept, 14);
    assert.throws(() => proveHistory(manager, state, false), { message: HISTORY_CHANGED });
    const proof = proveHistory(manager, state, true);
    assert.equal(proof.replayHistoryCount, 4);
    assert.deepEqual(proof.conversation.slice(1), [reply, { ...result, content: [blocked] }, repeatedText]);
});

test("a branch that only gained Claude replies and input since the record is unchanged", () => {
    const { manager, state } = normal();
    manager.appendMessage(user("[harness] round 1", 3));
    manager.appendMessage(user("Next request", 4));
    assert.equal(isBranchUnchangedSinceRecord(manager, state), true);
});

for (const change of ["foreign reply", "branch summary", "other branch", "missing anchor", "anchor after record"] as const) {
    test(`a branch with ${change} is not unchanged since the record`, () => {
        const { manager, state } = normal();
        if (change === "foreign reply") manager.appendMessage(assistant({ provider: "openai", api: "openai-responses", timestamp: 3 }));
        if (change === "branch summary") manager.branchWithSummary(manager.getLeafId(), "Abandoned branch summary");
        if (change === "other branch") {
            manager.branch(state.entryId);
            manager.appendMessage(user("Alternate request", 3));
        }
        if (change === "missing anchor") state.record.requestLeafId = "missing-leaf";
        if (change === "anchor after record") state.record.requestLeafId = manager.getLeafId() ?? undefined;
        assert.equal(isBranchUnchangedSinceRecord(manager, state), false);
    });
}

test("the current conversation is Pi's projected conversation without failed replies", () => {
    const { manager, initial, reply } = normal();
    manager.appendMessage(assistant({ timestamp: 3, responseId: "failed-msg", stopReason: "error", errorMessage: "Overloaded" }));
    const next = user("Next request", 4);
    manager.appendMessage(next);
    assert.deepEqual(currentConversation(manager, false), [initial, reply, next]);
});

test("the current conversation applies image blocking like Pi's request conversion", () => {
    const manager = SessionManager.inMemory("/work/project");
    const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };
    const message = user([{ type: "text", text: "Look" }, image]);
    manager.appendMessage(message);
    assert.deepEqual(currentConversation(manager, false), [message]);
    assert.deepEqual(currentConversation(manager, true), [user([{ type: "text", text: "Look" }, { type: "text", text: "Image reading is disabled." }])]);
});
