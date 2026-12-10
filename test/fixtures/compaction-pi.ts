import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { contentText, type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import {
    createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
    type AgentSession, type AgentSessionEvent, type CustomEntry, type ExtensionFactory, type SessionBeforeCompactEvent,
    type SessionCompactFailedEvent, type SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { STATE_ENTRY_TYPE } from "../../src/constants.js";
import { registerClaudeAgent } from "../../src/extension.js";
import { FakeClaude, type FakeProcess, type FakeTurn } from "./fake-claude.js";
import { PiHost, SONNET } from "./pi-host.js";

export const SUMMARY = "Deployment target: staging-eu.";
export const OLD = `Set the deployment target to staging-eu. ${"Older deployment notes. ".repeat(60)}`;
export const RECENT = "Verify the recent tests.";
export const FOCUS = "Focus on the deployment target";
export const SUMMARY_USAGE = { input_tokens: 47, output_tokens: 13 };
export const STANDALONE_MESSAGE = "Claude Agent serves the active Pi chat and its Pi compaction. "
    + "Standalone model calls (session naming, branch and bug-report summaries, cache warming, model calls from tools) "
    + "are not supported.";

export async function summarize(turn: FakeTurn, text = SUMMARY): Promise<void> {
    await turn.reply(text, { usage: SUMMARY_USAGE });
}

export function userText(child: FakeProcess, index = 0): string {
    return contentText(child.userMessages[index]?.message.content as Parameters<typeof contentText>[0]);
}

export function assertInOrder(text: string, parts: string[]): void {
    let offset = 0;
    for (const part of parts) {
        const index = text.indexOf(part, offset);
        assert.ok(index >= offset, `Missing ${JSON.stringify(part)} after offset ${offset}: ${text}`);
        offset = index + part.length;
    }
}

export async function startCompactionPi(t: TestContext, options: {
    settings?: Parameters<typeof SettingsManager.inMemory>[0];
    model?: Model<Api>;
    tools?: string[];
    extension?: ExtensionFactory;
    provider?: Provider;
} = {}) {
    PiHost.newProcess();
    const root = await mkdtemp(join(tmpdir(), "pi-claude-compaction-"));
    const cwd = join(root, "project");
    const agentDir = join(root, "agent");
    const sessionDir = join(root, "sessions");
    const claudeConfigDir = join(root, "claude");
    await Promise.all([mkdir(cwd), mkdir(agentDir), mkdir(sessionDir), mkdir(claudeConfigDir)]);
    const fake = new FakeClaude();
    const fakeEnv = fake.io().env();
    const io = fake.io({ env: () => ({ ...fakeEnv, HOME: root, CLAUDE_CONFIG_DIR: claudeConfigDir }) });
    fake.onTurn = async turn => {
        if (turn.process.persist) await turn.reply("Chat reply.");
        else await summarize(turn);
    };
    const events: AgentSessionEvent[] = [];
    const preparations: SessionBeforeCompactEvent[] = [];
    const failures: SessionCompactFailedEvent[] = [];
    const starts: string[] = [];
    const settingsManager = SettingsManager.inMemory({
        cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 8 },
        ...options.settings,
    });
    let session: AgentSession | undefined;
    const close = async () => {
        const current = session;
        session = undefined;
        if (!current) return;
        await current.abort();
        await current.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        current.dispose();
    };
    t.after(async () => {
        try { await close(); }
        finally { await rm(root, { recursive: true, force: true }); }
    });
    const open = async (sessionManager: SessionManager, reason: "startup" | "resume") => {
        const modelRuntime = await ModelRuntime.create({
            authPath: join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
        });
        const resourceLoader = new DefaultResourceLoader({
            cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
            systemPrompt: "Offline compaction fixture.",
            extensionFactories: [
                pi => registerClaudeAgent(pi, io),
                pi => {
                    if (options.provider) pi.registerProvider(options.provider);
                    pi.on("session_start", event => { starts.push(event.reason); });
                    pi.on("session_before_compact", event => { preparations.push(event); });
                    pi.on("session_compact_failed", event => { failures.push(event); });
                },
                ...(options.extension ? [options.extension] : []),
            ],
        });
        await resourceLoader.reload();
        ({ session } = await createAgentSession({
            cwd, agentDir, modelRuntime, model: options.model ?? SONNET, tools: options.tools ?? [],
            resourceLoader, sessionManager, settingsManager, sessionStartEvent: { type: "session_start", reason },
        }));
        session.subscribe(event => { events.push(event); });
        await session.bindExtensions({});
    };
    await open(SessionManager.create(cwd, sessionDir), "startup");
    return {
        fake, cwd, events, preparations, failures, starts,
        get session() { assert.ok(session); return session; },
        get manager() { return this.session.sessionManager; },
        get saves() { return this.manager.getEntries().filter(entry => entry.type === "compaction"); },
        get records() {
            return this.manager.getEntries().filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE);
        },
        get messages(): SessionMessageEntry[] { return this.manager.getEntries().filter(entry => entry.type === "message"); },
        get summaries() { return fake.processes.filter(child => !child.persist && child.userMessages.length > 0); },
        get ends() { return events.filter(event => event.type === "compaction_end"); },
        async prompt(prompt: string) {
            const result = await this.session.prompt(prompt);
            await this.session.waitForIdle();
            return result;
        },
        async seed() {
            await this.prompt(OLD);
            await this.prompt(RECENT);
        },
        async restart(sessionFile?: string) {
            const path = sessionFile ?? this.manager.getSessionFile();
            assert.ok(path);
            await close();
            PiHost.newProcess();
            await open(SessionManager.open(path), "resume");
        },
    };
}

export type CompactionPi = Awaited<ReturnType<typeof startCompactionPi>>;
