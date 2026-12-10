import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, ToolResultMessage, UserMessage, Usage } from "@earendil-works/pi-ai";
import { unsupportedImage } from "../../src/messages.js";
import type { ContinuationRecord } from "../../src/record.js";
import {
    claudeSystemPrompt, continuesCheckpoint, conversationMessages, matchesCheckpoint, messageKey, prefixHash, renderInput, renderPlain, sameConversation,
    type ConversationMessage,
} from "../../src/transcript.js";

const ZERO: Usage = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const PNG = "iVBORw0KGgo=";

const user = (content: UserMessage["content"], timestamp = 1): UserMessage => ({ role: "user", content, timestamp });
const assistant = (overrides: Partial<AssistantMessage> = {}): AssistantMessage => ({
    role: "assistant", api: "claude-agent-sdk", provider: "claude-agent", model: "sonnet", usage: ZERO,
    stopReason: "stop", timestamp: 2, responseId: "uuid-1", content: [{ type: "text", text: "Answer" }], ...overrides,
});
const toolResult = (overrides: Partial<ToolResultMessage> = {}): ToolResultMessage => ({
    role: "toolResult", toolCallId: "toolu_1", toolName: "read", content: [{ type: "text", text: "body" }],
    isError: false, timestamp: 3, ...overrides,
} as ToolResultMessage);

type Block = { type: string; text?: string; source?: unknown };
const joined = (blocks: Block[]): string => blocks.map(block => block.text ?? `[${block.type}]`).join("\n");

test("conversation excludes system messages and failed or aborted assistant replies", () => {
    const kept = [user("hi"), assistant(), toolResult()];
    const messages: Message[] = [
        { role: "system", content: "prompt", timestamp: 0 }, kept[0],
        assistant({ stopReason: "error", errorMessage: "boom" }), assistant({ stopReason: "aborted" }), kept[1],
        kept[2],
    ];
    assert.deepEqual(conversationMessages(messages), kept);
});

test("the Claude prompt replays Pi's sections and patches without the model section", () => {
    const messages: Message[] = [
        { role: "system", content: "", timestamp: 0, sections: {
            preamble: "You are Pi.", model: "<model>\nSonnet\n</model>", cwd: "<cwd>\n/work\n</cwd>",
        } },
        user("hi"),
        { role: "system", content: "Later rule.", timestamp: 1, sections: { model: "<model>\nOpus\n</model>", cwd: "<cwd>\n/other\n</cwd>" } },
    ];
    assert.equal(claudeSystemPrompt(messages), "Later rule.\n\nYou are Pi.\n\n<cwd>\n/other\n</cwd>");
    assert.equal(claudeSystemPrompt([user("hi")]), "");
});

test("message keys are stable for equivalent user content and depend on image bytes", () => {
    assert.equal(messageKey(user("hello", 1)), messageKey(user([{ type: "text", text: "hello" }], 99)));
    const image = { type: "image" as const, data: PNG, mimeType: "image/png" };
    const reordered = { mimeType: "image/png", data: PNG, type: "image" as const };
    assert.equal(messageKey(user([image])), messageKey(user([reordered])));
    assert.notEqual(messageKey(user([image])), messageKey(user([{ ...image, data: "AAAA" }])));
});

test("tool result keys depend on id, error flag, and content", () => {
    const base = messageKey(toolResult());
    assert.equal(messageKey(toolResult({ timestamp: 50 })), base);
    assert.notEqual(messageKey(toolResult({ toolCallId: "toolu_2" })), base);
    assert.notEqual(messageKey(toolResult({ isError: true })), base);
    assert.notEqual(messageKey(toolResult({ content: [{ type: "text", text: "other" }] })), base);
});

test("assistant keys identify provider, timestamp, and response id", () => {
    assert.equal(messageKey(assistant()), "a:claude-agent:2:uuid-1");
    assert.equal(messageKey(assistant({ responseId: undefined, provider: "openai", timestamp: 7 })), "a:openai:7:");
});

test("prefix hashes cover exactly the counted prefix", () => {
    const messages = [user("one"), assistant(), user("two")];
    assert.equal(prefixHash(messages, 0), "");
    const two = prefixHash(messages, 2);
    assert.match(two, /^[0-9a-f]{64}$/);
    assert.equal(prefixHash([...messages.slice(0, 2), user("changed later")], 2), two);
    assert.notEqual(prefixHash([user("changed"), ...messages.slice(1)], 2), two);
    assert.notEqual(prefixHash(messages, 3), two);
    assert.notEqual(prefixHash([messages[1], messages[0]], 2), two);
});

test("plain rendering keeps text and supported images and skips empty text", () => {
    assert.deepEqual(renderPlain([user("hello"), user([
        { type: "text", text: "" }, { type: "text", text: "see 🖼️" },
        { type: "image", data: PNG, mimeType: "image/png" },
    ])]), [
        { type: "text", text: "hello" },
        { type: "text", text: "see 🖼️" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
    ]);
    for (const mimeType of ["image/jpeg", "image/gif", "image/webp"]) {
        assert.equal(renderPlain([user([{ type: "image", data: PNG, mimeType }])]).length, 1);
    }
});

test("plain rendering rejects unsupported image types", () => {
    assert.throws(() => renderPlain([user([{ type: "image", data: PNG, mimeType: "image/bmp" }])]),
        { message: unsupportedImage("image/bmp") });
});

test("new user-only input is sent without a history checkpoint", () => {
    const unseen = [user("first"), user("second")];
    assert.deepEqual(renderInput(unseen), [{ type: "text", text: "first" }, { type: "text", text: "second" }]);
});

test("unseen history is wrapped in one checkpoint before the trailing user input", () => {
    const unseen = [
        user("earlier question"),
        assistant({ content: [
            { type: "thinking", thinking: "private reasoning" },
            { type: "text", text: "Let me read it." },
            { type: "toolCall", id: "toolu_1", name: "read", arguments: { path: "a.txt" } },
        ] }),
        toolResult({ content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }] }),
        user("follow-up"),
    ];
    const blocks = renderInput(unseen) as Block[];
    const text = joined(blocks);
    assert.match(blocks[0].text ?? "", /^<conversation-checkpoint>\nThe following is conversation history from Pi/);
    assert.equal(blocks.at(-1)?.text, "follow-up");
    assert.equal(blocks.at(-2)?.text, "</conversation-checkpoint>");
    const callPayload = { id: "toolu_1", name: "read", input: { path: "a.txt" } };
    const resultPayload = { id: "toolu_1", name: "read", isError: false, output: "line 1\nline 2" };
    const order = [
        "<user>", "earlier question", "<assistant>", "Let me read it.",
        `<tool-call>\n${JSON.stringify(callPayload)}\n</tool-call>`, "<tool>",
        `<tool-result>\n${JSON.stringify(resultPayload)}\n</tool-result>`, "</conversation-checkpoint>", "follow-up",
    ];
    let cursor = 0;
    for (const part of order) {
        const index = text.indexOf(part, cursor);
        assert.ok(index >= cursor, `expected ${JSON.stringify(part)} in order`);
        cursor = index + part.length;
    }
    assert.doesNotMatch(text, /private reasoning/);
});

test("replay marks a summary and retained user-only history before the pending input", () => {
    const blocks = renderInput([user("Previous summary"), user("Retained request"), user("Continue")], 2) as Block[];
    assert.match(blocks[0].text ?? "", /^<conversation-checkpoint>\nThe following is prior Pi conversation\./);
    assert.match(joined(blocks), /<user>[\s\S]*Previous summary[\s\S]*<user>[\s\S]*Retained request/);
    assert.deepEqual(blocks.slice(-2), [{ type: "text", text: "</conversation-checkpoint>" }, { type: "text", text: "Continue" }]);
    assert.equal((renderInput([user("Summary only")], 1) as Block[]).at(-1)?.text, "</conversation-checkpoint>");
});

test("checkpoint matching rejects shortened or edited prefixes", () => {
    const seen = [user("known"), assistant()];
    const checkpoint = { count: 2, hash: prefixHash(seen, 2) };
    assert.equal(matchesCheckpoint([...seen, user("new")], checkpoint), true);
    assert.equal(matchesCheckpoint(seen.slice(0, 1), checkpoint), false);
    assert.equal(matchesCheckpoint([user("edited"), seen[1]], checkpoint), false);
});

test("an edited prefix or an unrecorded own reply no longer continues the native checkpoint", () => {
    const checkpoint = (messages: ConversationMessage[]) => ({ count: messages.length, hash: prefixHash(messages, messages.length) });
    const record = (seen: ConversationMessage[], good: ConversationMessage[], failed: boolean): ContinuationRecord => ({
        version: 1, piSessionId: "pi-session", revision: 1, claudeSessionId: "native-session", accountKey: "a".repeat(64),
        seen: checkpoint(seen), good: { ...checkpoint(good), claudeMessageId: "native-msg" }, failed,
    });
    const seen = [user("known"), assistant()];
    const current = record(seen, seen, false);
    assert.equal(continuesCheckpoint([...seen, user("[harness] round 1"), user("new")], current), true);
    assert.equal(continuesCheckpoint([user("edited"), seen[1], user("new")], current), false);
    assert.equal(continuesCheckpoint(seen.slice(0, 1), current), false);
    assert.equal(continuesCheckpoint([...seen, user("new"), assistant({ timestamp: 5, responseId: "uuid-2" })], current), false);
    assert.equal(continuesCheckpoint([...seen, assistant({ provider: "openai", timestamp: 5 })], current), true);
    const failed = record([...seen, user("failed request")], seen, true);
    assert.equal(continuesCheckpoint([...seen, user("failed request"), user("retry")], failed), true);
    assert.equal(continuesCheckpoint([...seen, assistant({ timestamp: 5, responseId: "uuid-2" }), user("retry")], failed), true);
    assert.equal(continuesCheckpoint([user("edited"), seen[1], user("retry")], failed), false);
});

test("replay comparison checks visible content and fields omitted by v1 keys", () => {
    const call = { type: "toolCall" as const, id: "toolu_1", name: "read", arguments: { path: "a.txt" } };
    const reply = assistant({ content: [{ type: "text", text: "Answer" }, call] });
    const kept = [user("input"), reply, toolResult()];
    assert.equal(sameConversation(kept, structuredClone(kept)), true);
    assert.equal(sameConversation(kept, kept.slice(0, 2)), false);
    assert.equal(sameConversation(kept, [kept[2], reply, kept[0]]), false);
    assert.equal(sameConversation(kept, [kept[0], reply, toolResult({ toolName: "different" })]), false);
    for (const overrides of [
        { stopReason: "length" as const, content: reply.content },
        { content: [{ type: "text" as const, text: "Edited" }, call] },
        { content: [reply.content[0], { ...call, arguments: { path: "b.txt" } }] },
    ]) assert.equal(sameConversation(kept, [kept[0], assistant(overrides), kept[2]]), false);
});

test("tool result images in unseen history are forwarded as image blocks", () => {
    const blocks = renderInput([
        assistant({ content: [{ type: "toolCall", id: "toolu_1", name: "read", arguments: {} }] }),
        toolResult({ content: [{ type: "image", data: PNG, mimeType: "image/png" }] }),
        user("describe it"),
    ]) as Block[];
    assert.deepEqual(blocks.filter(block => block.type === "image"),
        [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]);
});
