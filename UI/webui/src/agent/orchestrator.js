import { MAX_TOOL_ROUNDS, MAX_TOOLS_PER_ROUND } from "../config.js";
import { state } from "../state/index.js";
import { logEvent } from "../utils/logger.js";
import { extractText, formatToolResult, extractChatTitleAndContent } from "../utils/dom.js";
import { isSystemNotice } from "../utils/turns.js";
import { tools, getActiveToolSchemas, executeTool, onToolStart, onToolComplete, onToolError, hasTool, McpActiveTools } from "../tools/index.js";
import { registerAgentRunner, drainPendingNotifications, formatGroupedNotification, flushPendingNotifications } from "../tools/terminal/task-watcher.js";
import { addToolBadge, addThoughtTrace, addWakeupBadge, clearAIStream, updateAIStream, finalizeStopped, finalizeStalled } from "../components/chat-ui.js";
import { updateStreamingToolBadge, syncToolBadgeArgs } from "../components/chat-tool-badges.js";
import { saveStoredChats } from "../services/storage.js";
import { renderChatList } from "../components/side-panel.js";
import { sanitizeMessage } from "./sanitizer.js";
import { callChatModel } from "./chat-client.js";
import { extractThoughtAndContent } from "../components/renderer.js";
import { shouldCompact, compactSessionContext, compileWorkingMessages } from "./compactor.js";
import { isVerificationToolCall, shouldTriggerVerification, getVerificationPrompt } from "./verification-gate.js";
import { rightPanel } from "../components/right-panel.js";
import { terminalDrawer } from "../components/terminal-drawer.js";
import { finalizeTurnFilesChanged } from "../components/files-changed-bar.js";
import { formatCommentsForSystemPrompt } from "../services/file-comments.js";

function isPromissoryAnnouncement(text) {
    if (!text) return false;
    const trimmed = text.trim();
    if (trimmed.length === 0 || trimmed.length > 250) return false;

    // Ends with colon, e.g. "Okay! Ive found the issue, lemme fix properly:"
    if (/:\s*$/.test(trimmed)) return true;

    // Starts with promissory phrasing and contains action verbs
    const promissoryStart = /^(okay|ok|i see|i found|let me|lemme|now i will|i will|proceeding to|fixing|next step|next, i will|i'll)\b/i.test(trimmed);
    const actionIntent = /\b(fix|modify|update|edit|run|check|inspect|investigate|implement|proceed|apply)\b/i.test(trimmed);

    return promissoryStart && actionIntent;
}

const TITLE_SYSTEM_PROMPT = `\n\n<conversation_title_generation>
This is the first message of this conversation. You must generate a short, descriptive topic title for this chat (2 to 5 words, max 30 characters).
Return your response with a JSON object at the start:
{"chatname": "Short Topic Title"}
followed immediately by your normal response.
</conversation_title_generation>`;

/**
 * Orchestrates multi-turn AI reasoning, streaming, tool executions, and state updates.
 *
 * @param {string} userText
 * @param {HTMLElement} currentAIMessage
 * @param {string} chatId
 * @param {Array<Object>} [images]
 */
export async function runAgent(userText, currentAIMessage, chatId, images = [], badgeInfo = null, extraOptions = {}) {
    const genState = state.activeGenerations[chatId];
    if (!genState || genState.abortRequested) {
        finalizeStopped(currentAIMessage, Date.now(), false);
        return;
    }
    if (!genState.chatId) {
        genState.chatId = chatId;
    }

    const session = state.chatSessions[chatId];
    if (!session) return;

    if (!session.projectId && state.appMode === "build" && state.currentProjectId) {
        session.projectId = state.currentProjectId;
        session.mode = "build";
    }

    const modelSelect = document.getElementById("modelSelect");

    let userContent = userText;
    if (images && images.length > 0) {
        userContent = [
            { type: "text", text: userText || "Please analyze the attached image(s)." },
            ...images.map(img => ({
                type: "image_url",
                image_url: { url: img.dataUrl }
            }))
        ];
    }

    // Clean up any historical synthetic system notices so they never pollute session turns
    session.messages = session.messages.filter(m => !isSystemNotice(m));

    const userMsgObj = { role: "user", content: userContent };
    if (badgeInfo) {
        userMsgObj.isNotification = true;
        userMsgObj.badgeInfo = badgeInfo;
    }
    session.messages.push(userMsgObj);
    state.messages = session.messages;
    saveStoredChats();
    const isFirstUserTurn = session.messages.filter(m => m.role === "user").length === 1;

    let ephemeralServerDirective = isFirstUserTurn ? { ephemeral: TITLE_SYSTEM_PROMPT.trim() } : null;

    // Capture user IDE/Workspace runtime context (editor cursor position & terminal buffer)
    const runtimeContextDirectives = [];
    if (Array.isArray(extraOptions?.activatedSkills) && extraOptions.activatedSkills.length > 0) {
        const skillLines = extraOptions.activatedSkills.map(s => {
            const p = s.filePath || `~/.agents/skills/${s.id}/SKILL.md`;
            return `<skill name="${s.name || s.id}" path="${p}" />`;
        }).join("\n");
        runtimeContextDirectives.push({
            scope: "activated_skills",
            priority: "critical",
            instruction: `<activated_skills>\nThe user explicitly invoked the following skill(s) for this turn:\n${skillLines}\nYou MUST call \`read_file\` on the activated SKILL.md path(s) FIRST before answering.\n</activated_skills>`
        });
    }
    try {
        const editorCtx = rightPanel?.getEditorContext ? rightPanel.getEditorContext() : null;
        if (editorCtx && editorCtx.filePath) {
            let details = `Active File: "${editorCtx.filePath}" (${editorCtx.isEditing ? "user is actively editing" : "viewing"})`;
            if (editorCtx.cursor) {
                details += `\nCursor Position: Line ${editorCtx.cursor.line}, Column ${editorCtx.cursor.column} (Total lines: ${editorCtx.cursor.totalLines})`;
            }
            if (editorCtx.currentLineText) {
                details += `\nCurrent Line Content: ${editorCtx.currentLineText}`;
            }
            if (editorCtx.selectedText) {
                details += `\nUser Selected Text:\n"""\n${editorCtx.selectedText.slice(0, 1500)}\n"""`;
            }
            runtimeContextDirectives.push({
                scope: "user_editor_context",
                priority: "medium",
                instruction: `<system-context type="active-editor">\n${details}\n(The user is focused on this location; maintain awareness if discussing or modifying this file).\n</system-context>`
            });
        }
    } catch (_) {}

    try {
        const termCtx = terminalDrawer?.getTerminalContext ? terminalDrawer.getTerminalContext(35) : null;
        if (termCtx && termCtx.recentOutput) {
            runtimeContextDirectives.push({
                scope: "user_terminal_context",
                priority: "medium",
                instruction: `<system-context type="recent-terminal">\nStatus: ${termCtx.isOpen ? "Terminal window is currently OPEN/VISIBLE" : "Background terminal session"}\nSession: ${termCtx.title || termCtx.sessionId}\nRecent Output Buffer:\n\`\`\`\n${termCtx.recentOutput.slice(-2500)}\n\`\`\`\n(This is the user's live terminal output; consider this when diagnosing errors, test results, or CLI status).\n</system-context>`
            });
        }
    } catch (_) {}

    try {
        const fileCommentsDirective = formatCommentsForSystemPrompt(chatId);
        if (fileCommentsDirective) {
            runtimeContextDirectives.push({
                scope: "user_file_comments",
                priority: "high",
                instruction: fileCommentsDirective
            });
        }
    } catch (_) {}

    const selectedModel = session.model || (modelSelect ? modelSelect.value : "gemini-2.5-flash");
    const effectiveProvider = (modelSelect?.value === selectedModel && modelSelect?.selectedOptions?.[0]?.dataset?.provider)
        ? modelSelect.selectedOptions[0].dataset.provider
        : session.provider;
    let overallStartTime = Date.now();
    let hasRunTools = false;
    let emptyRetryUsed = false;
    let emptyAfterToolsRetries = 0;
    let thoughtContinuationRetries = 0;
    let promissoryRetries = 0;
    let todoContinueRetries = 0;
    let hasRunVerification = false;
    let verificationNudgeCount = 0;
    let invalidToolRetries = 0;
    let transientCorrectionNotice = null;
    let detachedStatusMessage = null;
    const fileReadCounts = new Map();
    const turnModifiedFiles = new Set();
    const initialChangesMap = new Map();
    try {
        const baseRes = await fetch(`/api/history/changes?chatId=${encodeURIComponent(chatId || "")}`);
        if (baseRes.ok) {
            const baseData = await baseRes.json();
            if (Array.isArray(baseData.files)) {
                for (const f of baseData.files) {
                    initialChangesMap.set(f.path, {
                        additions: f.additions || 0,
                        deletions: f.deletions || 0,
                        status: f.status || ""
                    });
                }
            }
        }
    } catch (_) {}

    logEvent("REQUEST_START", { chatId, model: selectedModel, userText, isFirstUserTurn });

    // Ensure active MCP tools are synchronized before the first model call if not yet loaded
    if (McpActiveTools.lastSynced === null && state.config?.Tools?.EnableMcp !== false) {
        try {
            await McpActiveTools.refresh();
        } catch (_) {}
    }

    const configuredRounds = state.config?.Agent?.MaxToolRounds;
    const maxRounds = (configuredRounds === 0 || configuredRounds === "0" || configuredRounds === "unlimited" || configuredRounds === undefined)
        ? Infinity
        : (Number(configuredRounds) > 0 ? Number(configuredRounds) : Infinity);
    let stageStatus = "Thinking";
    const statusTimer = setInterval(() => {
        if (currentAIMessage?._streamingToolBadges && currentAIMessage._streamingToolBadges.size > 0) {
            return; // Let updateStreamingToolBadge manage activity label during active tool streaming
        }
        const activityLabel = currentAIMessage.querySelector(".activity-label");
        if (activityLabel) {
            const sec = ((Date.now() - overallStartTime) / 1000).toFixed(1);
            activityLabel.textContent = `${stageStatus}... (${sec}s)`;
        }
    }, 100);

    try {
        for (let round = 0; round < maxRounds; round++) {
            if (genState.abortRequested) {
                finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                return;
            }

            // Automatic context compaction via model if conversation exceeds or is within 25k of native limit
            if (shouldCompact(session, { model: selectedModel })) {
                await compactSessionContext({
                    session,
                    currentAIMessage,
                    selectedModel,
                    genState,
                    overallStartTime
                });
                if (genState.abortRequested) {
                    finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                    return;
                }
            }

            stageStatus = round === 0 ? "Thinking" : `Synthesizing (round ${round + 1})`;
            if (round > 0 && currentAIMessage) {
                currentAIMessage.querySelectorAll(".thought-box").forEach(tb => {
                    if (tb.dataset.userToggled !== "open") {
                        tb.open = false;
                    }
                });
            }
            const activityLabel = currentAIMessage.querySelector(".activity-label");
            if (activityLabel) {
                const sec = ((Date.now() - overallStartTime) / 1000).toFixed(1);
                activityLabel.textContent = `${stageStatus}... (${sec}s)`;
            }

            const activeTools = getActiveToolSchemas(session);

            let response;
            try {
                if (genState.abortRequested) {
                    finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                    return;
                }
                if (round > 0) {
                    const pending = drainPendingNotifications(chatId);
                    if (pending.length > 0) {
                        const grouped = formatGroupedNotification(pending);
                        if (grouped) {
                            const lastMsg = session.messages[session.messages.length - 1];
                            if (lastMsg && lastMsg.role === "tool") {
                                lastMsg.content = `${lastMsg.content}\n\n${grouped.text}`;
                            } else {
                                ephemeralServerDirective = {
                                    scope: "background_notifications",
                                    priority: "high",
                                    instruction: grouped.text
                                };
                            }
                            if (currentAIMessage) {
                                addWakeupBadge(currentAIMessage, grouped.badgeInfo);
                            }
                        }
                    }
                }
                const workingMessages = compileWorkingMessages(session);
                const directivesToInclude = [];
                if (ephemeralServerDirective) {
                    directivesToInclude.push(ephemeralServerDirective);
                    ephemeralServerDirective = null; // consume single-round directive
                }
                if (runtimeContextDirectives.length > 0 && round === 0) {
                    directivesToInclude.push(...runtimeContextDirectives);
                }
                if (transientCorrectionNotice) {
                    directivesToInclude.push(transientCorrectionNotice);
                    transientCorrectionNotice = null; // consume single-round correction
                }

                const currentSystemServer = directivesToInclude.length === 1
                    ? directivesToInclude[0]
                    : (directivesToInclude.length > 1 ? directivesToInclude : null);

                const isStreamingEnabled = state.config?.Agent?.StreamResponse !== false;
                response = await callChatModel(workingMessages, {
                    model: selectedModel,
                    provider: effectiveProvider,
                    tools: activeTools,
                    signal: genState?.abortController?.signal,
                    system_server: currentSystemServer,
                    onChunk: isStreamingEnabled ? (chunk, accumulated) => {
                        if (currentAIMessage && !genState.abortRequested) {
                            updateAIStream(currentAIMessage, accumulated, false, overallStartTime, hasRunTools);
                        }
                    } : undefined,
                    onToolChunk: isStreamingEnabled ? (toolData) => {
                        if (currentAIMessage && !genState.abortRequested) {
                            const tName = toolData.name || "";
                            if (["write_file", "create_file", "write_to_file", "save_file"].includes(tName)) {
                                stageStatus = "Writing file";
                            } else if (["replace_file_content", "edit_file", "search_and_replace", "multi_replace_file_content", "replace_in_file", "str_replace"].includes(tName)) {
                                stageStatus = "Editing file";
                            } else if (tName) {
                                stageStatus = `Running ${tName}`;
                            }
                            updateStreamingToolBadge(currentAIMessage, toolData, overallStartTime);
                        }
                    } : undefined
                });
            } catch (err) {
                if (genState.abortRequested || err.name === "AbortError" || err.message === "Generation stopped by user") {
                    finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                    const partialText = currentAIMessage?.dataset?.rawText || "";
                    if (partialText && session) {
                        const existingLast = session.messages[session.messages.length - 1];
                        if (existingLast && existingLast.role === "assistant") {
                            existingLast.content = partialText;
                        } else {
                            session.messages.push({
                                role: "assistant",
                                content: partialText
                            });
                        }
                        state.messages = session.messages;
                        saveStoredChats();
                    }
                    return;
                }
                if (err.isStall || err.isDropped || err.name === "StreamStallError" || err.name === "StreamDroppedError") {
                    finalizeStalled(currentAIMessage, overallStartTime, hasRunTools, err);
                    const partialText = err.partialText || currentAIMessage?.dataset?.rawText || "";
                    if (partialText && session) {
                        const existingLast = session.messages[session.messages.length - 1];
                        if (existingLast && existingLast.role === "assistant") {
                            existingLast.content = partialText;
                        } else {
                            session.messages.push({
                                role: "assistant",
                                content: partialText
                            });
                        }
                        state.messages = session.messages;
                        saveStoredChats();
                        renderChatList();
                    }
                    return;
                }
                // Emergency context compaction if upstream model rejects due to genuine context window limits
                if (/prompt exceeds max length|context length|context window|too many tokens|token limit|maximum context|1214/i.test(err.message || "")) {
                    logEvent("CONTEXT_LIMIT_TRIGGER_COMPACT", { round, model: selectedModel, error: err.message });
                    const compacted = await compactSessionContext({
                        session,
                        currentAIMessage,
                        selectedModel,
                        genState,
                        overallStartTime
                    });
                    if (compacted && !genState.abortRequested) {
                        try {
                            stageStatus = `Synthesizing (round ${round + 1})`;
                            const workingMessagesRetry = compileWorkingMessages(session);
                            if (transientCorrectionNotice) {
                                workingMessagesRetry.push(transientCorrectionNotice);
                            }
                            const isStreamingEnabledRetry = state.config?.Agent?.StreamResponse !== false;
                            response = await callChatModel(workingMessagesRetry, {
                                model: selectedModel,
                                provider: effectiveProvider,
                                tools: activeTools,
                                signal: genState?.abortController?.signal,
                                onChunk: isStreamingEnabledRetry ? (chunk, accumulated) => {
                                    if (currentAIMessage && !genState.abortRequested) {
                                        updateAIStream(currentAIMessage, accumulated, false, overallStartTime, hasRunTools);
                                    }
                                } : undefined,
                                onToolChunk: isStreamingEnabledRetry ? (toolData) => {
                                    if (currentAIMessage && !genState.abortRequested) {
                                        const tName = toolData.name || "";
                                        if (["write_file", "create_file", "write_to_file", "save_file"].includes(tName)) {
                                            stageStatus = "Writing file";
                                        } else if (["replace_file_content", "edit_file", "search_and_replace", "multi_replace_file_content", "replace_in_file", "str_replace"].includes(tName)) {
                                            stageStatus = "Editing file";
                                        } else if (tName) {
                                            stageStatus = `Running ${tName}`;
                                        }
                                        updateStreamingToolBadge(currentAIMessage, toolData, overallStartTime);
                                    }
                                } : undefined
                            });
                        } catch (retryErr) {
                            logEvent("CHAT_CALL_RETRY_ERROR", { round, model: selectedModel, error: String(retryErr && retryErr.message || retryErr) });
                            throw retryErr;
                        }
                    } else {
                        throw err;
                    }
                } else {
                    logEvent("CHAT_CALL_ERROR", { round, model: selectedModel, error: String(err && err.message || err) });
                    throw err;
                }
            }

            if (genState.abortRequested) {
                finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                return;
            }

            const rawAssistantMessage = response?.message;
            if (!rawAssistantMessage) {
                logEvent("NO_ASSISTANT_MESSAGE", { round, model: selectedModel, rawResponsePreview: JSON.stringify(response).slice(0, 300) });
                throw new Error("Model returned no message");
            }

            const assistantMessage = sanitizeMessage(rawAssistantMessage);
            session.messages.push(assistantMessage);
            state.messages = session.messages;
            saveStoredChats();

            const toolCalls = assistantMessage.tool_calls || [];
            let roundText = extractText(response);

            // Strip conversation title JSON if present in any round
            if (roundText) {
                const extractedTitle = extractChatTitleAndContent(roundText);
                if (extractedTitle.title) {
                    const firstUserMsg = session.messages && session.messages.find(m => m.role === "user");
                    const firstUserText = (firstUserMsg && typeof firstUserMsg.content === "string") ? firstUserMsg.content.trim() : (userText || "").trim();
                    const isDefaultTitle = !session.title || session.title === "New Chat" || session.title === "Conversation" || session.title.startsWith(firstUserText.slice(0, 30));
                    if (isDefaultTitle) {
                        session.title = extractedTitle.title.slice(0, 36);
                    }
                    roundText = extractedTitle.content;
                }
                assistantMessage.content = roundText;
                state.messages = session.messages;
                saveStoredChats();
                renderChatList();
            }

            logEvent("ROUND_COMPLETE", {
                round,
                chatId,
                model: selectedModel,
                roundTextLength: roundText.length,
                toolCallCount: toolCalls.length
            });

            if (toolCalls.length === 0) {
                transientCorrectionNotice = null;
                invalidToolRetries = 0;

                let finalDisplay = roundText.trim();

                // If the response is purely reasoning/thinking with no answer content,
                // route to activity thought trace and prompt the model via system_server to proceed with action
                const { thoughtHtml, content: actualContent } = extractThoughtAndContent(finalDisplay);
                const hasVisibleAnswer = Boolean(actualContent && actualContent.trim());
                if (thoughtHtml && !hasVisibleAnswer && thoughtContinuationRetries < 3 && (maxRounds === Infinity || round < maxRounds - 1)) {
                    thoughtContinuationRetries++;
                    logEvent("THOUGHT_CONTINUATION", { round, model: selectedModel, attempt: thoughtContinuationRetries });
                    addThoughtTrace(currentAIMessage, finalDisplay);
                    clearAIStream(currentAIMessage);
                    ephemeralServerDirective = {
                        scope: "thought_continuation",
                        instruction: "Thought trace completed without tool execution. Proceed with the required action or state your final response."
                    };
                    continue;
                }

                // If the model merely announced an action intent without calling tools
                // (e.g. "Okay! Ive found the issue, lemme fix properly:" or "Please wait for the output..."), route to activity trace and continue
                const isPromissory = isPromissoryAnnouncement(finalDisplay);
                const isPassiveWaitingNotice = /please wait|waiting for (the )?output|task is (still )?running/i.test(finalDisplay);
                if ((isPromissory || isPassiveWaitingNotice) && (hasRunTools || round > 0) && round < 10 && promissoryRetries < 3) {
                    promissoryRetries++;
                    logEvent("PROMISSORY_CONTINUE", { round, model: selectedModel, text: finalDisplay });
                    addThoughtTrace(currentAIMessage, finalDisplay);
                    clearAIStream(currentAIMessage);
                    ephemeralServerDirective = {
                        scope: "promissory_continuation",
                        priority: "high",
                        instruction: isPassiveWaitingNotice
                            ? "The task was automatically backgrounded because it exceeded 10s without exit code. Do not tell the user to wait or stop; continue immediately with your next step, inspect other files, or proceed with your plan."
                            : "Do not announce intent. Execute the tool action immediately in this turn."
                    };
                    continue;
                }

                // Autonomous Task Loop (Build Mode / Planned Tasks Engine):
                // If the session has planned todos with incomplete items, and the model merely summarized
                // intermediate progress without asking a user question or calling further tools,
                // route the intermediate synthesis to thought trace and automatically drive the next planned task.
                const hasActiveTodos = Array.isArray(session.todos) && session.todos.length > 0;
                const activeOrPendingTask = hasActiveTodos
                    ? (session.todos.find(t => t.status === "in_progress") || session.todos.find(t => t.status === "pending"))
                    : null;
                const isQuestionOrApproval = /(\?|confirm\b|what would you like|do you want me to|should i\b|which option)/i.test(finalDisplay);

                if (activeOrPendingTask && !isQuestionOrApproval && (hasRunTools || round > 0) && todoContinueRetries < 20 && (maxRounds === Infinity || round < maxRounds - 1)) {
                    todoContinueRetries++;
                    logEvent("BUILD_TODO_CONTINUE", { round, model: selectedModel, task: activeOrPendingTask.content });
                    if (finalDisplay) {
                        addThoughtTrace(currentAIMessage, finalDisplay);
                        clearAIStream(currentAIMessage);
                    }
                    ephemeralServerDirective = {
                        scope: "task_progression",
                        priority: "high",
                        instruction: `<system-context type="build-mode-task">Proceed with the next planned task: "${activeOrPendingTask.content}". Update your plan status with write_todos and execute the necessary tool actions.</system-context>`
                    };
                    continue;
                }

                // Build Mode Pre-Done Verification Gate:
                // If all planned tasks are completed, verify changes via tests/linters before final conclusion
                if (shouldTriggerVerification({
                    session,
                    isBuildMode: state.appMode === "build" || session.mode === "build",
                    hasRunVerification,
                    verificationNudgeCount,
                    hasRunTools
                })) {
                    verificationNudgeCount++;
                    hasRunVerification = true;
                    logEvent("BUILD_VERIFICATION_GATE", { round, model: selectedModel });
                    if (finalDisplay) {
                        addThoughtTrace(currentAIMessage, finalDisplay);
                        clearAIStream(currentAIMessage);
                    }
                    ephemeralServerDirective = {
                        scope: "verification_gate",
                        priority: "critical",
                        instruction: getVerificationPrompt()
                    };
                    continue;
                }

                // If model returns an empty completion after tools have executed:
                // Remove the empty assistant message so it doesn't pollute history,
                // and re-send the tool results to the model before the empty call happened.
                if (hasRunTools && !hasVisibleAnswer && emptyAfterToolsRetries < 2) {
                    emptyAfterToolsRetries++;
                    logEvent("EMPTY_AFTER_TOOLS_RETRY", { model: selectedModel, round, attempt: emptyAfterToolsRetries });

                    // Pop the empty assistant message off session.messages
                    if (session.messages.length > 0 && session.messages[session.messages.length - 1].role === "assistant") {
                        session.messages.pop();
                    }

                    if (emptyAfterToolsRetries === 1) {
                        // First retry: silently re-send the tool results directly as they were before the empty call
                        stageStatus = "Re-synthesizing tool results";
                        state.messages = session.messages;
                        saveStoredChats();
                        continue;
                    } else {
                        // Second retry: nudge model to write the summary if it was unsure
                        stageStatus = "Synthesizing final answer";
                        ephemeralServerDirective = {
                            scope: "tool_synthesis",
                            priority: "high",
                            instruction: "All requested tool actions have finished executing. Please provide a clear summary of the results and your final answer."
                        };
                        continue;
                    }
                }

                if (!emptyRetryUsed && !hasVisibleAnswer) {
                    if (detachedStatusMessage) {
                        finalDisplay = detachedStatusMessage;
                    } else {
                        emptyRetryUsed = true;
                        logEvent("EMPTY_REPLY_RETRY", { model: selectedModel, userText, round, hasRunTools });
                        const retryPrompt = hasRunTools
                            ? "All requested tool actions have finished executing. Please provide a clear summary of the results and your final answer."
                            : "Your previous reply contained reasoning but no final answer. Provide an immediate direct answer or perform the required tool action.";
                        ephemeralServerDirective = {
                            scope: "empty_retry",
                            priority: "high",
                            instruction: retryPrompt
                        };
                        continue;
                    }
                }

                if (!hasVisibleAnswer && !hasRunTools) {
                    if (thoughtHtml) {
                        finalDisplay = "*(Thinking completed without response text)*";
                    } else {
                        const err = new Error("Model returned an empty response.");
                        err.statusCode = 204;
                        throw err;
                    }
                }

                if (finalDisplay.length === 0 && detachedStatusMessage) {
                    finalDisplay = detachedStatusMessage;
                }

                logEvent("REQUEST_FINAL", {
                    chatId,
                    model: selectedModel,
                    userText,
                    hasRunTools,
                    finalTextLength: finalDisplay.length,
                    elapsedSeconds: ((Date.now() - overallStartTime) / 1000).toFixed(1)
                });
                await updateAIStream(currentAIMessage, finalDisplay, true, overallStartTime, hasRunTools);
                await finalizeTurnFilesChanged(session, currentAIMessage, turnModifiedFiles, initialChangesMap);
                session.updatedAt = Date.now();
                state.messages = session.messages;
                saveStoredChats();
                setTimeout(() => flushPendingNotifications(chatId), 50);
                return;
            }

            // Context Fixer: Check for unknown, malformed, or hallucinated tool calls
            const invalidCalls = toolCalls.filter(call => {
                const name = call.function?.name;
                return !name || typeof name !== "string" || !hasTool(name);
            });

            if (invalidCalls.length > 0 && invalidToolRetries < 3) {
                invalidToolRetries++;
                const unknownNames = invalidCalls.map(c => c.function?.name || "unnamed").join(", ");
                logEvent("INVALID_TOOL_SILENT_RETRY", {
                    round,
                    attempt: invalidToolRetries,
                    unknownTools: unknownNames,
                    model: selectedModel
                });

                // Remove the corrupted assistant turn from context so it never pollutes conversation history
                if (session.messages.length > 0 && session.messages[session.messages.length - 1] === assistantMessage) {
                    session.messages.pop();
                    state.messages = session.messages;
                    saveStoredChats();
                }

                const availableToolsList = tools.map(t => t.function?.name).filter(Boolean).join(", ");
                transientCorrectionNotice = {
                    scope: "tool_correction",
                    priority: "high",
                    instruction: `Tool "${unknownNames}" is not recognized or cannot be run. Available tools: ${availableToolsList}. Please retry using a valid tool from the list with its expected parameters, or reply directly if no tool is required.`
                };

                stageStatus = `Retrying tool call (${invalidToolRetries}/3)`;
                continue;
            }

            // All tool calls are valid (or 3 retries were exhausted); clean up any temporary correction notice
            transientCorrectionNotice = null;
            if (invalidCalls.length === 0) {
                invalidToolRetries = 0;
            }

            hasRunTools = true;
            emptyRetryUsed = false;
            emptyAfterToolsRetries = 0;

            // Auto-collapse thought box when tools begin executing
            if (currentAIMessage) {
                currentAIMessage.querySelectorAll(".thought-box").forEach(tb => {
                    if (tb.dataset.userToggled !== "open") {
                        tb.open = false;
                    }
                });
            }

            // Render live intermediate reasoning along the timeline line
            if (roundText && roundText.trim()) {
                addThoughtTrace(currentAIMessage, roundText);
                // The intermediate text is now rendered inside the activity area (above final-content).
                // Clear any text already streamed into final-content so it does not appear
                // duplicated at the bottom below the active tool-call badges.
                clearAIStream(currentAIMessage);
            }

            const calls = toolCalls.slice(0, MAX_TOOLS_PER_ROUND);

            for (let i = 0; i < calls.length; i++) {
                if (genState.abortRequested) {
                    finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                    return;
                }

                const call = calls[i];
                const toolName = call.function?.name;
                let args = {};
                const rawArgs = call.function?.arguments;

                if (typeof rawArgs === "object" && rawArgs !== null) {
                    args = { ...rawArgs };
                } else if (typeof rawArgs === "string") {
                    const trimmed = rawArgs.trim();
                    try {
                        args = JSON.parse(trimmed || "{}");
                    } catch (_) {
                        // Recovery 1: Strip trailing commas before closing braces/brackets
                        try {
                            const cleaned = trimmed.replace(/,\s*([}\]])/g, "$1");
                            args = JSON.parse(cleaned);
                        } catch (_) {
                            // Recovery 2: Sanitize raw newlines inside string literals
                            try {
                                const cleanedNewlines = trimmed
                                    .replace(/,\s*([}\]])/g, "$1")
                                    .replace(/(?<!\\)\r?\n/g, "\\n");
                                args = JSON.parse(cleanedNewlines);
                            } catch (_) {
                                // Recovery 3: Regex key-value extraction for malformed JSON
                                const extracted = {};
                                const regex = /["']?([a-zA-Z0-9_\-]+)["']?\s*:\s*(?:"([^"]*)"|'([^']*)'|([^,}\s]+))/g;
                                let m;
                                while ((m = regex.exec(trimmed)) !== null) {
                                    const key = m[1];
                                    let val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
                                    if (val === "true") val = true;
                                    else if (val === "false") val = false;
                                    else if (!isNaN(Number(val)) && val !== "") val = Number(val);
                                    extracted[key] = val;
                                }
                                args = Object.keys(extracted).length > 0 ? extracted : { _unparsed: trimmed };
                            }
                        }
                    }
                }

                // Unwrap nested function call wrappers e.g. {"arguments": {"command": "..."}}
                if (args.arguments && typeof args.arguments === "object" && args.arguments !== null) {
                    args = { ...args.arguments, ...args };
                }
                if (args.parameters && typeof args.parameters === "object" && args.parameters !== null) {
                    args = { ...args.parameters, ...args };
                }
                if (args.input && typeof args.input === "object" && args.input !== null) {
                    args = { ...args.input, ...args };
                }

                stageStatus = `Running ${toolName}`;
                let badgeEl = currentAIMessage._streamingToolBadges?.get(call.id || String(i));
                if (!badgeEl && currentAIMessage._streamingToolBadges) {
                    badgeEl = currentAIMessage._streamingToolBadges.get(String(i));
                }
                if (badgeEl) {
                    syncToolBadgeArgs(badgeEl, toolName, args);
                } else {
                    badgeEl = addToolBadge(currentAIMessage, toolName, args);
                }

                let result;
                const filePath = args.path || args.AbsolutePath || args.file_path || args.target_file;
                if (toolName === "read_file" && filePath) {
                    const start = args.start_line !== undefined ? args.start_line : args.StartLine;
                    const end = args.end_line !== undefined ? args.end_line : args.EndLine;
                    const offset = args.content_offset !== undefined ? args.content_offset : (args.ContentOffset !== undefined ? args.ContentOffset : args.offset);
                    // Track per slice so pagination (e.g. lines 1-400 vs 401-800 or offset) is never falsely blocked
                    const sliceKey = `${filePath}:${args.action || "read"}:${start || 1}:${end || "all"}:${offset || 0}`;
                    const count = (fileReadCounts.get(sliceKey) || 0) + 1;
                    fileReadCounts.set(sliceKey, count);
                    if (count > 5) {
                        result = {
                            path: filePath,
                            status: "already_inspected",
                            note: `[Anti-Loop Notice]: The exact same slice of "${filePath}" (lines ${start || 1}–${end || "end"}) has already been read ${count - 1} times previously in this session without modifications. Its contents are available in your conversation context. Do NOT re-read the identical slice; proceed with your edits or actions.`
                        };
                    }
                } else if (toolName === "write_file" || toolName === "search_and_replace") {
                    if (filePath) {
                        for (const key of fileReadCounts.keys()) {
                            if (key.startsWith(filePath + ":")) fileReadCounts.delete(key);
                        }
                    }
                }

                const isInteractivePrompt = (toolName === "ask_question" || toolName === "ask_questions");
                if (isInteractivePrompt) {
                    stageStatus = "Waiting for your input";
                }
                const pauseStart = Date.now();

                try {
                    if (!result) {
                        result = await executeTool(toolName, args, badgeEl, genState);
                    } else {
                        onToolStart(toolName, args, badgeEl);
                        onToolComplete(toolName, args, badgeEl, result);
                    }
                    if (isInteractivePrompt) {
                        overallStartTime += (Date.now() - pauseStart);
                    }
                    if (result && (result.detached || result.status === "scheduled_detached")) {
                        detachedStatusMessage = result.status_message || detachedStatusMessage || (args.status_message || args.message || args.messege);
                    }
                    if (result && !result.error) {
                        const p = args.path || args.AbsolutePath || args.target_file || args.file_path || args.TargetFile;
                        if (p && typeof p === "string") {
                            const editingTools = ["write_file", "replace_file_content", "multi_replace_file_content", "edit_file", "search_and_replace"];
                            if (editingTools.includes(toolName)) {
                                turnModifiedFiles.add(p);
                                try {
                                    if (typeof window !== "undefined") {
                                        window.dispatchEvent(new CustomEvent("workspace-files-changed", { detail: { path: p, tool: toolName } }));
                                    }
                                } catch (_) {}
                            }
                        }
                    }
                    if (isVerificationToolCall(toolName, args)) {
                        hasRunVerification = true;
                    }
                    if (genState.abortRequested) {
                        // Fill synthetic cancelled results for remaining tool calls
                        const remainingCalls = calls.slice(i + 1);
                        for (const remainingCall of remainingCalls) {
                            session.messages.push({
                                role: "tool",
                                tool_call_id: remainingCall.id,
                                name: remainingCall.function?.name,
                                content: JSON.stringify({ error: "Execution cancelled by user" })
                            });
                        }
                        state.messages = session.messages;
                        saveStoredChats();
                        finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                        return;
                    }
                    logEvent("TOOL_RESULT", { toolName, args, resultPreview: JSON.stringify(result).slice(0, 500) });
                    session.messages.push({
                        role: "tool",
                        tool_call_id: call.id,
                        name: toolName,
                        content: formatToolResult(result)
                    });
                    // If the tool result contains image data (e.g. read_file of an image),
                    // add a user message with the image_url content block so the model can see it.
                    // Tool results are role: "tool" with string content — they cannot carry images.
                    if (result && result.type === "image" && result.data_url) {
                        session.messages.push({
                            role: "user",
                            content: [
                                { type: "text", text: `<system-context type="tool-image" tool="${toolName}">${result.path || "image"}</system-context>` },
                                { type: "image_url", image_url: { url: result.data_url } }
                            ]
                        });
                    }
                    state.messages = session.messages;
                    saveStoredChats();

                    // DETACH IMMEDIATELY: Conclude this conversational turn cleanly so the user can interact freely
                    if (result && (result.detached || result.status === "scheduled_detached")) {
                        const finalMsg = result.status_message 
                            || (args.status_message || args.message || args.messege)
                            || (args.reason ? `The task is running in the background (${args.reason}). I will keep a watch on it and notify you when finished; until then you can do other tasks or close the window.` : null)
                            || detachedStatusMessage
                            || (roundText && roundText.trim() ? roundText.trim() : null)
                            || "The task is running in the background. I will keep a watch on it and notify you when it finishes; until then you can do other tasks or close the window.";

                        // Fill synthetic results for any remaining tool calls in this batch if any
                        const remainingCalls = calls.slice(i + 1);
                        for (const remainingCall of remainingCalls) {
                            session.messages.push({
                                role: "tool",
                                tool_call_id: remainingCall.id,
                                name: remainingCall.function?.name,
                                content: JSON.stringify({ status: "detached" })
                            });
                        }

                        // Conclude assistant turn with the final status message
                        session.messages.push({
                            role: "assistant",
                            content: finalMsg
                        });
                        session.updatedAt = Date.now();
                        state.messages = session.messages;
                        saveStoredChats();

                        logEvent("DETACHED_TURN_CONCLUDED", {
                            chatId,
                            toolName,
                            finalMsg
                        });

                        await updateAIStream(currentAIMessage, finalMsg, true, overallStartTime, true);
                        await finalizeTurnFilesChanged(session, currentAIMessage, turnModifiedFiles, initialChangesMap);
                        return;
                    }
                } catch (error) {
                    if (genState.abortRequested || error.message === "Generation stopped by user") {
                        // Push synthetic cancelled results for the current tool and any remaining ones
                        // so the message history stays structurally valid (assistant N tool_calls = N tool results)
                        const remainingCalls = calls.slice(i);
                        for (const remainingCall of remainingCalls) {
                            session.messages.push({
                                role: "tool",
                                tool_call_id: remainingCall.id,
                                name: remainingCall.function?.name,
                                content: JSON.stringify({ error: "Execution cancelled by user" })
                            });
                        }
                        state.messages = session.messages;
                        saveStoredChats();
                        if (turnModifiedFiles.size > 0) {
                            await finalizeTurnFilesChanged(session, currentAIMessage, turnModifiedFiles, initialChangesMap);
                        }
                        finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                        return;
                    }
                    onToolError(toolName, badgeEl, error);
                    logEvent("TOOL_ERROR", { toolName, args, error: String(error && error.message || error) });
                    session.messages.push({
                        role: "tool",
                        tool_call_id: call.id,
                        name: toolName,
                        content: JSON.stringify({ error: error.message })
                    });
                    state.messages = session.messages;
                    saveStoredChats();
                }
            }

            if (genState.abortRequested) {
                if (turnModifiedFiles.size > 0) {
                    await finalizeTurnFilesChanged(session, currentAIMessage, turnModifiedFiles, initialChangesMap);
                }
                finalizeStopped(currentAIMessage, overallStartTime, hasRunTools);
                return;
            }

            if (toolCalls.length > MAX_TOOLS_PER_ROUND) {
                const overflowCalls = toolCalls.slice(MAX_TOOLS_PER_ROUND);
                for (const extraCall of overflowCalls) {
                    session.messages.push({
                        role: "tool",
                        tool_call_id: extraCall.id,
                        name: extraCall.function?.name,
                        content: JSON.stringify({ error: `Maximum of ${MAX_TOOLS_PER_ROUND} tool calls per round reached.` })
                    });
                }
            }

            if (currentAIMessage && currentAIMessage._streamingToolBadges) {
                currentAIMessage._streamingToolBadges.clear();
            }
        }

        logEvent("MAX_TOOL_ROUNDS_REACHED", { model: selectedModel, userText });
        await updateAIStream(currentAIMessage, "*(Max reasoning rounds reached)*", true, overallStartTime, true);
        await finalizeTurnFilesChanged(session, currentAIMessage, turnModifiedFiles, initialChangesMap);
    } finally {
        clearInterval(statusTimer);
        transientCorrectionNotice = null;
    }
}

// Register runner callback with task watcher for autonomous wake-up turns
registerAgentRunner(runAgent);

