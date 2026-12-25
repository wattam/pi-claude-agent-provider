import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { EffortLevel, SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";
import {
    createAssistantMessageEventStream, type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type Tool, type ToolResultMessage,
    type UserMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { deadline } from "./async.ts";
import { startClaudeSession, type ClaudeSession } from "./claude-session.ts";
import { IDLE_STOP_MS, INTERRUPT_TIMEOUT_MS, STARTUP_TIMEOUT_MS, TOOL_SERVER_NAME } from "./constants.ts";
import {
    awaitsToolResults, currentConversation, hasDescendantCompaction, hasHistoryTransition, isBranchUnchangedSinceRecord, proveHistory,
} from "./continuation-history.ts";
import { ClaudeStreamConverter } from "./converter.ts";
import { ExtraUsageTracker, type ExtraUsageGuard } from "./extra-usage.ts";
import { ChildLauncher, childEnv, type ClaudeIO } from "./io.ts";
import { readLoginIdentity, type LoginIdentity } from "./login.ts";
import {
    ABORTED, ACCOUNT_CHANGED, BRIDGE_FAILED, FORKED, HANDOFF, HISTORY_CHANGED, INVALID_PAYLOAD, INVALID_STATE, NOT_INSTALLED, STANDALONE,
    STARTUP_TIMEOUT, TOOLS_NOT_REFRESHED, TRANSCRIPT_LOST, TRANSCRIPT_MISSING, extraUsageBlocked, extraUsageStopped, extraUsageWarning,
    oneShotIncomplete, unsupportedRoute, type OneShotTask,
} from "./messages.ts";
import { checkOneShotTools, readOneShot } from "./one-shot.ts";
import { baseOptions, oneShotOptions, sessionOptions } from "./query-options.ts";
import { readRecord, type Checkpoint, type ContinuationRecord } from "./record.ts";
import { loadSdk, loadToolServer } from "./sdk.ts";
import { PiStreamWriter } from "./stream-writer.ts";
import { piToolName } from "./tools/names.ts";
import { createPendingTools, type PendingTools } from "./tools/pending.ts";
import { toCallToolResult } from "./tools/results.ts";
import type { ToolServer } from "./tools/server.ts";
import {
    continuesCheckpoint, editedReplayBoundary, extendCheckpoint, matchContinuation, matchesCheckpoint, renderInput, renderPlain, sameConversation,
    type ContentBlock, type ContinuationPlan, type ConversationMessage,
} from "./transcript.ts";
import { errorMessage, isObject } from "./values.ts";
import { startupError, versionError } from "./version.ts";

export interface TurnRequest {
    model: Model<Api>;
    effort: EffortLevel | undefined;
    thinking: "adaptive" | "disabled";
    systemPrompt: string;
    tools: Tool[];
    conversation: ConversationMessage[];
    signal?: AbortSignal;
    onPayload?: SimpleStreamOptions["onPayload"];
    onProviderStreamEvent?: SimpleStreamOptions["onProviderStreamEvent"];
}

/** A single prompt for a tool-free Claude Code process that saves no transcript. */
export type OneShotRequest = Pick<TurnRequest, "model" | "effort" | "thinking" | "systemPrompt"> & {
    prompt: UserMessage;
};

export type SummaryRequest = OneShotRequest & {
    signal: AbortSignal;
    leafId: string;
    isCurrent(): boolean;
};

export type NameRequest = OneShotRequest & {
    signal: AbortSignal;
};

export interface RuntimeDeps {
    io: ClaudeIO;
    guard: ExtraUsageGuard;
    lostTranscripts: Set<string>;
    piSessionId: string;
    cwd: string;
    sessionManager: ExtensionContext["sessionManager"];
    getBlockImages(): boolean;
    /** The raw prompt-cache TTL setting; `childEnv` validates it. */
    getPromptCacheTtl(): unknown;
    writeRecord(record: ContinuationRecord): void;
    warn(message: string): void;
}

/** The request body exposed to `before_provider_request` handlers through `onPayload`. */
interface TurnPayload {
    model: string;
    effort: EffortLevel | undefined;
    input: ContentBlock[];
    toolResults: { toolCallId: string; result: CallToolResult }[];
}

interface GuardedSession {
    session: ClaudeSession;
    accountKey: string;
    rateLimits: ExtraUsageTracker;
    extraUsageStop?: Promise<void>;
    onExtraUsage?: () => void;
    stopForExtraUsage?: () => Promise<void>;
}

interface Live extends GuardedSession {
    pending: PendingTools;
    /** The `pi` MCP server; absent when the process started without tools. */
    toolServer?: ToolServer;
    launchKey: string;
    model: string;
    effort?: EffortLevel;
    /** Pi tool-call ids of a turn parked at a Pi tool boundary. */
    waiting?: string[];
    requestLeafId?: string | null;
}

type GoodCheckpoint = ContinuationRecord["good"];
type RecordState = ReturnType<typeof readRecord>;
type RequestLogin = { executable: string; env: Record<string, string>; identity: LoginIdentity };

interface PreparedTurn {
    live: Live;
    plan: ContinuationPlan;
    login: RequestLogin;
    state: RecordState;
    requestLeafId: string | null;
    raw: ConversationMessage[];
}

const EMPTY: Checkpoint = { count: 0, hash: "" };

function checkpoint(messages: readonly ConversationMessage[]): Required<Checkpoint> {
    return extendCheckpoint({ count: 0, hash: "", contentHash: "" }, messages);
}

function editedPlan(record: ContinuationRecord, conversation: readonly ConversationMessage[], projected: readonly ConversationMessage[]): ContinuationPlan {
    return { record, good: EMPTY, unseen: [...conversation], rollback: false, editedReplayCount: editedReplayBoundary(conversation, projected) };
}

function continuesNativeConversation(conversation: readonly ConversationMessage[], projected: readonly ConversationMessage[], record: ContinuationRecord): boolean {
    if (!continuesCheckpoint(conversation, record)) return false;
    const base = record.failed ? record.good : record.seen;
    // Old records lack content hashes. Check the prefix against Pi when it still matches the legacy checkpoint.
    return base.contentHash !== undefined || !matchesCheckpoint(projected, base)
        || sameConversation(conversation.slice(0, base.count), projected.slice(0, base.count));
}

/** A replacement payload must keep the original's form: content blocks and results for the same tool calls. */
function isPayloadLike(value: unknown, original: TurnPayload): value is TurnPayload {
    if (!isObject(value) || !Array.isArray(value.input) || !Array.isArray(value.toolResults)) return false;
    if (!value.input.every(block => isObject(block) && typeof block.type === "string")) return false;
    const results: unknown[] = value.toolResults;
    return results.length === original.toolResults.length && results.every((entry, index) =>
        isObject(entry) && entry.toolCallId === original.toolResults[index].toolCallId
        && isObject(entry.result) && Array.isArray(entry.result.content));
}

/**
 * Owns the Claude Code process of one Pi session. Requests run one at a time; a turn that stops at a Pi tool
 * boundary stays parked until the next request delivers Pi's results or the agent settles.
 */
export class SessionRuntime {
    private readonly deps: RuntimeDeps;
    private live: Live | undefined;
    /** Parked tool calls interrupted to replace the Claude Code process; their results arrive in the next checkpoint. */
    private restartedToolCalls: readonly string[] = [];
    private queue: Promise<void> = Promise.resolve();
    private idle: ReturnType<typeof setTimeout> | undefined;
    private closed = false;
    private readonly shutdownController = new AbortController();
    private shutdownDone: Promise<void> | undefined;

    constructor(deps: RuntimeDeps) {
        this.deps = deps;
    }

    run(request: TurnRequest, writer: PiStreamWriter): Promise<void> {
        return this.runSerialized(() => this.turn(request, writer));
    }

    /** True while Pi runs the chat's tools. A request now comes from a tool, not from Pi's agent loop. */
    awaitsToolResults(): boolean {
        return awaitsToolResults(this.deps.sessionManager);
    }

    runSummary(request: SummaryRequest, writer: PiStreamWriter): Promise<void> {
        return this.runSerialized(async () => {
            try {
                await this.summarize(request, writer);
            } catch (error) {
                if (request.signal.aborted) writer.fail("aborted", ABORTED);
                else writer.fail("error", errorMessage(error));
            }
        });
    }

    /**
     * Asks the model for a session name in its own process, outside the chat queue, so the next chat turn does not wait.
     * Never rejects: a capped reply ends with `stopReason` "length"; failures and aborts end with "error" or "aborted".
     */
    async name(request: NameRequest): Promise<AssistantMessage> {
        const writer = new PiStreamWriter(request.model, createAssistantMessageEventStream(), request.effort);
        try {
            await this.nameSession(request, writer);
        } catch (error) {
            if (request.signal.aborted || this.closed) writer.fail("aborted", ABORTED);
            else writer.fail("error", errorMessage(error));
        }
        return writer.output;
    }

    private runSerialized(work: () => Promise<void>): Promise<void> {
        return this.exclusive(async () => {
            this.clearIdle();
            try {
                await work();
            } finally {
                if (this.live && !this.live.waiting) this.armIdle();
            }
        });
    }

    /** Retires a superseded chat or interrupts a parked turn whose results Pi did not deliver. */
    settle(): Promise<void> {
        return this.exclusive(async () => {
            this.restartedToolCalls = [];
            if (!this.live) return;
            await this.retireSupersededTurn();
            if (this.live) this.armIdle();
        });
    }

    shutdown(): Promise<void> {
        this.shutdownController.abort(new Error("Claude Agent session was shut down."));
        this.closed = true;
        this.clearIdle();
        this.shutdownDone ??= this.exclusive(async () => {
            await this.retireSupersededTurn();
            await this.stopLive();
        });
        return this.shutdownDone;
    }

    private exclusive<T>(work: () => Promise<T>): Promise<T> {
        const result = this.queue.then(work);
        this.queue = result.then(() => undefined, () => undefined);
        return result;
    }

    private clearIdle(): void {
        if (this.idle !== undefined) clearTimeout(this.idle);
        this.idle = undefined;
    }

    private armIdle(): void {
        this.clearIdle();
        if (this.closed) return;
        this.idle = setTimeout(() => {
            this.idle = undefined;
            void this.exclusive(() => this.stopLive()).catch(() => undefined);
        }, IDLE_STOP_MS);
        this.idle.unref();
    }

    private async stopLive(discardQueued = false): Promise<void> {
        const live = this.live;
        if (!live) return;
        this.live = undefined;
        try {
            await live.session.stop(discardQueued || this.isSuperseded(live) ? { discardQueued: true } : undefined);
        } catch {
            // The process is already closed or unresponsive; dropping it is all that is left to do.
        } finally {
            live.pending.clear();
        }
    }

    private isSuperseded(live: Live): boolean {
        return live.requestLeafId !== undefined && hasDescendantCompaction(this.deps.sessionManager, live.requestLeafId);
    }

    private async retireSupersededTurn(): Promise<void> {
        const live = this.live;
        if (!live) return;
        if (this.isSuperseded(live)) {
            await this.stopLive(true);
        } else {
            await this.releaseWaiting(live);
        }
    }

    /** Interrupt-and-drain a parked turn before cancelling its waiting tool calls. */
    private async releaseWaiting(live: Live): Promise<void> {
        if (live.waiting) await this.drainTurn(live);
    }

    /** Interrupt-and-drain the running turn, then cancel its tool calls so no waiting call starts another model call. */
    private async drainTurn(live: Live): Promise<void> {
        let drained = true;
        try {
            await live.session.interrupt();
        } catch {
            // A rejected or timed-out interrupt has closed the process without draining it.
            drained = false;
        } finally {
            live.pending.clear();
            live.waiting = undefined;
        }
        if (!drained) await this.stopLive();
    }

    private fail(request: TurnRequest, writer: PiStreamWriter, message: string): void {
        if (request.signal?.aborted) writer.fail("aborted", ABORTED);
        else writer.fail("error", message);
    }

    /** Observes policy reports for the entire native turn, including parked tools and cleanup. */
    private rateLimit(state: GuardedSession, info: SDKRateLimitInfo, cleanup?: () => void): void {
        state.rateLimits.accept(info);
        const extraUsage = state.rateLimits.extraUsage;
        if (!extraUsage) return;
        this.deps.guard.record(state.accountKey, extraUsage.resetsAt);
        if (state.extraUsageStop) return;
        // Stop outside the request queue: an active read or parked tool cannot gate the billing policy.
        state.extraUsageStop = (state.stopForExtraUsage?.() ?? state.session.stop({ discardQueued: true }))
            .finally(cleanup).catch(() => undefined);
        state.onExtraUsage?.();
        this.deps.warn(extraUsageWarning());
    }

    private transcriptLost(sessionId: string): void {
        if (this.deps.lostTranscripts.has(sessionId)) return;
        this.deps.lostTranscripts.add(sessionId);
        this.deps.warn(TRANSCRIPT_LOST);
    }

    private async turn(request: TurnRequest, writer: PiStreamWriter): Promise<void> {
        let prepared: PreparedTurn;
        try {
            prepared = await this.prepare(request);
        } catch (error) {
            this.fail(request, writer, errorMessage(error));
            return;
        }
        await this.exchange(request, writer, prepared);
    }

    private async summarize(request: SummaryRequest, writer: PiStreamWriter): Promise<void> {
        const { sessionManager } = this.deps;
        const extraUsage = new AbortController();
        const signal = AbortSignal.any([request.signal, this.shutdownController.signal, extraUsage.signal]);
        const requireScope = (): void => {
            signal.throwIfAborted();
            if (this.closed || !request.isCurrent()) throw new Error(STANDALONE);
            if (sessionManager.getLeafId() !== request.leafId) throw new Error(HISTORY_CHANGED);
        };
        requireScope();
        const login = await this.readRequestLogin(signal);
        requireScope();
        const { identity } = login;
        this.requireUnblocked(identity.accountKey);
        const proof = readRecord(sessionManager);
        const record = this.requireRecord(proof, identity.accountKey);
        if (!record || !proof.entryId) throw new Error(HANDOFF);
        if (!identity.email) throw new Error(ACCOUNT_CHANGED);
        proveHistory(sessionManager, { record, entryId: proof.entryId }, this.deps.getBlockImages());
        await this.requireSourceTranscript(record, signal, true);

        const recheck = (): void => {
            requireScope();
            this.requireUnblocked(identity.accountKey);
            this.requireCurrentHistory(request.leafId, proof, identity.accountKey);
        };
        recheck();
        writer.done(await this.oneShot(request, writer, {
            task: "compaction summary",
            operation: "compaction",
            login,
            signal,
            extraUsage,
            beforeSend: async () => {
                await this.requireLoginUnchanged(login, record.accountKey, signal);
                recheck();
            },
            recheck,
        }));
    }

    private async nameSession(request: NameRequest, writer: PiStreamWriter): Promise<void> {
        const extraUsage = new AbortController();
        const signal = AbortSignal.any([request.signal, this.shutdownController.signal, extraUsage.signal]);
        signal.throwIfAborted();
        const login = await this.readRequestLogin(signal);
        const recheck = (): void => {
            signal.throwIfAborted();
            this.requireUnblocked(login.identity.accountKey);
        };
        recheck();
        writer.done(await this.oneShot(request, writer, {
            task: "session name",
            operation: "session naming",
            login,
            signal,
            extraUsage,
            beforeSend: async () => recheck(),
            recheck,
        }));
    }

    /**
     * Sends one prompt to a tool-free Claude Code process that saves no transcript and reads its single reply.
     * `beforeSend` runs once the process is ready; `recheck` runs again after the reply.
     */
    private async oneShot(request: OneShotRequest, writer: PiStreamWriter, spec: {
        task: OneShotTask;
        operation: "compaction" | "session naming";
        login: RequestLogin;
        signal: AbortSignal;
        extraUsage: AbortController;
        beforeSend(): Promise<void>;
        recheck(): void;
    }): Promise<"stop" | "length"> {
        const { io, cwd } = this.deps;
        const { task, operation, login, signal, extraUsage } = spec;
        const { executable, env, identity } = login;
        let sent = false;
        let resultSeen = false;
        let unexpectedFrame: unknown;
        const launcher = new ChildLauncher(io.spawn);
        const session = await startClaudeSession(oneShotOptions({
            base: baseOptions(executable, env, launcher.launch),
            cwd,
            model: request.model.id,
            effort: request.effort,
            thinking: request.thinking,
            systemPrompt: request.systemPrompt,
        }), {
            rateLimit: info => this.rateLimit(state, info),
            transcriptLost: () => {},
            message: message => {
                if (!sent || resultSeen) {
                    try {
                        checkOneShotTools(message, task);
                        if (message.type === "result" || message.type === "assistant" || message.type === "stream_event") {
                            throw new Error(oneShotIncomplete(task));
                        }
                    } catch (error) {
                        unexpectedFrame ??= error;
                    }
                }
                if (message.type === "result") resultSeen = true;
            },
        }, launcher);
        let stopping: Promise<void> | undefined;
        let cleanupError: unknown;
        const stop = () => stopping ??= deadline(session.end(), 2 * INTERRUPT_TIMEOUT_MS, () => {
            try {
                launcher.kill();
            } finally {
                session.query.close();
            }
            throw new Error(`Claude Agent could not stop the ${operation} process.`);
        }).catch(error => {
            cleanupError = error;
            throw error;
        });
        const state: GuardedSession = {
            session,
            accountKey: identity.accountKey,
            rateLimits: new ExtraUsageTracker(),
            stopForExtraUsage: () => {
                extraUsage.abort();
                return stop();
            },
        };
        const onAbort = () => { void stop().catch(() => undefined); };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        try {
            let outcome: "stop" | "length";
            try {
                await this.requireSessionReady(session, identity.accountKey, signal, stop);
                await this.requireStartupEmail(session, identity);
                await spec.beforeSend();
                if (unexpectedFrame !== undefined) throw unexpectedFrame;
                session.begin(renderPlain([request.prompt]), randomUUID());
                sent = true;
                outcome = await readOneShot(session, request.model, writer, signal, task);
            } finally {
                await stop();
            }
            if (unexpectedFrame !== undefined) throw unexpectedFrame;
            if (session.readerFailure !== undefined) throw session.readerFailure;
            spec.recheck();
            return outcome;
        } catch (error) {
            const report = state.rateLimits.extraUsage;
            if (report) {
                const cleanup = cleanupError === undefined ? "" : ` ${errorMessage(cleanupError)}`;
                throw new Error(extraUsageStopped(report.resetsAt, operation) + cleanup);
            }
            throw error;
        } finally {
            signal.removeEventListener("abort", onAbort);
        }
    }

    /** Steps before any input reaches Claude: login, extra-usage block, continuation plan, process, controls. */
    private async prepare(request: TurnRequest): Promise<PreparedTurn> {
        const requestLeafId = this.deps.sessionManager.getLeafId();
        const pendingLogin = this.readRequestLogin(request.signal);
        loadToolServer().catch(() => undefined);
        const login = await pendingLogin;
        const { identity } = login;
        if (this.live && this.live.accountKey !== identity.accountKey) await this.stopLive();
        this.requireUnblocked(identity.accountKey);
        const state = readRecord(this.deps.sessionManager);
        const raw = currentConversation(this.deps.sessionManager, this.deps.getBlockImages());
        const plan = this.plan(request.conversation, raw, state, identity.accountKey);
        const recheck = (plan.transition || plan.editedReplayCount !== undefined) ? () => {
            request.signal?.throwIfAborted();
            this.requireUnblocked(identity.accountKey);
            this.recheckHistory(requestLeafId, state, plan, identity.accountKey);
        } : undefined;
        if (recheck && !identity.email) throw new Error(ACCOUNT_CHANGED);
        const live = await this.ensureLive(request, plan, login, recheck);
        if (live.model !== request.model.id) {
            await live.session.setModel(request.model.id);
            live.model = request.model.id;
        }
        if (live.effort !== request.effort) {
            await live.session.setEffort(request.effort);
            live.effort = request.effort;
        }
        if (live.toolServer && !await live.toolServer.update(request.tools, request.signal)) this.deps.warn(TOOLS_NOT_REFRESHED);
        return { live, plan, login, state, requestLeafId, raw };
    }

    private async readRequestLogin(signal?: AbortSignal): Promise<RequestLogin> {
        const { io } = this.deps;
        signal?.throwIfAborted();
        const executable = io.which();
        if (!executable) throw new Error(NOT_INSTALLED);
        const env = childEnv(io.env(), this.deps.getPromptCacheTtl());
        const identity = readLoginIdentity(io, executable, env, signal);
        // Import while the login check's child process runs. Starting the session reports a failed import.
        loadSdk().catch(() => undefined);
        return { executable, env, identity: await identity };
    }

    private async requireLoginUnchanged(login: RequestLogin, accountKey: string, signal?: AbortSignal): Promise<void> {
        signal?.throwIfAborted();
        const { executable, env, identity } = login;
        const current = await readLoginIdentity(this.deps.io, executable, env, signal);
        if (!current.email || current.email !== identity.email || current.accountKey !== accountKey) throw new Error(ACCOUNT_CHANGED);
    }

    private async requireStartupEmail(session: ClaudeSession, identity: LoginIdentity): Promise<void> {
        const { account: { email } } = await session.ready;
        if (email !== undefined && email !== identity.email) throw new Error(ACCOUNT_CHANGED);
    }

    /** Refuses the request while the guard holds the account blocked for extra usage. */
    private requireUnblocked(accountKey: string): void {
        const block = this.deps.guard.blocked(accountKey);
        if (block) throw new Error(extraUsageBlocked(block.resetsAt));
    }

    private plan(
        conversation: readonly ConversationMessage[],
        raw: readonly ConversationMessage[],
        state: ReturnType<typeof readRecord>,
        accountKey: string,
    ): ContinuationPlan {
        const record = this.requireRecord(state, accountKey);
        if (!record) {
            if (conversation.some(message => message.role !== "user")
                || this.deps.sessionManager.getBranch().some(entry => entry.type === "compaction")) throw new Error(HANDOFF);
            return { good: EMPTY, unseen: [...conversation], rollback: false };
        }
        const manager = this.deps.sessionManager;
        const history = state.entryId && { record, entryId: state.entryId };
        if (history && hasHistoryTransition(manager, history)) {
            const transition = proveHistory(manager, history, this.deps.getBlockImages());
            const { replayHistoryCount, conversation: projected } = transition;
            const appliesEdit = !sameConversation(conversation, projected);
            if (appliesEdit && !isBranchUnchangedSinceRecord(manager, history)) throw new Error(HISTORY_CHANGED);
            if (replayHistoryCount === undefined && (continuesNativeConversation(conversation, projected, record) || (!appliesEdit && !record.rawSeen))) {
                return { ...matchContinuation(conversation, record, true), transition };
            }
            if (replayHistoryCount !== undefined && !appliesEdit) {
                return { record, good: EMPTY, unseen: projected, rollback: false, transition };
            }
            if (isBranchUnchangedSinceRecord(manager, history)) return { ...editedPlan(record, conversation, projected), transition };
            throw new Error(HISTORY_CHANGED);
        }
        if (history && !continuesNativeConversation(conversation, raw, record) && isBranchUnchangedSinceRecord(manager, history)) {
            const restoresRaw = record.rawSeen && matchesCheckpoint(raw, record.rawSeen);
            if (restoresRaw || !sameConversation(conversation, raw)) return editedPlan(record, conversation, raw);
        }
        return matchContinuation(conversation, record, true);
    }

    private requireRecord(state: ReturnType<typeof readRecord>, accountKey: string): ContinuationRecord | undefined {
        const { record, invalid, entryId, latestEntryId } = state;
        if (invalid) throw new Error(INVALID_STATE);
        if (record && record.piSessionId !== this.deps.piSessionId) throw new Error(FORKED);
        if (entryId !== latestEntryId) throw new Error(HISTORY_CHANGED);
        if (!record) return undefined;
        if (record.accountKey !== accountKey) throw new Error(ACCOUNT_CHANGED);
        if (this.deps.lostTranscripts.has(record.claudeSessionId)) throw new Error(TRANSCRIPT_LOST);
        return record;
    }

    private requireCurrentRecord(leafId: string | null, prepared: RecordState, accountKey: string) {
        const manager = this.deps.sessionManager;
        if (manager.getLeafId() !== leafId) throw new Error(HISTORY_CHANGED);
        const current = readRecord(manager);
        const record = this.requireRecord(current, accountKey);
        if (!record || !current.entryId || current.entryId !== prepared.entryId || current.latestEntryId !== prepared.latestEntryId) {
            throw new Error(HISTORY_CHANGED);
        }
        return { record, entryId: current.entryId };
    }

    private requireCurrentHistory(leafId: string | null, prepared: RecordState, accountKey: string): ReturnType<typeof proveHistory> {
        return proveHistory(this.deps.sessionManager, this.requireCurrentRecord(leafId, prepared, accountKey), this.deps.getBlockImages());
    }

    private recheckHistory(leafId: string | null, state: RecordState, plan: ContinuationPlan, accountKey: string): void {
        const manager = this.deps.sessionManager;
        const history = this.requireCurrentRecord(leafId, state, accountKey);
        if (plan.editedReplayCount !== undefined && (!isBranchUnchangedSinceRecord(manager, history)
            || (!plan.transition && hasHistoryTransition(manager, history)))) throw new Error(HISTORY_CHANGED);
        if (plan.transition) {
            const proof = proveHistory(manager, history, this.deps.getBlockImages());
            if (proof.replayHistoryCount !== plan.transition.replayHistoryCount
                || !sameConversation(proof.conversation, plan.transition.conversation)) throw new Error(HISTORY_CHANGED);
        }
    }

    private async requireSourceTranscript(record: ContinuationRecord, signal?: AbortSignal, allowLive = false): Promise<void> {
        const { lostTranscripts, io, cwd } = this.deps;
        signal?.throwIfAborted();
        if (lostTranscripts.has(record.claudeSessionId)) throw new Error(TRANSCRIPT_LOST);
        if (record.failed && !record.good.claudeMessageId) return;
        const live = this.live?.session;
        if (allowLive && live?.id === record.claudeSessionId && !live.ended) return;
        const exists = await io.sessionExists(record.claudeSessionId, cwd);
        signal?.throwIfAborted();
        if (lostTranscripts.has(record.claudeSessionId)) throw new Error(TRANSCRIPT_LOST);
        if (!exists) throw new Error(TRANSCRIPT_MISSING);
    }

    /** Reuses the live process when it serves this request unchanged; otherwise starts Claude Code at the plan. */
    private async ensureLive(
        request: TurnRequest,
        plan: ContinuationPlan,
        login: RequestLogin,
        recheckHistory?: () => void,
    ): Promise<Live> {
        const { io, cwd } = this.deps;
        const { executable, env, identity } = login;
        const launchKey = createHash("sha256")
            .update(JSON.stringify([request.systemPrompt, request.tools.length > 0, request.thinking]))
            .digest("hex");
        const current = this.live;
        const replay = plan.transition?.replayHistoryCount !== undefined || plan.editedReplayCount !== undefined;
        if (replay) {
            await this.stopLive(true);
        } else if (current && (current.session.ended || current.launchKey !== launchKey
            || current.session.id !== plan.record?.claudeSessionId || plan.rollback)) {
            // The interrupt makes Claude Code record the parked calls as rejected by the user.
            if (current.waiting) this.restartedToolCalls = current.waiting;
            await this.retireSupersededTurn();
            await this.stopLive();
        }
        recheckHistory?.();
        // Draining a replaced process can reveal extra usage after prepare's initial account check.
        this.requireUnblocked(identity.accountKey);
        if (this.live) return this.live;
        const { createToolHooks, createToolServer } = await loadToolServer();
        const start = this.startPoint(plan, request.conversation);
        const claudeSessionId = "resume" in start ? start.resume : start.sessionId;
        if (plan.record && (replay || "resume" in start)) await this.requireSourceTranscript(plan.record, request.signal);
        recheckHistory?.();
        const pending = createPendingTools();
        const toolServer = request.tools.length ? createToolServer(request.tools, pending) : undefined;
        const launcher = new ChildLauncher(io.spawn);
        const session = await startClaudeSession(sessionOptions({
            base: baseOptions(executable, env, launcher.launch),
            cwd,
            model: request.model.id,
            effort: request.effort,
            thinking: request.thinking,
            systemPrompt: request.systemPrompt,
            hooks: createToolHooks(pending),
            toolServer: toolServer?.config,
            start,
        }), {
            rateLimit: info => this.rateLimit(live, info, () => live.pending.clear()),
            transcriptLost: () => this.transcriptLost(claudeSessionId),
        }, launcher);
        // The reader loop reports only from its own task, so `live` must exist before this function awaits again.
        const live: Live = {
            session, pending, toolServer, launchKey, accountKey: identity.accountKey, model: request.model.id,
            effort: request.effort, rateLimits: new ExtraUsageTracker(),
        };
        await this.requireSessionReady(session, identity.accountKey, request.signal);
        try {
            if (plan.transition || plan.editedReplayCount !== undefined) await this.requireStartupEmail(session, identity);
        } catch (error) {
            await session.stop();
            this.requireUnblocked(identity.accountKey);
            throw error;
        }
        this.live = live;
        return live;
    }

    private async requireSessionReady(
        session: ClaudeSession,
        accountKey: string,
        signal?: AbortSignal,
        stop: () => Promise<void> = () => session.stop(),
    ): Promise<void> {
        try {
            const init = await deadline(session.ready, STARTUP_TIMEOUT_MS, () => {
                throw new Error(STARTUP_TIMEOUT);
            }, signal);
            const outdated = versionError(init.version);
            if (outdated) throw new Error(outdated);
            const { apiProvider, apiKeySource, tokenSource } = init.account;
            if ((apiProvider !== undefined && apiProvider !== "firstParty")
                || (apiKeySource !== undefined && apiKeySource !== "none")
                || tokenSource === "none") {
                throw new Error(unsupportedRoute(apiProvider ?? apiKeySource ?? "unknown"));
            }
            // Startup itself can report extra usage, which blocks the account before any input is sent.
            this.requireUnblocked(accountKey);
        } catch (error) {
            await stop();
            // A startup report stops the process mid-handshake, so the block is the real cause of that failure.
            this.requireUnblocked(accountKey);
            throw new Error(startupError(errorMessage(error)));
        }
    }

    /** Where a new process starts; a rollback without a successful reply starts over with the whole conversation. */
    private startPoint(
        plan: ContinuationPlan,
        conversation: readonly ConversationMessage[],
    ): { sessionId: string } | { resume: string; resumeSessionAt?: string } {
        const { record } = plan;
        if (!record || plan.transition?.replayHistoryCount !== undefined || plan.editedReplayCount !== undefined) return { sessionId: randomUUID() };
        if (!plan.rollback) return { resume: record.claudeSessionId };
        if (record.good.claudeMessageId) {
            return { resume: record.claudeSessionId, resumeSessionAt: record.good.claudeMessageId };
        }
        plan.good = EMPTY;
        plan.unseen = [...conversation];
        return { sessionId: randomUUID() };
    }

    /** Sends the request's input, reads Claude's reply up to a Pi tool boundary or result, and records the outcome. */
    private async exchange(
        request: TurnRequest,
        writer: PiStreamWriter,
        prepared: PreparedTurn,
    ): Promise<void> {
        const { live, plan, login, state, requestLeafId, raw } = prepared;
        const { identity } = login;
        const { conversation, tools, signal } = request;
        const revision = Math.max(plan.record?.revision ?? 0, state.latestRevision) + 1;
        const rawInput = (raw.length > 0 || plan.editedReplayCount !== undefined) && !sameConversation(raw, conversation) ? raw : undefined;
        const write = (seen: Checkpoint, failed: boolean, good: GoodCheckpoint = plan.good, reply?: ConversationMessage): void => {
            // A late billing report must invalidate the checkpoint even while shutdown drains the turn.
            if (this.closed && !failed) return;
            this.deps.writeRecord({
                version: 1, piSessionId: this.deps.piSessionId, revision, claudeSessionId: live.session.id,
                accountKey: identity.accountKey, seen, good, failed,
                ...(rawInput ? { rawSeen: checkpoint(reply ? [...rawInput, reply] : rawInput) } : {}),
                ...(requestLeafId === null ? {} : { requestLeafId }),
            });
        };
        let inputSent = false;
        const seenAfterInput = checkpoint(conversation);
        const converter = new ClaudeStreamConverter(writer, tools, request.model);
        let aborted = false;
        // Keep the failed checkpoint current even if detection follows this stream's terminal tool boundary.
        const onExtraUsage = () => write(seenAfterInput, true);
        if (!plan.transition && plan.editedReplayCount === undefined) live.onExtraUsage = onExtraUsage;
        const interrupt = (): void => {
            live.session.interrupt().catch(() => undefined);
        };
        const onAbort = (): void => {
            aborted = true;
            interrupt();
        };
        try {
            await this.sendInput(request, writer, prepared, onExtraUsage);
            inputSent = true;
            signal?.addEventListener("abort", onAbort, { once: true });
            if (signal?.aborted) onAbort();
            const outcome = await live.session.readStep(async (message: SDKMessage) => {
                await request.onProviderStreamEvent?.(message, request.model);
                if (message.type === "system" && message.subtype === "init" && tools.length > 0
                    && !message.mcp_servers.some(server =>
                        server.name === TOOL_SERVER_NAME && server.status === "connected")) {
                    throw new Error(BRIDGE_FAILED);
                }
                converter.accept(message);
                if (message.type === "assistant" && message.parent_tool_use_id === null && !message.error) {
                    for (const block of message.message.content) {
                        if (block.type === "tool_use" && piToolName(block.name, tools) !== undefined) {
                            live.pending.expect(block.id, block.name);
                        }
                    }
                }
            }, name => piToolName(name, tools) !== undefined);
            converter.finishUsage();
            if (live.extraUsageStop) {
                await live.extraUsageStop;
                writer.fail("error", extraUsageStopped(live.rateLimits.extraUsage?.resetsAt));
                await this.stopLive();
            } else if (aborted) {
                write(seenAfterInput, false);
                writer.fail("aborted", ABORTED);
                await this.drainTurn(live);
            } else if (outcome === "tools") {
                const reply = { ...writer.output, stopReason: "toolUse" } as const;
                write(extendCheckpoint(seenAfterInput, [reply]), false, plan.good, reply);
                writer.done(reply.stopReason);
                live.waiting = converter.piToolCallIds;
            } else {
                const failure = converter.failure(outcome);
                if (failure !== undefined) {
                    write(seenAfterInput, true);
                    writer.fail("error", failure);
                    await this.stopLive();
                } else {
                    const reply = { ...writer.output, stopReason: outcome.stop_reason === "max_tokens" ? "length" : "stop" } as const;
                    const seen = extendCheckpoint(seenAfterInput, [reply]);
                    const messageId = converter.lastAssistantUuid;
                    write(seen, false, messageId ? { ...seen, claudeMessageId: messageId } : seen, reply);
                    writer.done(reply.stopReason);
                }
            }
        } catch (error) {
            converter.finishUsage();
            if (live.extraUsageStop) {
                await live.extraUsageStop;
                writer.fail("error", extraUsageStopped(live.rateLimits.extraUsage?.resetsAt));
            } else {
                if (inputSent) write(seenAfterInput, true);
                this.fail(request, writer, errorMessage(error));
            }
            await this.stopLive();
        } finally {
            signal?.removeEventListener("abort", onAbort);
        }
    }

    /**
     * Delivers Pi's tool results into a parked turn when they answer exactly its waiting calls; otherwise begins a
     * new native turn with every unseen message.
     */
    private async sendInput(
        request: TurnRequest,
        writer: PiStreamWriter,
        prepared: PreparedTurn,
        onExtraUsage: () => void,
    ): Promise<void> {
        const { live, plan, plan: { unseen, transition, record, editedReplayCount }, login, state, requestLeafId } = prepared;
        const replayHistoryCount = editedReplayCount ?? transition?.replayHistoryCount;
        const restartedToolCalls = this.restartedToolCalls;
        this.restartedToolCalls = [];
        const restarted = unseen.some(message => message.role === "toolResult" && restartedToolCalls.includes(message.toolCallId));
        let payload: TurnPayload | undefined;
        if (live.waiting) {
            const waiting = live.waiting;
            const split = unseen.findIndex(message => message.role !== "toolResult");
            const results = (split === -1 ? unseen : unseen.slice(0, split)) as ToolResultMessage[];
            const rest = split === -1 ? [] : unseen.slice(split);
            const answered = waiting.every(id => results.filter(result => result.toolCallId === id).length === 1)
                && results.every(result => waiting.includes(result.toolCallId))
                && rest.every(message => message.role === "user");
            if (answered) {
                payload = {
                    model: request.model.id,
                    effort: request.effort,
                    input: renderPlain(rest as UserMessage[]),
                    toolResults: results.map(result => ({
                        toolCallId: result.toolCallId, result: toCallToolResult(result),
                    })),
                };
            } else {
                await this.releaseWaiting(live);
            }
        }
        payload ??= {
            model: request.model.id, effort: request.effort, input: renderInput(unseen, replayHistoryCount, restarted), toolResults: [],
        };
        if ((transition || editedReplayCount !== undefined) && record) {
            const replay = replayHistoryCount !== undefined;
            const hookPayload = replay ? structuredClone(payload) : payload;
            const replacement = await request.onPayload?.(hookPayload, request.model);
            const effective = replacement === undefined ? hookPayload : replacement;
            if (!isPayloadLike(effective, payload) || (replay && (!isDeepStrictEqual(effective.input, payload.input)
                || !isDeepStrictEqual(effective.toolResults, payload.toolResults)))) throw new Error(INVALID_PAYLOAD);
            await this.requireLoginUnchanged(login, record.accountKey, request.signal);
            request.signal?.throwIfAborted();
            this.requireUnblocked(live.accountKey);
            this.recheckHistory(requestLeafId, state, plan, live.accountKey);
            live.session.begin(replay ? payload.input : effective.input, randomUUID());
            live.onExtraUsage = onExtraUsage;
            live.requestLeafId = requestLeafId;
            writer.start();
            return;
        }
        const replacement = await request.onPayload?.(payload, request.model);
        if (replacement !== undefined) {
            if (!isPayloadLike(replacement, payload)) throw new Error(INVALID_PAYLOAD);
            payload = replacement;
        }
        request.signal?.throwIfAborted();
        // A report may arrive during tool cleanup or an awaited payload hook, after prepare checked the guard.
        this.requireUnblocked(live.accountKey);
        writer.start();
        live.requestLeafId = requestLeafId;
        if (live.waiting) {
            if (payload.input.length > 0) live.session.addUser(payload.input, randomUUID());
            for (const { toolCallId, result } of payload.toolResults) live.pending.resolve(toolCallId, result);
            live.waiting = undefined;
        } else {
            live.rateLimits = new ExtraUsageTracker();
            live.session.begin(payload.input, randomUUID());
        }
    }
}
