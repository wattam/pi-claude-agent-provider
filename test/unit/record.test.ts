import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { STATE_ENTRY_TYPE } from "../../src/constants.js";
import { readRecord, type ContinuationRecord } from "../../src/record.js";

const HASH = "c".repeat(64);

function record(overrides: Partial<ContinuationRecord> = {}): ContinuationRecord {
    return {
        version: 1, piSessionId: "pi-session", revision: 1, claudeSessionId: "claude-session",
        accountKey: "d".repeat(64), seen: { count: 2, hash: HASH },
        good: { count: 2, hash: HASH, claudeMessageId: "uuid-1" }, failed: false,
        ...overrides,
    };
}

test("a session without continuation state has no record", () => {
    const sessionManager = SessionManager.inMemory("/work/project");
    sessionManager.appendCustomEntry("other-extension", { revision: 9 });
    const { record, entryId, latestEntryId, invalid, latestRevision } = readRecord(sessionManager);
    assert.equal(record, undefined);
    assert.equal(entryId, undefined);
    assert.equal(latestEntryId, undefined);
    assert.equal(invalid, false);
    assert.equal(latestRevision, 0);
});

test("the latest record uses Pi lineage across native IDs and breaks revision ties by append order", () => {
    const manager = SessionManager.inMemory("/work/project");
    const piSessionId = manager.getSessionId();
    const anchor = manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
    const old = record({ piSessionId, requestLeafId: anchor });
    const oldId = manager.appendCustomEntry(STATE_ENTRY_TYPE, old);
    manager.branch(anchor);
    const latest = manager.appendCustomEntry(STATE_ENTRY_TYPE, record({ piSessionId, claudeSessionId: "replayed" }));
    manager.appendCustomEntry(STATE_ENTRY_TYPE, record({ piSessionId: "foreign", revision: 20 }));
    manager.branch(oldId);
    const state = readRecord(manager);
    assert.deepEqual(state.record, old);
    assert.equal(state.entryId, oldId);
    assert.equal(state.latestEntryId, latest);
    assert.equal(state.latestRevision, 1);
    manager.branch(anchor);
    const beforeRecord = readRecord(manager);
    assert.equal(beforeRecord.record, undefined);
    assert.equal(beforeRecord.entryId, undefined);
    assert.equal(beforeRecord.latestEntryId, latest);
});

test("navigating back to an earlier branch exposes a revision older than the latest", () => {
    const sessionManager = SessionManager.inMemory("/work/project");
    const piSessionId = sessionManager.getSessionId();
    const first = sessionManager.appendCustomEntry(STATE_ENTRY_TYPE, record({ piSessionId, revision: 1 }));
    const latest = sessionManager.appendCustomEntry(STATE_ENTRY_TYPE, record({ piSessionId, revision: 2, claudeSessionId: "replayed" }));
    sessionManager.branch(first);
    sessionManager.appendCustomEntry(STATE_ENTRY_TYPE, record({ piSessionId, revision: 1 }));
    sessionManager.branch(first);
    const state = readRecord(sessionManager);
    assert.equal(state.record?.revision, 1);
    assert.equal(state.latestRevision, 2);
    assert.equal(state.latestEntryId, latest);
});

test("malformed continuation state is reported as invalid", () => {
    const malformed: unknown[] = [
        { ...record(), version: 2 },
        { ...record(), claudeSessionId: 7 },
        { ...record(), seen: { count: -1, hash: HASH } },
        { ...record(), seen: { count: 1.5, hash: HASH } },
        { ...record(), good: { count: 1, hash: "not-a-hash" } },
        { ...record(), failed: "no" },
        { ...record(), requestLeafId: "" },
        { ...record(), requestLeafId: 42 },
        "text",
    ];
    for (const data of malformed) {
        const sessionManager = SessionManager.inMemory("/work/project");
        sessionManager.appendCustomEntry(STATE_ENTRY_TYPE, data);
        assert.equal(readRecord(sessionManager).invalid, true, JSON.stringify(data));
    }
});
