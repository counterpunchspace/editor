// One Assistant conversation: the model messages, the visible transcript,
// the streaming multi-round tool loop, reconnects, abort and usage totals.
// No DOM: AssistantChatView renders a session from its transcript and events.

import { resolveWebsiteURL } from '../website-url';
import { Logger } from '../logger';
import type { UsageMetrics } from '../assistant-config';
import type { AssistantPromptExecutionContext } from '../assistant-execution-context';
import {
    EDITOR_CONTEXT_LABEL,
    type AssistantEditPermissions,
    type AssistantProfile,
    type AssistantSystemPromptContext
} from './profile';
import type {
    PythonDocumentState,
    PythonDocumentTarget
} from './python-target';
import type { FontDiffConflict } from '../font-diff/font-diff-apply';
import type { FontDiff } from '../font-diff/font-diff-model';
import type { StagedFontWorkspace } from '../font-diff/staged-font-workspace';

const console = new Logger('AssistantChat');

export const DEFAULT_PROMPT_HISTORY_SUMMARY = 'Assistant changes';
const MAX_RECONNECT_ATTEMPTS = 3;
/**
 * Server failures that a retry a moment later may get past. Not 429 (the
 * user’s own rate limit) and not 502, which the server also returns for a
 * bad provider key after it has already tried every model.
 */
const RETRYABLE_HTTP_STATUSES = new Set([503, 504]);

export type AssistantToolCall = {
    id?: string;
    type?: string;
    function: { name: string; arguments: string };
};

/** Starts a synthetic tool-image user message (not user-authored text). */
export const RENDERED_IMAGE_LABEL =
    '[Rendered font image from inspect_rendered_font, not a user request]';

export type AssistantChatMessageContentPart =
    | { type: 'text'; text: string }
    | {
          type: 'image_url';
          image_url: { url: string; detail?: 'auto' | 'low' | 'high' };
      };

/** A message in the OpenAI-style conversation sent to /api/ai/assistant. */
export type AssistantChatMessage = {
    role: 'user' | 'assistant' | 'tool';
    content: string | AssistantChatMessageContentPart[] | null;
    tool_calls?: AssistantToolCall[];
    tool_call_id?: string;
    name?: string;
};

export type AssistantServedModel = {
    model: string;
    provider?: string;
    fallback?: boolean;
};

export type AssistantRoundResult = {
    text: string;
    toolCalls: AssistantToolCall[] | null;
    done: boolean;
    usage?: UsageMetrics;
    cumulativeUsage?: UsageMetrics;
    served?: AssistantServedModel;
    generationId?: string | null;
    connectionDropped?: boolean;
    dropError?: string;
};

export type AssistantRoundStreamer = (
    messages: AssistantChatMessage[],
    onChunk: (text: string) => void,
    billingRunId: string,
    signal?: AbortSignal,
    previousGenerationIds?: string[]
) => Promise<AssistantRoundResult>;

export interface AssistantChatHost {
    /** Run one tool call for `session`. Only called for tools in the profile. */
    executeToolCall(
        toolCall: AssistantToolCall,
        session: AssistantChatSession
    ): Promise<string>;
    /** Replaces the network round, e.g. for tests. Defaults to `session.streamRound`. */
    streamRound?: AssistantRoundStreamer;
}

/** Status while the first reply of a turn is on its way. */
export const ASSISTANT_INITIAL_STATUS = 'Understanding your question...';

export type ChatToolCallRecord = {
    id: string | null;
    name: string;
    args: Record<string, unknown>;
    /** null while the tool runs. */
    result: string | null;
    failed: boolean;
    timeLabel: string | null;
    /** The document before replace_python_document_in_editor, for its diff and undo. */
    previousContent?: string;
};

export type ChatFontDiffItem = {
    kind: 'font-diff';
    diff: FontDiff;
    title: string;
    conflicts: FontDiffConflict[];
    applied?: boolean;
    discarded?: boolean;
    undone?: boolean;
    onInspect: (initialItemId?: string) => void;
    onApply?: () => void;
    onDiscard?: () => void;
    onUndo?: () => void;
};

export type ChatFontPreviewItem = {
    kind: 'font-preview';
    svg: string;
    beforeSvg?: string | null;
    caption?: string;
    mode: 'specimen' | 'glyph-grid' | 'outlines';
    hasBeforeAfter: boolean;
};

export type ChatTurnItem =
    | {
          kind: 'text';
          round: number;
          text: string;
          usage?: UsageMetrics;
          served?: AssistantServedModel;
      }
    | { kind: 'tool'; call: ChatToolCallRecord }
    | { kind: 'notice'; text: string }
    | ChatFontDiffItem
    | ChatFontPreviewItem;

export type ChatUserEntry = { kind: 'user'; text: string; automatic: boolean };
export type ChatAssistantEntry = { kind: 'assistant'; items: ChatTurnItem[] };
export type ChatErrorEntry = { kind: 'error'; text: string };
export type ChatTranscriptEntry =
    ChatUserEntry | ChatAssistantEntry | ChatErrorEntry;

export type AssistantTurnEndReason =
    'done' | 'stopped' | 'error' | 'connection-lost';

export type AssistantChatEventMap = {
    /** A user, assistant or error entry was appended to the transcript. */
    'entry-added': { entry: ChatTranscriptEntry };
    /** Streaming text, a tool call starting, or a notice inside a turn. */
    'item-added': { entry: ChatAssistantEntry; item: ChatTurnItem };
    /** Text grew, a tool call finished, or round usage arrived. */
    'item-updated': { entry: ChatAssistantEntry; item: ChatTurnItem };
    /** Transient status under the transcript; null clears it. */
    'status': { text: string | null };
    'streaming-changed': { streaming: boolean };
    'usage': { totals: UsageMetrics };
    'turn-finished': {
        reason: AssistantTurnEndReason;
        toolCalls: ChatToolCallRecord[];
    };
    /** The transcript was cleared (new chat). */
    'reset': Record<string, never>;
};

type Listener<K extends keyof AssistantChatEventMap> = (
    event: AssistantChatEventMap[K]
) => void;

export type AssistantChatSessionOptions = {
    profile: AssistantProfile;
    host: AssistantChatHost;
    target?: PythonDocumentTarget | null;
    /** Initial state of the session's edit toggle. */
    allowEdits?: boolean;
    /** Factory for the per-chat speculative font workspace (main Assistant only). */
    createStagedWorkspace?: () => StagedFontWorkspace;
};

type SessionSnapshot = {
    messages: Array<{ role: string; content: string }>;
    conversationMessages: AssistantChatMessage[];
    transcript: ChatTranscriptEntry[];
    sessionTotals: UsageMetrics;
};

function errorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) return error.message;
    return fallback;
}

function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
    });
}

function parseToolArguments(raw: string | undefined): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(raw || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}

function localizeResetTimestamp(
    message: string,
    resetsAt: unknown,
    resetDateUtc: unknown
): string {
    if (
        typeof resetsAt !== 'string' ||
        !resetsAt ||
        typeof resetDateUtc !== 'string' ||
        !resetDateUtc ||
        !message.includes(resetDateUtc)
    ) {
        return message;
    }
    const date = new Date(resetsAt);
    if (Number.isNaN(date.getTime())) return message;
    try {
        const localLabel = new Intl.DateTimeFormat(undefined, {
            month: 'long',
            day: 'numeric',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
            timeZoneName: 'short'
        }).format(date);
        return message.replace(resetDateUtc, localLabel);
    } catch {
        return message;
    }
}

/**
 * Turn an error body from /api/ai/assistant into readable text. `error` may
 * be a string or an OpenRouter-style `{ message, code }` object.
 */
export function assistantErrorMessage(
    body: unknown,
    status?: number,
    fallback = 'Request failed'
): string {
    const record =
        body && typeof body === 'object'
            ? (body as Record<string, unknown>)
            : {};
    const err = record.error;
    const topMessage =
        typeof record.message === 'string' && record.message
            ? record.message
            : null;
    if (topMessage && (status === 402 || err === 'Insufficient credits')) {
        return localizeResetTimestamp(
            topMessage,
            record.resetsAt,
            record.resetDateUtc
        );
    }
    if (typeof err === 'string' && err) return err;
    if (err && typeof err === 'object') {
        const message = (err as Record<string, unknown>).message;
        if (typeof message === 'string' && message) return message;
    }
    if (topMessage) return topMessage;
    return status ? `${fallback} (HTTP ${status})` : fallback;
}

function addUsage(totals: UsageMetrics, usage: UsageMetrics): void {
    totals.prompt_tokens =
        (totals.prompt_tokens || 0) + (usage.prompt_tokens || 0);
    totals.completion_tokens =
        (totals.completion_tokens || 0) + (usage.completion_tokens || 0);
    totals.cached_tokens =
        (totals.cached_tokens || 0) + (usage.cached_tokens || 0);
    totals.total_cost = (totals.total_cost || 0) + (usage.total_cost || 0);
    totals.cost_eur_cents =
        (totals.cost_eur_cents || 0) + (usage.cost_eur_cents || 0);
}

export class AssistantChatSession {
    readonly profile: AssistantProfile;
    readonly host: AssistantChatHost;
    readonly target: PythonDocumentTarget | null;

    /** The session's edit toggle; the profile turns it into permissions. */
    allowEdits: boolean;
    /** Per-chat speculative font workspace (hibernated on chat switch, discarded on reset). */
    readonly stagedWorkspace: StagedFontWorkspace | null;
    private readonly createStagedWorkspace: (() => StagedFontWorkspace) | null;
    /** Final assistant replies, for memory accounting. */
    messages: Array<{ role: string; content: string }> = [];
    /** The committed model conversation (updated when a turn ends). */
    conversationMessages: AssistantChatMessage[] = [];
    /** What the chat shows, including the running turn. */
    transcript: ChatTranscriptEntry[] = [];
    sessionTotals: UsageMetrics = {};
    /** Set while a turn runs; tools read the frozen permission from it. */
    activePromptContext: AssistantPromptExecutionContext | null = null;
    /** Revision of the target the model last read or wrote. */
    lastKnownDocumentRevision: string | null = null;
    /** The target changed after the model last read it. */
    documentStateInvalidated = false;
    /**
     * The provider endpoint that served this chat last, as the server named
     * it. Sent with every request so the chat stays where its prompt is
     * cached. Never part of the conversation.
     */
    providerPin: string | null = null;
    /** Model and provider that served the most recent round. */
    lastServed: AssistantServedModel | null = null;

    private streaming = false;
    /** Bumped by reset() so a turn stopped by New Chat cannot write back. */
    private generation = 0;
    private controller: AbortController | null = null;
    private reconnectAttempts = 0;
    private promptPermissions: AssistantEditPermissions | null = null;
    /** Built once per chat, so every request starts with the same bytes. */
    private systemPrompt: string | null = null;
    private statusText: string | null = null;
    private readonly listeners = new Map<
        keyof AssistantChatEventMap,
        Set<(event: never) => void>
    >();
    private readonly unsubscribeTarget: (() => void) | null;

    constructor(options: AssistantChatSessionOptions) {
        this.profile = options.profile;
        this.host = options.host;
        this.target = options.target ?? null;
        this.allowEdits = options.allowEdits ?? false;
        this.createStagedWorkspace = options.createStagedWorkspace ?? null;
        this.stagedWorkspace = this.createStagedWorkspace?.() ?? null;
        this.unsubscribeTarget =
            this.target?.onDidChange((state) =>
                this.noteDocumentRevision(state.revision)
            ) ?? null;
    }

    get isStreaming(): boolean {
        return this.streaming;
    }

    get abortController(): AbortController | null {
        return this.controller;
    }

    get status(): string | null {
        return this.statusText;
    }

    on<K extends keyof AssistantChatEventMap>(
        type: K,
        listener: Listener<K>
    ): () => void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(listener as (event: never) => void);
        return () => set!.delete(listener as (event: never) => void);
    }

    private emit<K extends keyof AssistantChatEventMap>(
        type: K,
        event: AssistantChatEventMap[K]
    ): void {
        this.listeners.get(type)?.forEach((listener) => {
            try {
                (listener as Listener<K>)(event);
            } catch (error) {
                console.error(`Chat listener for ${type} failed:`, error);
            }
        });
    }

    // ── Permissions and the Python document ──

    /** Permissions from the edit toggle right now (manual tool runs, revert). */
    editPermissions(): AssistantEditPermissions {
        return this.profile.editPermissions(this.allowEdits);
    }

    /** Whether the running prompt may edit the Python document. */
    promptAllowsDocumentEdits(): boolean {
        const context = this.activePromptContext;
        if (!context) return false;
        return this.promptPermissions?.documentEdits ?? context.allowFontEdits;
    }

    /** Record that the model has seen (or written) this revision. */
    markDocumentRead(revision: string): void {
        this.lastKnownDocumentRevision = revision;
        this.documentStateInvalidated = false;
    }

    private noteDocumentRevision(revision: string): void {
        if (
            this.lastKnownDocumentRevision &&
            revision !== this.lastKnownDocumentRevision
        ) {
            this.documentStateInvalidated = true;
        }
    }

    /** True when the target changed after the model last read it. */
    isDocumentStale(): boolean {
        let state: PythonDocumentState | null = null;
        try {
            state = this.target?.getDocumentState() ?? null;
        } catch {
            state = null;
        }
        if (state) this.noteDocumentRevision(state.revision);
        return this.documentStateInvalidated;
    }

    // ── Transcript ──

    appendEntry(entry: ChatTranscriptEntry): void {
        this.transcript.push(entry);
        this.emit('entry-added', { entry });
    }

    setStatus(text: string | null): void {
        if (this.statusText === text) return;
        this.statusText = text;
        this.emit('status', { text });
    }

    private addItem(entry: ChatAssistantEntry, item: ChatTurnItem): void {
        entry.items.push(item);
        this.emit('item-added', { entry, item });
    }

    // ── Turns ──

    /**
     * Send a user message and run the turn until the model stops calling
     * tools. `automatic` marks messages the app sent on the user's behalf.
     * Resolves when the turn has ended; does nothing while a turn runs.
     */
    async send(
        text: string,
        options: { automatic?: boolean } = {}
    ): Promise<AssistantTurnEndReason | null> {
        const prompt = text.trim();
        if (!prompt || this.streaming) return null;

        const permissions = this.editPermissions();
        this.promptPermissions = permissions;
        this.reconnectAttempts = 0;
        this.activePromptContext = {
            id: `assistant-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            allowFontEdits: permissions.fontEdits,
            historySummary: DEFAULT_PROMPT_HISTORY_SUMMARY
        };
        this.setStreaming(true);

        this.appendEntry({
            kind: 'user',
            text: prompt,
            automatic: options.automatic === true
        });
        const conversationMessages: AssistantChatMessage[] = [
            ...this.conversationMessages,
            { role: 'user', content: prompt }
        ];
        this.setStatus(ASSISTANT_INITIAL_STATUS);

        const controller = new AbortController();
        this.controller = controller;
        const roundTexts: string[] = [];
        const billingRunId = `assistant-billing-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        // Generation IDs of dropped legs, for cumulative cost on the retry.
        const previousGenerationIds: string[] = [];
        const executedToolCalls: ChatToolCallRecord[] = [];
        let entry: ChatAssistantEntry | null = null;
        const ensureEntry = (): ChatAssistantEntry => {
            if (!entry) {
                entry = { kind: 'assistant', items: [] };
                this.appendEntry(entry);
            }
            return entry;
        };
        const streamRound: AssistantRoundStreamer =
            this.host.streamRound ?? this.streamRound.bind(this);
        const generation = this.generation;
        const isStale = () => generation !== this.generation;
        const isStopped = () => controller.signal.aborted || isStale();
        const commit = (finalText?: string) => {
            if (isStale()) return;
            // Strip synthetic vision PNG payloads before storing history so
            // later turns do not re-bill stale images on every round.
            this.conversationMessages = conversationMessages.map((msg) => {
                if (
                    msg.role === 'user' &&
                    Array.isArray(msg.content) &&
                    msg.content.some(
                        (part) =>
                            part.type === 'text' &&
                            part.text.startsWith(RENDERED_IMAGE_LABEL)
                    )
                ) {
                    return {
                        role: 'user',
                        content:
                            '[Previous inspect_rendered_font image omitted]'
                    };
                }
                return msg;
            });
            if (finalText !== undefined) {
                this.messages.push({ role: 'assistant', content: finalText });
            }
        };
        const commitPartialAssistantText = (partialText: string): void => {
            if (isStale()) return;
            if (partialText) {
                conversationMessages.push({
                    role: 'assistant',
                    content: partialText
                });
            }
            commit();
        };
        const updateCurrentRoundTextItem = (
            turn: ChatAssistantEntry,
            mutate: (item: Extract<ChatTurnItem, { kind: 'text' }>) => void
        ): void => {
            const last = turn.items[turn.items.length - 1];
            if (last?.kind === 'text' && last.round === round) {
                mutate(last);
                this.emit('item-updated', { entry: turn, item: last });
            }
        };

        let reason: AssistantTurnEndReason = 'done';
        let round = -1;
        try {
            while (true) {
                if (isStopped()) {
                    commit();
                    reason = 'stopped';
                    break;
                }
                round++;
                const currentRound = round;
                const result = await streamRound(
                    conversationMessages,
                    (chunk) => {
                        if (isStopped()) return;
                        this.setStatus(null);
                        const turn = ensureEntry();
                        roundTexts[currentRound] =
                            (roundTexts[currentRound] || '') + chunk;
                        const last = turn.items[turn.items.length - 1];
                        if (
                            last?.kind === 'text' &&
                            last.round === currentRound &&
                            !last.usage
                        ) {
                            last.text = roundTexts[currentRound];
                            this.emit('item-updated', {
                                entry: turn,
                                item: last
                            });
                        } else {
                            this.addItem(turn, {
                                kind: 'text',
                                round: currentRound,
                                text: roundTexts[currentRound]
                            });
                        }
                    },
                    billingRunId,
                    controller.signal,
                    previousGenerationIds.length > 0
                        ? [...previousGenerationIds]
                        : undefined
                );

                if (isStopped()) {
                    commitPartialAssistantText(
                        (roundTexts[currentRound] || '').trim()
                    );
                    reason = 'stopped';
                    break;
                }

                if (!result.connectionDropped) this.reconnectAttempts = 0;
                if (result.served?.model) {
                    this.lastServed = result.served;
                }
                this.recordRoundUsage(result, previousGenerationIds);
                if (entry && (result.usage || result.served)) {
                    updateCurrentRoundTextItem(entry, (item) => {
                        if (result.usage) item.usage = result.usage;
                        if (result.served) item.served = result.served;
                    });
                }

                if (result.connectionDropped) {
                    if (result.generationId) {
                        previousGenerationIds.push(result.generationId);
                    }
                    this.reconnectAttempts++;
                    if (this.reconnectAttempts <= MAX_RECONNECT_ATTEMPTS) {
                        // The retry asks for this step afresh, with the editor
                        // context last, so the partial reply is dropped.
                        if (roundTexts[currentRound]) {
                            roundTexts[currentRound] = '';
                            updateCurrentRoundTextItem(
                                ensureEntry(),
                                (item) => {
                                    item.text = '';
                                }
                            );
                        }
                        this.setStatus(
                            `Reconnecting... (attempt ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`
                        );
                        await waitWithAbort(
                            500 * this.reconnectAttempts,
                            controller.signal
                        );
                        if (isStopped()) {
                            commit();
                            reason = 'stopped';
                            break;
                        }
                        this.setStatus(null);
                        round--;
                        continue;
                    }
                    // Keep this step's partial reply so "continue" can pick it up.
                    commitPartialAssistantText(
                        (roundTexts[currentRound] || '').trim() ||
                            result.text ||
                            ''
                    );
                    const cause = result.dropError
                        ? ` (${result.dropError})`
                        : '';
                    this.addItem(ensureEntry(), {
                        kind: 'notice',
                        text: `Connection lost after ${MAX_RECONNECT_ATTEMPTS} retries${cause}. Type “continue” to resume.`
                    });
                    reason = 'connection-lost';
                    break;
                }

                if (result.toolCalls && result.toolCalls.length > 0) {
                    const turn = ensureEntry();
                    conversationMessages.push({
                        role: 'assistant',
                        content: result.text || null,
                        tool_calls: result.toolCalls
                    });
                    let stoppedDuringTools = false;
                    const pendingToolImages: Array<{
                        label: string;
                        url: string;
                    }> = [];
                    for (const toolCall of result.toolCalls) {
                        if (isStopped()) {
                            stoppedDuringTools = true;
                            break;
                        }
                        const record: ChatToolCallRecord = {
                            id: toolCall.id ?? null,
                            name: toolCall.function.name,
                            args: parseToolArguments(
                                toolCall.function.arguments
                            ),
                            result: null,
                            failed: false,
                            timeLabel: null
                        };
                        const item: ChatTurnItem = {
                            kind: 'tool',
                            call: record
                        };
                        if (
                            record.name ===
                                'replace_python_document_in_editor' ||
                            record.name === 'replace_python_text_in_editor'
                        ) {
                            try {
                                record.previousContent =
                                    this.target?.getDocumentState().content;
                            } catch {
                                // No document: the tool reports it.
                            }
                        }
                        this.addItem(turn, item);
                        let toolResult: string;
                        try {
                            toolResult = await this.runToolCall(toolCall);
                        } catch (error) {
                            toolResult = `Error: ${errorMessage(error, String(error))}`;
                            record.failed = true;
                        }
                        if (isStale()) {
                            stoppedDuringTools = true;
                            break;
                        }
                        let toolMessageContent = toolResult;
                        if (
                            !record.failed &&
                            record.name === 'inspect_rendered_font'
                        ) {
                            try {
                                const parsed = JSON.parse(toolResult) as Record<
                                    string,
                                    unknown
                                >;
                                const dataUrl = parsed.imageDataUrl;
                                if (
                                    typeof dataUrl === 'string' &&
                                    dataUrl.startsWith('data:image/png;base64,')
                                ) {
                                    pendingToolImages.push({
                                        label: RENDERED_IMAGE_LABEL,
                                        url: dataUrl
                                    });
                                    const sanitized = { ...parsed };
                                    delete sanitized.imageDataUrl;
                                    sanitized.imageAttached = true;
                                    toolMessageContent =
                                        JSON.stringify(sanitized);
                                    toolResult = toolMessageContent;
                                }
                            } catch {
                                // Keep raw toolResult if not JSON.
                            }
                        }
                        record.result = toolResult;
                        record.timeLabel = new Date().toLocaleTimeString();
                        executedToolCalls.push(record);
                        this.emit('item-updated', { entry: turn, item });
                        conversationMessages.push({
                            role: 'tool',
                            tool_call_id: toolCall.id,
                            name: toolCall.function.name,
                            content: toolMessageContent
                        });
                        if (isStopped()) {
                            stoppedDuringTools = true;
                            break;
                        }
                    }
                    if (stoppedDuringTools) {
                        commit();
                        reason = 'stopped';
                        break;
                    }
                    if (pendingToolImages.length > 0) {
                        const parts: AssistantChatMessageContentPart[] = [
                            { type: 'text', text: RENDERED_IMAGE_LABEL },
                            ...pendingToolImages.map((img) => ({
                                type: 'image_url' as const,
                                image_url: {
                                    url: img.url,
                                    detail: 'high' as const
                                }
                            }))
                        ];
                        conversationMessages.push({
                            role: 'user',
                            content: parts
                        });
                    }
                    continue;
                }

                const finalText = roundTexts.join(' ') || result.text || '';
                conversationMessages.push({
                    role: 'assistant',
                    content: finalText
                });
                commit(finalText);
                break;
            }
        } catch (error) {
            if (isStale()) {
                reason = 'stopped';
            } else {
                this.setStatus(null);
                // conversationMessages holds only completed rounds here. Keep
                // them, so the model knows about the edits its tools already made.
                if (isAbortError(error) || controller.signal.aborted) {
                    // Keep what this step streamed so "continue" can pick it up.
                    commitPartialAssistantText(
                        (roundTexts[round] || '').trim()
                    );
                    reason = 'stopped';
                } else {
                    commit();
                    this.appendEntry({
                        kind: 'error',
                        text: errorMessage(error, 'Network error')
                    });
                    console.error('Request failed:', error);
                    reason = 'error';
                }
            }
        }

        if (!isStale()) {
            this.setStatus(null);
            if (this.controller === controller) {
                this.controller = null;
            }
            this.activePromptContext = null;
            this.promptPermissions = null;
            this.setStreaming(false);
            this.emit('turn-finished', {
                reason,
                toolCalls: executedToolCalls
            });
        }
        return reason;
    }

    /** Abort the running turn. Text streamed so far is kept. */
    stop(): void {
        if (!this.streaming) return;
        this.controller?.abort();
        this.controller = null;
    }

    /** Append a UI item (e.g. font-diff card or font-preview) to the latest assistant turn. */
    appendItemToLatestAssistantTurn(
        item: ChatTurnItem
    ): ChatAssistantEntry | null {
        for (let i = this.transcript.length - 1; i >= 0; i -= 1) {
            const entry = this.transcript[i];
            if (entry?.kind === 'assistant') {
                this.addItem(entry, item);
                return entry;
            }
        }
        const entry: ChatAssistantEntry = { kind: 'assistant', items: [] };
        this.appendEntry(entry);
        this.addItem(entry, item);
        return entry;
    }

    /** Notify views that a mutable item (e.g. font-diff applied/discarded state) changed. */
    notifyItemUpdated(entry: ChatAssistantEntry, item: ChatTurnItem): void {
        this.emit('item-updated', { entry, item });
    }

    /** Stop and forget the conversation (New Chat). */
    reset(): void {
        this.stop();
        this.stagedWorkspace?.discard();
        this.generation++;
        this.activePromptContext = null;
        this.promptPermissions = null;
        if (this.streaming) {
            this.setStreaming(false);
        }
        this.messages = [];
        this.conversationMessages = [];
        this.transcript = [];
        this.sessionTotals = {};
        this.reconnectAttempts = 0;
        this.providerPin = null;
        this.lastServed = null;
        this.systemPrompt = null;
        this.setStatus(null);
        this.emit('reset', {});
        this.emit('usage', { totals: this.sessionTotals });
    }

    /**
     * An independent copy of the conversation, transcript and edit state,
     * e.g. for a dialog that can be cancelled. Listeners are not copied.
     */
    fork(
        overrides: {
            target?: PythonDocumentTarget | null;
            host?: AssistantChatHost;
        } = {}
    ): AssistantChatSession {
        if (this.streaming) {
            throw new Error(
                'Cannot fork a chat while the Assistant is working.'
            );
        }
        const copy = new AssistantChatSession({
            profile: this.profile,
            host: overrides.host ?? this.host,
            target:
                overrides.target !== undefined ? overrides.target : this.target,
            allowEdits: this.allowEdits,
            ...(this.createStagedWorkspace
                ? { createStagedWorkspace: this.createStagedWorkspace }
                : {})
        });
        const snapshot: SessionSnapshot = JSON.parse(
            JSON.stringify({
                messages: this.messages,
                conversationMessages: this.conversationMessages,
                transcript: this.transcript,
                sessionTotals: this.sessionTotals
            } satisfies SessionSnapshot)
        );
        copy.messages = snapshot.messages;
        copy.conversationMessages = snapshot.conversationMessages;
        copy.transcript = snapshot.transcript;
        copy.sessionTotals = snapshot.sessionTotals;
        copy.lastKnownDocumentRevision = this.lastKnownDocumentRevision;
        copy.documentStateInvalidated = this.documentStateInvalidated;
        copy.providerPin = this.providerPin;
        copy.systemPrompt = this.systemPrompt;
        return copy;
    }

    /** Stop any turn and detach from the target. */
    dispose(): void {
        this.stop();
        this.unsubscribeTarget?.();
        this.listeners.clear();
    }

    private setStreaming(streaming: boolean): void {
        this.streaming = streaming;
        this.emit('streaming-changed', { streaming });
    }

    /** Run a tool the profile offers; anything else is refused. */
    private runToolCall(toolCall: AssistantToolCall): Promise<string> {
        const name = toolCall.function.name;
        if (!this.profile.tools.some((tool) => tool.function.name === name)) {
            return Promise.reject(new Error(`Unknown tool: ${name}`));
        }
        return this.host.executeToolCall(toolCall, this);
    }

    /**
     * On retry legs the server reports cumulativeUsage over every dropped leg
     * plus this one; add the dropped part separately so nothing is counted twice.
     */
    private recordRoundUsage(
        result: AssistantRoundResult,
        previousGenerationIds: string[]
    ): void {
        const roundUsage = result.usage;
        const cumulative = result.cumulativeUsage;
        if (cumulative && roundUsage) {
            const droppedPrompt =
                (cumulative.prompt_tokens || 0) -
                (roundUsage.prompt_tokens || 0);
            const droppedCompletion =
                (cumulative.completion_tokens || 0) -
                (roundUsage.completion_tokens || 0);
            if (droppedPrompt > 0 || droppedCompletion > 0) {
                addUsage(this.sessionTotals, {
                    prompt_tokens: droppedPrompt,
                    completion_tokens: droppedCompletion,
                    total_tokens: droppedPrompt + droppedCompletion,
                    cached_tokens:
                        (cumulative.cached_tokens || 0) -
                        (roundUsage.cached_tokens || 0),
                    total_cost:
                        (cumulative.total_cost || 0) -
                        (roundUsage.total_cost || 0)
                });
            }
            addUsage(this.sessionTotals, roundUsage);
            previousGenerationIds.length = 0;
        } else if (roundUsage) {
            addUsage(this.sessionTotals, roundUsage);
        }
        this.emit('usage', { totals: this.sessionTotals });
    }

    // ── One streaming round against /api/ai/assistant ──

    async streamRound(
        messages: AssistantChatMessage[],
        onChunk: (text: string) => void,
        billingRunId: string,
        signal?: AbortSignal,
        previousGenerationIds?: string[]
    ): Promise<AssistantRoundResult> {
        const sessionToken = window.authManager?.getSessionToken();
        const headers: Record<string, string> = {
            'Content-Type': 'application/json'
        };
        if (sessionToken) headers['Authorization'] = `Bearer ${sessionToken}`;

        const promptContext: AssistantSystemPromptContext = {
            session: this,
            runTool: (name, args = {}) =>
                this.host.executeToolCall(
                    { function: { name, arguments: JSON.stringify(args) } },
                    this
                )
        };
        this.systemPrompt ??=
            await this.profile.buildSystemPrompt(promptContext);
        const context = await this.profile.buildContextMessage?.(promptContext);
        // The context goes last and only into this request, so the stored
        // history stays a stable, cacheable prefix.
        const requestMessages: AssistantChatMessage[] = context
            ? [
                  ...messages,
                  {
                      role: 'user',
                      content: `${EDITOR_CONTEXT_LABEL}\n\n${context}`
                  }
              ]
            : messages;
        const body: Record<string, unknown> = {
            messages: requestMessages,
            tools: this.profile.toolsFor?.(this) ?? this.profile.tools,
            systemPrompt: this.systemPrompt,
            stream: true,
            billingRunId
        };
        if (previousGenerationIds && previousGenerationIds.length > 0) {
            body.previousGenerationIds = previousGenerationIds;
        }
        if (this.providerPin) body.providerPin = this.providerPin;

        let response: Response;
        try {
            response = await fetch(`${resolveWebsiteURL()}/api/ai/assistant`, {
                method: 'POST',
                credentials: 'include',
                headers,
                signal,
                body: JSON.stringify(body)
            });
        } catch (error) {
            // The stop button relies on AbortError reaching send().
            if (isAbortError(error)) throw error;
            return {
                text: '',
                toolCalls: null,
                done: false,
                connectionDropped: true,
                dropError: errorMessage(error, 'Network request failed')
            };
        }

        if (!response.ok) {
            const errBody: unknown = await response
                .json()
                .catch(() => ({ error: 'Request failed' }));
            const message = assistantErrorMessage(errBody, response.status);
            if (RETRYABLE_HTTP_STATUSES.has(response.status)) {
                return {
                    text: '',
                    toolCalls: null,
                    done: false,
                    connectionDropped: true,
                    dropError: message
                };
            }
            throw new Error(message);
        }

        const reader = response.body?.getReader();
        if (!reader) throw new Error('Empty response');

        const decoder = new TextDecoder();
        let buf = '';
        let streamedText = '';
        let toolCalls: AssistantToolCall[] | null = null;
        let generationId: string | null = null;

        while (true) {
            let readResult: ReadableStreamReadResult<Uint8Array>;
            try {
                readResult = await reader.read();
            } catch (error) {
                if (isAbortError(error)) throw error;
                // Dropped mid-stream: send() retries the step.
                return {
                    text: streamedText,
                    toolCalls,
                    done: false,
                    connectionDropped: true,
                    dropError: errorMessage(error, 'Connection lost'),
                    generationId
                };
            }
            const { done, value } = readResult;
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const lines = buf.split('\n');
            buf = lines.pop() || '';

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data: ')) continue;
                let parsed: Record<string, unknown>;
                try {
                    const value: unknown = JSON.parse(trimmed.slice(6));
                    if (!value || typeof value !== 'object') continue;
                    parsed = value as Record<string, unknown>;
                } catch {
                    continue;
                }
                if (typeof parsed.generationId === 'string') {
                    generationId = parsed.generationId;
                }
                if (
                    parsed.type === 'chunk' &&
                    typeof parsed.content === 'string' &&
                    parsed.content
                ) {
                    streamedText += parsed.content;
                    onChunk(parsed.content);
                } else if (
                    parsed.type === 'tool_call' &&
                    Array.isArray(parsed.tool_calls)
                ) {
                    toolCalls = parsed.tool_calls as AssistantToolCall[];
                } else if (parsed.type === 'done') {
                    // Absent when the fallback model served: keep the pin.
                    if (
                        typeof parsed.providerPin === 'string' &&
                        parsed.providerPin
                    ) {
                        this.providerPin = parsed.providerPin;
                    }
                    const rawServed = parsed.served;
                    const served: AssistantServedModel | undefined =
                        rawServed &&
                        typeof rawServed === 'object' &&
                        typeof (rawServed as { model?: unknown }).model ===
                            'string'
                            ? {
                                  model: (rawServed as { model: string }).model,
                                  provider:
                                      typeof (
                                          rawServed as { provider?: unknown }
                                      ).provider === 'string'
                                          ? (rawServed as { provider: string })
                                                .provider
                                          : undefined,
                                  fallback: Boolean(
                                      (rawServed as { fallback?: unknown })
                                          .fallback
                                  )
                              }
                            : undefined;
                    return {
                        text: streamedText,
                        toolCalls,
                        usage: parsed.usage as UsageMetrics | undefined,
                        generationId,
                        cumulativeUsage: parsed.cumulativeUsage as
                            UsageMetrics | undefined,
                        served,
                        done: true
                    };
                } else if (parsed.type === 'error') {
                    // The server failed after streaming began: retry like a
                    // dropped connection.
                    return {
                        text: streamedText,
                        toolCalls: null,
                        done: false,
                        connectionDropped: true,
                        dropError: assistantErrorMessage(
                            parsed,
                            undefined,
                            'Stream error'
                        ),
                        generationId
                    };
                }
            }
        }
        // Tool calls that arrived without done are complete; run them.
        if (toolCalls) {
            return { text: streamedText, toolCalls, done: false, generationId };
        }
        return {
            text: streamedText,
            toolCalls: null,
            done: false,
            connectionDropped: true,
            dropError: 'The reply ended early',
            generationId
        };
    }
}
