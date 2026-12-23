import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { API_ID, AUTO_SESSION_NAME_SETTING, PROMPT_CACHE_TTL_SETTING, PROVIDER_ID, STATE_ENTRY_TYPE } from "./constants.ts";
import { ExtraUsageGuard } from "./extra-usage.ts";
import { realIO, type ClaudeIO } from "./io.ts";
import { CompactionScope, createClaudeAgentProvider, type ActiveSession } from "./provider.ts";
import { SessionNamer } from "./session-name.ts";
import { SessionRuntime } from "./session-runtime.ts";

// The extra-usage guard lives for the Pi process: session replacement and /reload re-run this factory with a fresh
// module, so the guard is kept on globalThis and created only when absent.
const GUARD_KEY = Symbol.for("claude-agent-provider.extra-usage-guard");
const LOST_TRANSCRIPTS_KEY = Symbol.for("claude-agent-provider.lost-transcripts");

type ProcessState = Record<symbol, unknown>;

/** Registers the Claude Agent provider and ties one session runtime to each Pi session. Starts no process. */
export function registerClaudeAgent(pi: ExtensionAPI, io: ClaudeIO = realIO): void {
    let active: ActiveSession | undefined;
    let namer: SessionNamer | undefined;
    let removeCompactionAbortListener: (() => void) | undefined;
    const clearCompaction = (): void => {
        removeCompactionAbortListener?.();
        removeCompactionAbortListener = undefined;
        if (active) active.compaction = undefined;
    };

    pi.registerProvider(createClaudeAgentProvider({ io, getActive: () => active }));

    pi.on("session_start", (_event, ctx) => {
        clearCompaction();
        namer?.abort();
        const holder = globalThis as ProcessState;
        // Check presence only: each factory run loads a new ExtraUsageGuard class, so instanceof would never match.
        holder[GUARD_KEY] ??= new ExtraUsageGuard();
        holder[LOST_TRANSCRIPTS_KEY] ??= new Set<string>();
        const guard = holder[GUARD_KEY] as ExtraUsageGuard;
        const lostTranscripts = holder[LOST_TRANSCRIPTS_KEY] as Set<string>;
        const piSessionId = ctx.sessionManager.getSessionId();
        const runtime = new SessionRuntime({
            io,
            guard,
            lostTranscripts,
            piSessionId,
            cwd: ctx.cwd,
            sessionManager: ctx.sessionManager,
            getBlockImages: () => pi.getSettings().images?.blockImages === true,
            getPromptCacheTtl: () => (pi.getSettings() as Record<string, unknown>)[PROMPT_CACHE_TTL_SETTING],
            writeRecord: record => pi.appendEntry(STATE_ENTRY_TYPE, record),
            warn: (message) => {
                if (ctx.hasUI) ctx.ui.notify(message, "warning");
                else process.stderr.write(`${message}\n`);
            },
        });
        active = { piSessionId, getChatSignal: () => ctx.signal, runtime };
        namer = new SessionNamer({
            name: request => runtime.name(request),
            getSessionName: () => pi.getSessionName(),
            setSessionName: name => pi.setSessionName(name),
            appendUsage: record => pi.appendUsage(record),
            warn: (message) => {
                if (ctx.hasUI) ctx.ui.notify(message, "warning");
            },
        });
    });

    pi.on("session_before_compact", (event, ctx) => {
        const current = active;
        const leafId = event.branchEntries.at(-1)?.id;
        const model = ctx.model;
        if (!current || current.piSessionId !== ctx.sessionManager.getSessionId()) return;
        clearCompaction();
        if (model?.provider !== PROVIDER_ID || model.api !== API_ID || !leafId || leafId !== ctx.sessionManager.getLeafId()
            || event.signal.aborted) return;
        const scope = new CompactionScope(model.id, leafId, event.signal);
        current.compaction = scope;
        const onAbort = () => {
            if (active === current && current.compaction === scope) clearCompaction();
        };
        scope.signal.addEventListener("abort", onAbort, { once: true });
        removeCompactionAbortListener = () => scope.signal.removeEventListener("abort", onAbort);
    });

    pi.on("before_provider_headers", event => {
        active?.compaction?.bindHeaders(event.headers);
    });

    pi.on("session_compact", clearCompaction);
    pi.on("session_compact_failed", clearCompaction);

    pi.on("session_shutdown", async () => {
        clearCompaction();
        namer?.abort();
        namer = undefined;
        const current = active;
        active = undefined;
        await current?.runtime.shutdown();
    });

    pi.on("agent_settled", async (_event, ctx) => {
        const current = active;
        const currentNamer = namer;
        await current?.runtime.settle();
        const model = ctx.model;
        if (!current || !currentNamer || active !== current || current.piSessionId !== ctx.sessionManager.getSessionId()
            || model?.provider !== PROVIDER_ID || model.api !== API_ID
            || (pi.getSettings() as Record<string, unknown>)[AUTO_SESSION_NAME_SETTING] !== true) return;
        await currentNamer.run(model, ctx.sessionManager.getBranch());
    });

    pi.on("cache_warming_decision", (_event, ctx) =>
        ctx.model?.provider === PROVIDER_ID ? { action: "stop" } : undefined);
}
