import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STATE_ENTRY_TYPE } from "./constants.js";
import { isObject } from "./values.js";

export interface Checkpoint {
    count: number;
    hash: string;
    /** Digest of the content rendered to Claude. Older records only have the identity hash. */
    contentHash?: string;
}

/** Per-chat continuation state, appended as a `claude-agent-state` session entry after each native turn. */
export interface ContinuationRecord {
    version: 1;
    piSessionId: string;
    revision: number;
    claudeSessionId: string;
    /** Pi branch leaf at request preparation, before any asynchronous work. */
    requestLeafId?: string;
    /** SHA-256 digest from readLoginIdentity. */
    accountKey: string;
    /** Conversation prefix the native session has received. */
    seen: Checkpoint;
    /** Raw Pi projection at the same boundary when the native conversation has been edited. */
    rawSeen?: Checkpoint;
    /** Prefix ending at the last successful native turn. */
    good: Checkpoint & { claudeMessageId?: string };
    /** Last native turn ended with an error result or crash. */
    failed: boolean;
}

type SessionManager = ExtensionContext["sessionManager"];

function isCount(value: unknown): boolean {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isCheckpoint(value: unknown): value is Checkpoint {
    return isObject(value) && isCount(value.count)
        && isHash(value.hash) && (value.contentHash === undefined || isHash(value.contentHash));
}

function isHash(value: unknown): boolean {
    return typeof value === "string" && (value === "" || /^[0-9a-f]{64}$/.test(value));
}

function isRecord(value: unknown): value is ContinuationRecord {
    return isObject(value)
        && value.version === 1
        && typeof value.piSessionId === "string"
        && isCount(value.revision)
        && typeof value.claudeSessionId === "string"
        && (!("requestLeafId" in value) || (typeof value.requestLeafId === "string" && value.requestLeafId.length > 0))
        && typeof value.accountKey === "string"
        && isCheckpoint(value.seen) && (value.rawSeen === undefined || isCheckpoint(value.rawSeen))
        && isCheckpoint(value.good)
        && ["undefined", "string"].includes(typeof (value.good as { claudeMessageId?: unknown }).claudeMessageId)
        && typeof value.failed === "boolean";
}

function stateEntries(entries: ReturnType<SessionManager["getEntries"]>): { id: string; data?: unknown }[] {
    return entries.flatMap(entry => entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE ? [entry] : []);
}

/** Find the current and latest checkpoints in the Pi session's lineage, across native sessions and branches. */
export function readRecord(
    sessionManager: SessionManager,
): { record?: ContinuationRecord; entryId?: string; latestEntryId?: string; invalid: boolean; latestRevision: number } {
    const current = stateEntries(sessionManager.getBranch()).at(-1);
    const record = current && isRecord(current.data) ? current.data : undefined;
    const invalid = current !== undefined && record === undefined;
    const piSessionId = record?.piSessionId ?? sessionManager.getSessionId();
    let latestRevision = 0;
    let latestEntryId: string | undefined;
    for (const { id, data } of stateEntries(sessionManager.getEntries())) {
        if (isRecord(data) && data.piSessionId === piSessionId && data.revision >= latestRevision) {
            latestRevision = data.revision;
            latestEntryId = id;
        }
    }
    return { record, entryId: current?.id, latestEntryId, invalid, latestRevision };
}
