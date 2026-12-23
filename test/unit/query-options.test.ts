import assert from "node:assert/strict";
import test from "node:test";
import type { McpSdkServerConfigWithInstance, Options } from "@anthropic-ai/claude-agent-sdk";
import { ChildLauncher } from "../../src/io.ts";
import { baseOptions, oneShotOptions, sessionOptions } from "../../src/query-options.ts";
import { EXECUTABLE, FakeClaude } from "../fixtures/fake-claude.ts";

const fake = new FakeClaude();
const env = { PATH: "/usr/bin" };
const launch = new ChildLauncher(fake.io().spawn).launch;

function session(overrides: Partial<Parameters<typeof sessionOptions>[0]> = {}): Options {
    return sessionOptions({
        base: baseOptions(EXECUTABLE, env, launch), cwd: "/work/project", model: "sonnet", effort: "high",
        thinking: "adaptive", systemPrompt: "Pi prompt", hooks: { PreToolUse: [] }, toolServer: undefined,
        start: { sessionId: "11111111-1111-4111-8111-111111111111" }, ...overrides,
    });
}

test("base options disable Claude Code settings, skills, built-in tools, hooks, and external MCP", () => {
    const { spawnClaudeCodeProcess, ...options } = baseOptions(EXECUTABLE, env, launch);
    assert.equal(spawnClaudeCodeProcess, launch, "Pi owns every Claude Code launch");
    assert.deepEqual(options, {
        pathToClaudeCodeExecutable: EXECUTABLE, env, settingSources: [],
        settingsDelivery: "initialize",
        settings: { disableAllHooks: true }, strictMcpConfig: true, skills: [], tools: [], permissionMode: "dontAsk",
        allowedTools: ["mcp__pi__*"], verbatimPrompts: true,
    });
});

test("session options carry Pi's full custom prompt without a Claude Code preset or snapshot", () => {
    const options = session();
    assert.deepEqual(options.systemPrompt, { type: "custom", prompt: "Pi prompt", snapshot: false });
    assert.equal(options.persistSession, true);
    assert.equal(options.includePartialMessages, true);
    assert.equal(options.cwd, "/work/project");
    assert.equal(options.model, "sonnet");
    assert.equal(options.effort, "high");
    assert.deepEqual(options.thinking, { type: "adaptive", display: "summarized" });
    assert.equal(options.sessionId, "11111111-1111-4111-8111-111111111111");
    assert.deepEqual(options.mcpServers, {});
    assert.deepEqual(options.settingSources, []);
});

test("session options omit effort when Pi selects none and disable thinking for effort-less models", () => {
    const options = session({ effort: undefined, thinking: "disabled" });
    assert.equal("effort" in options, false);
    assert.deepEqual(options.thinking, { type: "disabled" });
});

test("session options register only the private Pi tool server and the requested resume point", () => {
    const toolServer = { type: "sdk", name: "pi", instance: {} } as unknown as McpSdkServerConfigWithInstance;
    const options = session({ toolServer, start: { resume: "claude-session", resumeSessionAt: "assistant-uuid" } });
    assert.deepEqual(options.mcpServers, { pi: toolServer });
    assert.equal(options.resume, "claude-session");
    assert.equal(options.resumeSessionAt, "assistant-uuid");
    assert.equal(options.sessionId, undefined);
});

test("one-shot options isolate one non-persisted turn with the selected model and no tools", () => {
    const options = oneShotOptions({
        base: baseOptions(EXECUTABLE, env, launch), cwd: "/work/project", model: "opus", effort: "high",
        thinking: "adaptive", systemPrompt: "Pi summary system prompt",
    });
    assert.equal(options.pathToClaudeCodeExecutable, EXECUTABLE);
    assert.deepEqual(options.env, env);
    assert.equal(options.spawnClaudeCodeProcess, launch);
    assert.equal(options.cwd, "/work/project");
    assert.equal(options.model, "opus");
    assert.equal(options.effort, "high");
    assert.deepEqual(options.thinking, { type: "adaptive", display: "summarized" });
    assert.deepEqual(options.systemPrompt, { type: "custom", prompt: "Pi summary system prompt", snapshot: false });
    assert.equal(options.includePartialMessages, true);
    assert.equal(options.persistSession, false);
    assert.equal(options.maxTurns, 1);
    assert.equal(options.promptSuggestions, false);
    assert.equal(options.agentProgressSummaries, false);
    assert.deepEqual(options.tools, []);
    assert.deepEqual(options.allowedTools, []);
    assert.deepEqual(options.mcpServers, {});
    assert.deepEqual(options.settingSources, []);
    assert.deepEqual(options.settings, { disableAllHooks: true });
    assert.equal(options.strictMcpConfig, true);
    assert.deepEqual(options.skills, []);
    assert.equal(options.permissionMode, "dontAsk");
    assert.equal(options.verbatimPrompts, true);
    for (const key of ["hooks", "sessionId", "resume", "resumeSessionAt", "forkSession"]) assert.equal(key in options, false, key);
});
