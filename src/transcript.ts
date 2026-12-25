import { createHash } from "node:crypto";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
    getCurrentSystemMessage, getSystemMessageText,
    type AssistantMessage, type ImageContent, type Message, type TextContent, type ToolResultMessage, type UserMessage,
} from "@earendil-works/pi-ai";
import { PROVIDER_ID } from "./constants.ts";
import { HANDOFF, HISTORY_CHANGED, NO_NEW_INPUT, unsupportedImage } from "./messages.ts";
import type { Checkpoint, ContinuationRecord } from "./record.ts";

export type ContentBlock = Exclude<SDKUserMessage["message"]["content"], string>[number];
export type ConversationMessage = UserMessage | AssistantMessage | ToolResultMessage;

type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

const CHECKPOINT_OPEN = "<conversation-checkpoint>\nThe following is conversation history from Pi that you have not "
    + "seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.";
const REPLAY_OPEN = "<conversation-checkpoint>\nThe following is prior Pi conversation. Continue the pending Pi turn "
    + "from this context and any user messages that follow. Do not repeat completed tool calls.";
const CHECKPOINT_CLOSE = "</conversation-checkpoint>";
const RESTART_NOTE = "Pi restarted Claude Code while Pi ran your pending tool calls, for example to apply a changed system "
    + "prompt or tool set. A tool rejection or interruption recorded before this checkpoint came from that restart, not from "
    + "the user. The tools ran in Pi; their results follow.";

/**
 * Pi's current system prompt without its `model` section. That section names the model and changes on every model
 * switch; keeping it would restart Claude Code instead of switching the live session.
 */
export function claudeSystemPrompt(messages: readonly Message[]): string {
    const message = getCurrentSystemMessage(messages);
    if (!message) return "";
    const { model: _model, ...sections } = message.sections ?? {};
    return getSystemMessageText({ ...message, sections });
}

/** Messages the native session can represent: no system messages and no failed or aborted replies. */
export function conversationMessages(messages: readonly Message[]): ConversationMessage[] {
    return messages.filter((message): message is ConversationMessage => {
        if (message.role === "system") return false;
        return message.role !== "assistant" || (message.stopReason !== "error" && message.stopReason !== "aborted");
    });
}

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

/** JSON with recursively sorted keys and without undefined fields. */
function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
        const object = value as Record<string, unknown>;
        const fields: string[] = [];
        for (const key of Object.keys(object).sort()) {
            if (object[key] !== undefined) fields.push(`${JSON.stringify(key)}:${canonical(object[key])}`);
        }
        return `{${fields.join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function normalized(content: string | readonly (TextContent | ImageContent)[]): unknown[] {
    if (typeof content === "string") return [{ type: "text", text: content }];
    return content.map(block => block.type === "text"
        ? { type: "text", text: block.text }
        : { type: "image", mimeType: block.mimeType, data: sha256(block.data) });
}

/** Stable identity of a message: content digests for user input and tool results, provider stamps for replies. */
export function messageKey(message: ConversationMessage): string {
    switch (message.role) {
        case "user":
            return sha256(canonical({ r: "user", c: normalized(message.content) }));
        case "toolResult":
            return sha256(canonical({
                r: "toolResult", id: message.toolCallId, e: message.isError, c: normalized(message.content),
            }));
        case "assistant":
            return `a:${message.provider}:${message.timestamp}:${message.responseId ?? ""}`;
    }
}

/** Chained digest of the first `count` messages; "" for an empty prefix. */
export function prefixHash(messages: readonly ConversationMessage[], count: number, includeContent = false): string {
    let hash = "";
    for (let index = 0; index < count; index++) {
        const message = messages[index];
        hash = sha256(`${hash}\n${includeContent ? contentKey(message) : messageKey(message)}`);
    }
    return hash;
}

/** The checkpoint after `messages` follow `base`. Extending a chained digest avoids hashing the prefix again. */
export function extendCheckpoint(base: Required<Checkpoint>, messages: readonly ConversationMessage[]): Required<Checkpoint> {
    let { hash, contentHash } = base;
    for (const message of messages) {
        const identity = messageKey(message);
        hash = sha256(`${hash}\n${identity}`);
        contentHash = sha256(`${contentHash}\n${contentKey(message, identity)}`);
    }
    return { count: base.count + messages.length, hash, contentHash };
}

export function matchesCheckpoint(messages: readonly ConversationMessage[], checkpoint: Checkpoint): boolean {
    if (messages.length < checkpoint.count) return false;
    return checkpoint.contentHash !== undefined
        ? prefixHash(messages, checkpoint.count, true) === checkpoint.contentHash
        : prefixHash(messages, checkpoint.count) === checkpoint.hash;
}

/** How the request continues the chat's native Claude session. */
export interface ContinuationPlan {
    record?: ContinuationRecord;
    /** Prefix ending at the last successful native turn. */
    good: ContinuationRecord["good"];
    /** Messages after the prefix the native session holds. */
    unseen: ConversationMessage[];
    rollback: boolean;
    /** Crosses a proven save or omission. A replay count means the native prefix must be rebuilt. */
    transition?: { conversation: ConversationMessage[]; replayHistoryCount?: number };
    /** A context hook changed the conversation on an unchanged branch: a new native session receives it as a replay. */
    editedReplayCount?: number;
}

export function matchContinuation(
    conversation: readonly ConversationMessage[],
    record: ContinuationRecord,
    requireNewInput: boolean,
): ContinuationPlan {
    const base = record.failed ? record.good : record.seen;
    if (!matchesCheckpoint(conversation, base)) {
        throw new Error(HISTORY_CHANGED);
    }
    const unseen = conversation.slice(base.count);
    const replies = unseen.filter(message => message.role === "assistant");
    if (replies.some(message => message.provider !== PROVIDER_ID)) throw new Error(HANDOFF);
    if (replies.length > 0 && !record.failed) throw new Error(HISTORY_CHANGED);
    if (requireNewInput && unseen.length === 0) throw new Error(NO_NEW_INPUT);
    return { record, good: record.good, unseen, rollback: record.failed };
}

/** True when the conversation extends the native checkpoint without an own reply that no record saw. */
export function continuesCheckpoint(conversation: readonly ConversationMessage[], record: ContinuationRecord): boolean {
    const base = record.failed ? record.good : record.seen;
    if (!matchesCheckpoint(conversation, base)) return false;
    return record.failed || !conversation.slice(base.count).some(message => message.role === "assistant" && message.provider === PROVIDER_ID);
}

function visibleReply(message: AssistantMessage): unknown[] {
    return message.content.flatMap<unknown>(block => {
        if (block.type === "text") return [{ type: block.type, text: block.text }];
        if (block.type === "toolCall") {
            const { type, id, name, arguments: args, argumentsError } = block;
            return [{ type, id, name, args, argumentsError }];
        }
        return [];
    });
}

function contentKey(message: ConversationMessage, identity = messageKey(message)): string {
    if (message.role === "assistant") return canonical([identity, message.stopReason, visibleReply(message)]);
    if (message.role === "toolResult") return canonical([identity, message.toolName]);
    return identity;
}

/** Verify replay content beyond the v1 checkpoint identities. */
export function sameConversation(a: readonly ConversationMessage[], b: readonly ConversationMessage[]): boolean {
    return a.length === b.length && a.every((message, index) => contentKey(message) === contentKey(b[index]));
}

/** Keep the current prompt plain when it is still at the end of the edited conversation. */
export function editedReplayBoundary(conversation: readonly ConversationMessage[], projected: readonly ConversationMessage[]): number {
    const input = conversation.at(-1);
    const prompt = projected.at(-1);
    const pending = input?.role === "user" && (prompt === undefined || (prompt.role === "user" && messageKey(input) === messageKey(prompt)));
    return pending ? Math.max(1, conversation.length - 1) : conversation.length;
}

function imageBlock(image: ImageContent): ContentBlock {
    if (!IMAGE_TYPES.includes(image.mimeType)) throw new Error(unsupportedImage(image.mimeType));
    return {
        type: "image",
        source: { type: "base64", media_type: image.mimeType as ImageMediaType, data: image.data },
    };
}

function text(value: string): ContentBlock {
    return { type: "text", text: value };
}

function contentBlocks(content: readonly (TextContent | ImageContent)[]): ContentBlock[] {
    const blocks: ContentBlock[] = [];
    for (const block of content) {
        if (block.type === "image") blocks.push(imageBlock(block));
        else if (block.text) blocks.push(text(block.text));
    }
    return blocks;
}

function userBlocks(message: UserMessage): ContentBlock[] {
    return typeof message.content === "string" ? [text(message.content)] : contentBlocks(message.content);
}

/** User messages as Claude content blocks. */
export function renderPlain(messages: readonly UserMessage[]): ContentBlock[] {
    return messages.flatMap(userBlocks);
}

function assistantBlocks(message: AssistantMessage): ContentBlock[] {
    const blocks: ContentBlock[] = [];
    for (const block of message.content) {
        if (block.type === "text") {
            if (block.text) blocks.push(text(block.text));
        } else if (block.type === "toolCall") {
            const call = JSON.stringify({ id: block.id, name: block.name, input: block.arguments });
            blocks.push(text(`<tool-call>\n${call}\n</tool-call>`));
        }
    }
    return blocks;
}

function toolResultBlocks(message: ToolResultMessage): ContentBlock[] {
    const result = { id: message.toolCallId, name: message.toolName, isError: message.isError };
    if (message.content.every(block => block.type === "text")) {
        const output = message.content.map(block => block.text).join("\n");
        return [text(`<tool-result>\n${JSON.stringify({ ...result, output })}\n</tool-result>`)];
    }
    return [
        text(`<tool-result>\n${JSON.stringify(result)}`),
        ...contentBlocks(message.content),
        text("</tool-result>"),
    ];
}

const TAGS = { user: "user", assistant: "assistant", toolResult: "tool" } as const;

function historyBlocks(message: ConversationMessage): ContentBlock[] {
    const tag = TAGS[message.role];
    const body = message.role === "user" ? userBlocks(message)
        : message.role === "assistant" ? assistantBlocks(message) : toolResultBlocks(message);
    return [text(`<${tag}>`), ...body, text(`</${tag}>`)];
}

/**
 * Input for a new native turn. History the native session has not seen is wrapped in one checkpoint, because
 * Claude cannot be given earlier turns; the trailing user messages follow as plain input. `restarted` notes that Pi
 * interrupted a turn parked on tool calls to replace Claude Code, so Claude does not read the interruption as the user's.
 */
export function renderInput(unseen: readonly ConversationMessage[], replayHistoryCount?: number, restarted = false): ContentBlock[] {
    const end = Math.max(unseen.findLastIndex(message => message.role !== "user") + 1, replayHistoryCount ?? 0);
    const blocks: ContentBlock[] = [];
    if (end > 0 || replayHistoryCount !== undefined) {
        const open = replayHistoryCount === undefined ? CHECKPOINT_OPEN : REPLAY_OPEN;
        blocks.push(text(open), ...(restarted ? [text(RESTART_NOTE)] : []), ...unseen.slice(0, end).flatMap(historyBlocks), text(CHECKPOINT_CLOSE));
    }
    blocks.push(...renderPlain(unseen.slice(end) as UserMessage[]));
    return blocks;
}
