import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { AUTO_SESSION_NAME_SETTING, NAMING_TIMEOUT_MS } from "../../src/constants.js";
import { extraUsageBlocked, extraUsageWarning } from "../../src/messages.js";
import { NAME_SYSTEM_PROMPT } from "../../src/session-name.js";
import type { FakeTurn } from "../fixtures/fake-claude.js";
import type { Api, Model } from "@earendil-works/pi-ai";
import { captureTimers, eventually, OPUS, SONNET, startPi, type PiFixture } from "../fixtures/pi-host.js";

const NAME_USAGE = { input_tokens: 31, output_tokens: 7 };
const RESOLVED_SONNET = "claude-sonnet-4-6";

/** Starts Pi with automatic naming enabled; chat turns reply "Chat reply." and naming turns run `onName`. */
async function startNaming(t: TestContext, onName: (turn: FakeTurn) => Promise<void>): Promise<PiFixture> {
    const fixture = await startPi(t);
    fixture.host.settings = { [AUTO_SESSION_NAME_SETTING]: true };
    fixture.fake.onTurn = async turn => {
        if (turn.process.persist) await turn.reply("Chat reply.");
        else await onName(turn);
    };
    return fixture;
}

/** Sends one chat turn and saves both messages on the branch, as Pi's agent loop does. */
async function askSaved({ host, chat }: PiFixture, text: string): Promise<void> {
    chat.user(text);
    host.sessionManager.appendMessage(chat.messages.at(-1)!);
    await chat.send();
    host.sessionManager.appendMessage(chat.messages.at(-1)!);
}

function settle({ host }: PiFixture, model: Model<Api> = SONNET): Promise<unknown[]> {
    return host.emit("agent_settled", { aborted: false }, model);
}

function namingProcesses({ fake }: PiFixture) {
    return fake.processes.filter(child => !child.persist);
}

test("automatic naming is off unless the setting is true", async (t) => {
    for (const value of [undefined, false, "true", 1]) {
        const fixture = await startNaming(t, turn => turn.reply("never-used").then(() => undefined));
        fixture.host.settings = value === undefined ? {} : { [AUTO_SESSION_NAME_SETTING]: value };
        await askSaved(fixture, "Fix the login redirect");
        await settle(fixture);
        assert.equal(namingProcesses(fixture).length, 0, String(value));
        assert.equal(fixture.host.sessionName, undefined);
        assert.deepEqual(fixture.host.usage, []);
        await fixture.host.shutdown();
    }
});

test("a settled Claude Agent chat is named by a tool-free, non-persisted request", async (t) => {
    const fixture = await startNaming(t, async turn => {
        await turn.reply("Session name: Fix Login Redirect Loop.", { usage: NAME_USAGE, model: RESOLVED_SONNET });
    });
    const { fake, host } = fixture;
    await askSaved(fixture, "Fix the login redirect");
    await settle(fixture);
    assert.equal(host.sessionName, "fix-login-redirect-loop");
    const [child] = namingProcesses(fixture);
    assert.ok(child);
    assert.equal(child.systemPrompt, NAME_SYSTEM_PROMPT);
    assert.equal(child.model, "sonnet");
    assert.equal(child.listedTools.length, 0);
    assert.deepEqual(child.initialize?.sdkMcpServers ?? [], []);
    const prompt = child.turns[0].text;
    assert.match(prompt, /<user>\nFix the login redirect\n<\/user>/);
    assert.match(prompt, /<assistant>\nChat reply.\n<\/assistant>/);
    assert.equal(fake.sessionProcesses.length, 1);
    assert.equal(fake.sessionProcesses[0].userMessages.length, 1);
    assert.deepEqual(host.usage.map(record => ({ kind: record.kind, provider: record.provider, model: record.model, total: record.usage.totalTokens })), [
        { kind: "session_name", provider: "claude-agent", model: RESOLVED_SONNET, total: 38 },
    ]);
    await eventually(() => child.exited);

    await askSaved(fixture, "Now add a test");
    await settle(fixture);
    assert.equal(namingProcesses(fixture).length, 1);
    assert.deepEqual(host.warnings, []);
});

test("naming uses the model's lowest effort", async (t) => {
    const fixture = await startNaming(t, async turn => {
        await turn.reply("tune-effort");
    });
    fixture.chat.model = OPUS;
    await askSaved(fixture, "Tune effort");
    await settle(fixture, OPUS);
    const [child] = namingProcesses(fixture);
    const args = child.options.args.join(" ");
    assert.match(args, /--effort[= ]low\b/);
    assert.equal(fixture.host.sessionName, "tune-effort");
});

test("naming skips other providers, named sessions, and branches without user text", async (t) => {
    const fixture = await startNaming(t, async turn => {
        await turn.reply("unused-name");
    });
    await settle(fixture);
    await askSaved(fixture, "Plan the migration");
    await settle(fixture, { ...SONNET, provider: "anthropic", api: "anthropic-messages" } as Model<Api>);
    fixture.host.sessionName = "chosen";
    await settle(fixture);
    assert.equal(namingProcesses(fixture).length, 0);
    assert.equal(fixture.host.sessionName, "chosen");
});

test("a failed naming request warns once per message and stops after two attempts", async (t) => {
    const fixture = await startNaming(t, async turn => {
        await turn.callTool("read", { path: "x" });
    });
    await askSaved(fixture, "Investigate the crash");
    for (let index = 0; index < 3; index++) await settle(fixture);
    assert.equal(namingProcesses(fixture).length, 2);
    assert.equal(fixture.host.sessionName, undefined);
    assert.deepEqual(fixture.host.warnings, ["Could not name session: Claude Agent session name attempted to call a tool."]);
});

test("an empty or symbol-only reply is rejected as an invalid name", async (t) => {
    const fixture = await startNaming(t, async turn => {
        await turn.reply("```\n!!!\n```");
    });
    await askSaved(fixture, "Investigate the crash");
    await settle(fixture);
    assert.equal(fixture.host.sessionName, undefined);
    assert.deepEqual(fixture.host.warnings, ["Could not name session: model returned an invalid name"]);
});

test("a capped naming reply warns that the token limit is exhausted and records its usage", async (t) => {
    const fixture = await startNaming(t, async turn => {
        await turn.reply("fix-login", { stopReason: "max_tokens", usage: NAME_USAGE });
    });
    await askSaved(fixture, "Fix the login redirect");
    await settle(fixture);
    assert.equal(fixture.host.sessionName, undefined);
    assert.deepEqual(fixture.host.warnings, ["Could not name session: naming token limit exhausted"]);
    assert.deepEqual(fixture.host.usage.map(record => record.usage.totalTokens), [38]);
});

test("a naming request that exceeds the deadline is stopped and reported", async (t) => {
    const fixture = await startNaming(t, turn => turn.untilAborted());
    await askSaved(fixture, "Investigate the crash");
    const timers = captureTimers(t, NAMING_TIMEOUT_MS);
    const settled = settle(fixture);
    await eventually(() => namingProcesses(fixture)[0]?.turns.length === 1);
    timers.fire();
    await settled;
    assert.equal(fixture.host.sessionName, undefined);
    assert.deepEqual(fixture.host.warnings, ["Could not name session: naming request timed out"]);
    await eventually(() => namingProcesses(fixture).every(child => child.exited));
});

test("session shutdown aborts naming without a name or warning", async (t) => {
    const fixture = await startNaming(t, turn => turn.untilAborted());
    await askSaved(fixture, "Investigate the crash");
    const settled = settle(fixture);
    await eventually(() => namingProcesses(fixture)[0]?.turns.length === 1);
    await fixture.host.shutdown();
    await settled;
    assert.equal(fixture.host.sessionName, undefined);
    assert.deepEqual(fixture.host.warnings, []);
    await eventually(() => fixture.fake.running.length === 0);
});

test("extra usage during naming stops it and blocks the account", async (t) => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const fixture = await startNaming(t, async turn => {
        turn.emit({ type: "rate_limit_event", rate_limit_info: {
            status: "allowed", rateLimitType: "five_hour", resetsAt, isUsingOverage: true,
        } });
        await turn.untilAborted();
    });
    await askSaved(fixture, "Investigate the crash");
    await settle(fixture);
    assert.equal(fixture.host.sessionName, undefined);
    assert.equal(fixture.host.warnings[0], extraUsageWarning());
    assert.match(fixture.host.warnings[1] ?? "", /^Could not name session: Claude Agent stopped this session naming:/);
    const next = await fixture.chat.ask("again");
    assert.equal(next.message.errorMessage, extraUsageBlocked(resetsAt));
});
