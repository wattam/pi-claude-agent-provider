import { randomUUID } from "node:crypto";
import type { EffortLevel } from "@anthropic-ai/claude-agent-sdk";
import {
    createAssistantMessageEventStream, getCurrentTools, type Api,
    type AssistantMessageEventStream, type AuthResult, type Model, type Provider, type ProviderHeaders, type SimpleStreamOptions, type TranscriptContext,
} from "@earendil-works/pi-ai";
import { discoverCatalog, restoreStored, toPiModel } from "./catalog.ts";
import { API_ID, AUTH_SOURCE, MODEL_BASE_URL, PROVIDER_ID, PROVIDER_NAME } from "./constants.ts";
import { childEnv, type ClaudeIO } from "./io.ts";
import { STANDALONE } from "./messages.ts";
import { withProbe } from "./probe.ts";
import type { SessionRuntime } from "./session-runtime.ts";
import { PiStreamWriter } from "./stream-writer.ts";
import { claudeSystemPrompt, conversationMessages } from "./transcript.ts";
import { errorMessage } from "./values.ts";

const DISPATCH_HEADER = "x-pi-claude-agent-compaction-dispatch";
const DISPATCH_RECEIPT = Symbol("claude-agent-provider.compaction-dispatch");

/** Bind each summary request's private auth receipt to the headers passed through Pi's agent stream hook. */
export class CompactionScope {
    readonly modelId: string;
    readonly leafId: string;
    readonly signal: AbortSignal;
    private readonly pending = new Map<string, object>();
    private readonly dispatched = new WeakMap<ProviderHeaders, object>();

    constructor(modelId: string, leafId: string, signal: AbortSignal) {
        this.modelId = modelId;
        this.leafId = leafId;
        this.signal = signal;
    }

    issueAuth(): AuthResult {
        const id = randomUUID();
        const receipt = {};
        this.pending.set(id, receipt);
        return {
            auth: { headers: { [DISPATCH_HEADER]: id } },
            // Pi copies this receipt into the request options. The header hook sees only the ID.
            env: { [DISPATCH_RECEIPT]: receipt },
            source: AUTH_SOURCE,
        };
    }

    bindHeaders(headers: ProviderHeaders): void {
        const id = headers[DISPATCH_HEADER];
        if (typeof id !== "string") return;
        const receipt = this.pending.get(id);
        if (!receipt) return;
        this.pending.delete(id);
        delete headers[DISPATCH_HEADER];
        this.dispatched.set(headers, receipt);
    }

    claim({ headers, env }: SimpleStreamOptions): boolean {
        if (!headers || !env || !(DISPATCH_RECEIPT in env)) return false;
        const receipt = this.dispatched.get(headers);
        if (!receipt || receipt !== env[DISPATCH_RECEIPT]) return false;
        this.dispatched.delete(headers);
        return true;
    }
}

export interface ActiveSession {
    piSessionId: string;
    runtime: SessionRuntime;
    getChatSignal(): AbortSignal | undefined;
    compaction?: CompactionScope;
}

export interface ProviderDeps {
    io: ClaudeIO;
    getActive(): ActiveSession | undefined;
}

/**
 * Streams only the active Pi chat or its authorized compaction. Pi's API key, headers, environment,
 * token limit and temperature do not control the Claude child.
 */
function streamClaudeAgent(
    deps: ProviderDeps,
    model: Model<Api>,
    context: TranscriptContext,
    options: SimpleStreamOptions | undefined,
): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const level = options?.reasoning ? model.thinkingLevelMap?.[options.reasoning] ?? undefined : undefined;
    const effort = level as EffortLevel | undefined;
    const writer = new PiStreamWriter(model, stream, effort);
    void (async () => {
        const active = deps.getActive();
        try {
            if (!active || !options?.signal) throw new Error(STANDALONE);
            const scope = active.compaction;
            const thinking = model.reasoning ? "adaptive" : "disabled";
            if (scope && options.signal === scope.signal && model.provider === PROVIDER_ID && model.api === API_ID && model.id === scope.modelId) {
                // Neither the event's signal nor the header object shared with other hooks proves dispatch.
                if (!scope.claim(options)) throw new Error(STANDALONE);
                const inputs = context.messages.filter(message => message.role !== "system");
                const prompt = inputs[0];
                if (!options.sessionId?.trim() || options.sessionId === active.piSessionId || options.cacheRetention !== "none"
                    || inputs.length !== 1 || prompt?.role !== "user"
                    || (typeof prompt.content !== "string" && (!prompt.content.length || !prompt.content.every(block => block.type === "text")))
                    || context.messages.some(message => message.role === "system" && !!message.toolsAdded?.length)) throw new Error(STANDALONE);
                await active.runtime.runSummary({
                    model,
                    effort,
                    thinking,
                    systemPrompt: claudeSystemPrompt(context.messages),
                    prompt,
                    signal: scope.signal,
                    leafId: scope.leafId,
                    isCurrent: () => deps.getActive() === active && active.compaction === scope,
                }, writer);
                return;
            }
            // A tool's model call can carry the chat's session ID and signal. It arrives while the chat's tool calls lack results.
            if (options.sessionId !== active.piSessionId || options.signal !== active.getChatSignal()
                || active.runtime.awaitsToolResults()) throw new Error(STANDALONE);
            await active.runtime.run({
                model,
                effort,
                thinking,
                systemPrompt: claudeSystemPrompt(context.messages),
                tools: options.toolChoice === "none" ? [] : getCurrentTools(context.messages),
                conversation: conversationMessages(context.messages),
                signal: options.signal,
                onPayload: options.onPayload,
                onProviderStreamEvent: options.onProviderStreamEvent,
            }, writer);
        } catch (error) {
            writer.fail("error", errorMessage(error));
        }
    })();
    return stream;
}

export function createClaudeAgentProvider(deps: ProviderDeps): Provider<typeof API_ID> {
    let models: Model<typeof API_ID>[] = [];
    return {
        id: PROVIDER_ID,
        name: PROVIDER_NAME,
        baseUrl: MODEL_BASE_URL,
        // Claude Code owns the login; Pi supplies no credential and offers no separate login flow.
        auth: {
            apiKey: {
                name: "Claude Code login (claude auth login)",
                check: async () => ({ type: "api_key", source: AUTH_SOURCE }),
                // Pi combines the request's signal with its own here, so the signal cannot identify the summary. Only a
                // request that also carries the scope's signal and passes the header hook can claim the receipt.
                resolve: async () => deps.getActive()?.compaction?.issueAuth() ?? { auth: {}, source: AUTH_SOURCE },
            },
        },
        getModels: () => models,
        async refreshModels(context) {
            const restored = restoreStored(context.stored);
            if (restored.length > 0 && !await context.publish({ update: () => { models = restored; } })) return;
            if (!context.allowNetwork || context.signal.aborted) return;
            const executable = deps.io.which();
            if (!executable) return;
            const entries = await withProbe(deps.io, executable, childEnv(deps.io.env()), context.signal,
                probe => discoverCatalog(probe, context.signal));
            if (context.signal.aborted) return;
            const next = entries.map(toPiModel);
            await context.publish({ persist: { models: next, checkedAt: Date.now() }, update: () => { models = next; } });
        },
        stream: (model, context, options) =>
            streamClaudeAgent(deps, model, context, options as SimpleStreamOptions | undefined),
        streamSimple: (model, context, options) => streamClaudeAgent(deps, model, context, options),
    };
}
