import { isContextOverflow, isRetryableAssistantError, type Message } from "@earendil-works/pi-ai";
import {
    buildSessionProjection, convertToLlm, type CompactionEntry, type ContextEditEntry, type ExtensionContext, type SessionEntry,
    type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import { PROVIDER_ID } from "./constants.js";
import { HANDOFF, HISTORY_CHANGED } from "./messages.js";
import type { ContinuationRecord } from "./record.js";
import { conversationMessages, matchContinuation, matchesCheckpoint, type ConversationMessage } from "./transcript.js";

type Manager = ExtensionContext["sessionManager"];
type HistoryState = { record: ContinuationRecord; entryId: string };
type Transition = CompactionEntry | ContextEditEntry;

function changed(): never {
    throw new Error(HISTORY_CHANGED);
}

function isTransition(entry: SessionEntry): entry is Transition {
    return entry.type === "compaction" || entry.type === "context_edit";
}

/** Scan the append-only tree, not just the active branch. A sibling transition can leave the leaf unchanged. */
function descendantTransitions(entries: SessionEntry[], anchor: string | null): Transition[] {
    const anchorIndex = entries.findIndex(entry => entry.id === anchor);
    if (anchor !== null && anchorIndex < 0) return [];
    const descendants = new Set<string | null>([anchor]);
    const transitions: Transition[] = [];
    for (let i = anchorIndex + 1; i < entries.length; i++) {
        const entry = entries[i];
        if (!descendants.has(entry.parentId)) continue;
        descendants.add(entry.id);
        if (isTransition(entry)) transitions.push(entry);
    }
    return transitions;
}

export function hasHistoryTransition(manager: Manager, state: HistoryState): boolean {
    return descendantTransitions(manager.getEntries(), state.record.requestLeafId ?? state.entryId).length > 0;
}

export function hasDescendantCompaction(manager: Manager, anchor: string | null): boolean {
    return descendantTransitions(manager.getEntries(), anchor).some(entry => entry.type === "compaction");
}

const IMAGE_BLOCKED = "Image reading is disabled.";

function blockMessageImages(message: Message): Message {
    if ((message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)
        || !message.content.some(block => block.type === "image")) return message;
    const content = message.content.map(block => block.type === "image" ? { type: "text" as const, text: IMAGE_BLOCKED } : block);
    const isPlaceholder = (block: typeof content[number] | undefined): boolean => block?.type === "text" && block.text === IMAGE_BLOCKED;
    return { ...message, content: content.filter((block, index) => !isPlaceholder(block) || !isPlaceholder(content[index - 1])) };
}

function canonicalConversation(messages: SessionProjection["messages"], blockImages: boolean): ConversationMessage[] {
    const converted = convertToLlm(messages);
    return conversationMessages(blockImages ? converted.map(blockMessageImages) : converted);
}

/** Verify exactly the failed attempt and its projected results, in the order Pi omits them. */
function proveOmission(
    projection: SessionProjection,
    group: ContextEditEntry[],
    afterAnchor: ReadonlySet<string>,
    record: ContinuationRecord,
    blockImages: boolean,
): boolean {
    const projected = projection.entries.flatMap(({ sourceEntry, messages }) => messages.map(message => ({ id: sourceEntry.id, message })));
    const index = projected.findLastIndex(({ message }) => message.role === "assistant");
    const target = projected[index];
    const attempt = target?.message;
    if (!target || !attempt || attempt.role !== "assistant" || !afterAnchor.has(target.id) || attempt.provider !== PROVIDER_ID) changed();
    if (attempt.stopReason === "error") {
        if (!isContextOverflow(attempt) && !isRetryableAssistantError(attempt)) changed();
    } else if (attempt.stopReason === "length") {
        const prefix = canonicalConversation(projected.slice(0, index + 1).map(({ message }) => message), blockImages);
        if (prefix.length !== record.seen.count || !matchesCheckpoint(prefix, record.seen)) changed();
    } else changed();

    const calls = new Set(attempt.content.flatMap(block => block.type === "toolCall" ? [block.id] : []));
    const targets = [target.id];
    for (const { id, message } of projected.slice(index + 1)) {
        if (message.role === "assistant") break;
        if (message.role === "toolResult" && calls.has(message.toolCallId)) targets.push(id);
    }
    if (group.length !== targets.length || group.some((edit, i) => edit.replacement !== null || edit.targetId !== targets[i])) changed();
    return attempt.stopReason === "length";
}

function proveCut(parent: SessionProjection, entry: CompactionEntry): void {
    if (typeof entry.summary !== "string" || !entry.summary.trim()) changed();
    const first = parent.entries[0]?.sourceEntry.type === "compaction" ? 1 : 0;
    const kept = entry.firstKeptEntryId === entry.id ? parent.entries.length
        : parent.entries.findIndex(({ sourceEntry }) => sourceEntry.id === entry.firstKeptEntryId);
    if (kept < first || !parent.entries.slice(first, kept).some(({ messages }) =>
        messages.some(message => message.role !== "system" && message.role !== "compactionSummary"))) changed();
}

export function proveHistory(manager: Manager, state: HistoryState, blockImages: boolean): {
    conversation: ConversationMessage[]; replayHistoryCount?: number;
} {
    const branch = manager.getBranch();
    const entries = manager.getEntries();
    const { record, entryId } = state;
    const anchor = record.requestLeafId ?? entryId;
    const anchorIndex = branch.findIndex(entry => entry.id === anchor);
    const recordIndex = branch.findIndex(entry => entry.id === entryId);
    if (anchorIndex < 0 || anchorIndex > recordIndex) changed();
    if (branch.some(entry => entry.type === "message" && entry.message.role === "assistant"
        && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted"
        && entry.message.provider !== PROVIDER_ID)) throw new Error(HANDOFF);
    if (branch.some(entry => entry.type === "branch_summary")) changed();
    const branchIds = new Set(branch.map(entry => entry.id));
    if (descendantTransitions(entries, anchor).some(entry => !branchIds.has(entry.id))) changed();

    const afterAnchor = branch.slice(anchorIndex + 1);
    const afterAnchorIds = new Set(afterAnchor.map(entry => entry.id));
    const first = afterAnchor.find(isTransition);
    const project = (leaf: string | null) => buildSessionProjection(entries, leaf);
    const conversationAt = (leaf: string | null) => canonicalConversation(project(leaf).messages, blockImages);
    const previous = conversationAt(first ? first.parentId : manager.getLeafId());
    matchContinuation(previous, record, false);
    if (record.failed && !matchesCheckpoint(previous, record.seen)) changed();

    let replayHistoryCount: number | undefined;
    let crossedBoundary = false;
    for (let i = 0; i < afterAnchor.length; i++) {
        const entry = afterAnchor[i];
        if (entry.type === "context_edit") {
            const group = [entry];
            for (let next = afterAnchor[i + 1]; next?.type === "context_edit"; next = afterAnchor[i + 1]) {
                group.push(next);
                i++;
            }
            if (proveOmission(project(entry.parentId), group, afterAnchorIds, record, blockImages)) {
                replayHistoryCount = conversationAt(group.at(-1)!.id).length;
            }
            crossedBoundary = true;
        } else if (entry.type === "compaction") {
            proveCut(project(entry.parentId), entry);
            replayHistoryCount = conversationAt(entry.id).length;
            crossedBoundary = true;
        } else if (crossedBoundary && entry.type === "message" && entry.message.role === "assistant"
            && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") changed();
    }
    return { conversation: conversationAt(manager.getLeafId()), replayHistoryCount };
}
