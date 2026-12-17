import assert from "node:assert/strict";
import test from "node:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { namingConversation, namingTranscript, normalizeName } from "../../src/session-name.js";

function message(role: string, content: unknown): SessionEntry {
    return { type: "message", id: role, parentId: null, timestamp: "", message: { role, content } } as unknown as SessionEntry;
}

test("the naming conversation is the first user text and the assistant text before the next user message", () => {
    const branch = [
        { type: "model_change", id: "m", parentId: null, timestamp: "" } as unknown as SessionEntry,
        message("user", [{ type: "image", data: "", mimeType: "image/png" }]),
        message("assistant", "ignored before user text"),
        message("user", [{ type: "text", text: "  Fix the build  " }]),
        message("assistant", [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "Looking." }]),
        message("toolResult", [{ type: "text", text: "tool output" }]),
        message("assistant", [{ type: "toolCall", id: "c", name: "read", arguments: {} }, { type: "text", text: "Fixed." }]),
        message("user", "second request"),
        message("assistant", "later reply"),
    ];
    assert.deepEqual(namingConversation(branch), { userText: "Fix the build", assistantText: "Looking.\nFixed." });
    assert.deepEqual(namingConversation([]), { userText: "", assistantText: "" });
});

test("the transcript keeps both ends of long texts within its budget", () => {
    const user = `START${"u".repeat(20_000)}END`;
    const transcript = namingTranscript({ userText: user, assistantText: "a".repeat(20_000) });
    assert.ok(transcript.length <= 12_000);
    assert.match(transcript, /^<conversation>\n<user>\nSTART/);
    assert.match(transcript, /END\n<\/user>\n<assistant>\n/);
    assert.match(transcript, /\[\.\.\.truncated\.\.\.\]/);
    assert.ok(namingTranscript({ userText: user, assistantText: "" }).indexOf("<assistant>\n\n</assistant>") > 10_000);
});

test("names become kebab-case from the reply's first line", () => {
    assert.equal(normalizeName("Fix Login Redirect"), "fix-login-redirect");
    assert.equal(normalizeName("```text\nfix-login\n```"), "fix-login");
    assert.equal(normalizeName("Session name: \"Don't Panic!\"\nextra line"), "dont-panic");
    assert.equal(normalizeName("one two three four five six seven eight"), "one-two-three-four-five-six");
    assert.equal(normalizeName(`${"a".repeat(40)} ${"b".repeat(30)}`), "a".repeat(40));
    assert.equal(normalizeName("!!!"), undefined);
    assert.equal(normalizeName(""), undefined);
});
