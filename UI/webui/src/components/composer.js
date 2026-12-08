/* =========================================================
   COMPOSER, SEND BUTTON & GENERATION CONTROLLER
   Manages message dispatch, streaming lifecycle, and user input
   ========================================================= */
import { state } from "../state.js";
import { logEvent } from "../utils/logger.js";
import { renderIcons } from "../utils/icons.js";
import { createNewChatSession, saveStoredChats, saveCurrentChatState } from "../services/storage.js";
import { runAgent } from "../services/agent.js";
import { startServerAgent, stopServerAgent } from "../agent/agent-bridge.js";
import { createAIMessageShell, forceReengageAutoScroll, requestScrollToBottom, attachUserMessageCollapse } from "./chat-ui.js";
import { hideMobileActions } from "./context-menu.js";
import { renderChatList } from "./side-panel.js";
import { showErrorRecoveryPopup } from "./error-recovery.js";
import { escapeHTML } from "../utils/dom.js";
import { chatbox, setStartPageMode } from "./chatbox.js";
import { updateModelPickerDisplay } from "./model-picker.js";
import { 
    getActiveSkills, 
    getAllKnownSkills,
    fetchSkills,
    clearActiveSkills, 
    parseOnTextSkills, 
    formatMessageWithSkillHighlights, 
    buildSkillsSystemPrompt,
    buildAvailableSkillsIndexPrompt
} from "./skills-menu.js";
import {
    formatMessageWithInlineEntities,
    extractEntitiesFromText,
    cleanPromptText
} from "./inline-entity.js";
import {
    stagedAttachments,
    isImageFile,
    formatFileSize,
    downscaleImage,
    clearStagedAttachments,
    getStagedAttachments,
    openImageLightbox,
    renderStagedAttachments,
    addImageFiles,
    addDocumentFiles
} from "./composer-attachments.js";

export {
    chatbox,
    stagedAttachments,
    isImageFile,
    formatFileSize,
    downscaleImage,
    clearStagedAttachments,
    getStagedAttachments,
    openImageLightbox,
    renderStagedAttachments,
    addImageFiles,
    addDocumentFiles
};

export function updateSendButtonState(active) {
    chatbox.setGenerating(active);
}

export function stopChatGeneration(chatId) {
    import("./chat-question-prompt.js").then(({ dismissQuestionPrompt }) => {
        dismissQuestionPrompt("Generation stopped");
    }).catch(() => {});
    if (state.appMode === "build") {
        stopServerAgent(chatId);
    }
    const genState = state.activeGenerations[chatId];
    if (!genState || !genState.isGenerating) return;

    genState.abortRequested = true;
    logEvent("STOP_REQUESTED_BY_USER", { chatId });

    if (genState.abortController) {
        try {
            genState.abortController.abort();
        } catch (e) {}
    }

    if (typeof genState.sleepResolve === "function") {
        genState.sleepResolve();
        genState.sleepResolve = null;
    }
}

export async function send() {
    hideMobileActions();

    if (state.currentChatId && state.activeGenerations[state.currentChatId]?.isGenerating) {
        stopChatGeneration(state.currentChatId);
        return;
    }

    const input = document.getElementById("input");
    const chat = document.getElementById("chat");
    if (!input || !chat) return;

    const rawText = input.value.trim();
    const hasAttachments = stagedAttachments.length > 0;
    if (!rawText && !hasAttachments) return;

    setStartPageMode(false);

    const currentAttachments = clearStagedAttachments();
    renderStagedAttachments();

    chatbox.clearInput();

    // Parse on-text skills and inline entities from the message
    const { skills: onTextSkills, cleanText } = parseOnTextSkills(rawText);
    const { elements: inlineElements, skills: inlineSkills } = extractEntitiesFromText(rawText);

    // Merge all skills (on-text + inline + persistent)
    const skillsMap = new Map();
    for (const s of getActiveSkills()) {
        skillsMap.set(s.id, s);
    }
    for (const s of onTextSkills) {
        skillsMap.set(s.id, s);
    }
    for (const s of inlineSkills) {
        skillsMap.set(s.id, s);
    }
    const mergedSkills = Array.from(skillsMap.values());
    clearActiveSkills();

    // -------------------------------------------------------------
    // RENDER USER MESSAGE BUBBLE:
    // Layout: On top of prompt bubble: (icon) doc name
    // Directly under: (image preview)
    // Inline in prompt text: [icon][element/skill](highlight)
    // -------------------------------------------------------------
    const userDiv = document.createElement("div");
    userDiv.className = "message user";

    const docs = currentAttachments.filter(a => a.type === "document");
    const images = currentAttachments.filter(a => a.type === "image");
    const attachedElements = currentAttachments.filter(a => a.type === "element");

    // Combine any attached elements with inline elements
    const allElementsMap = new Map();
    for (const el of attachedElements) {
        allElementsMap.set(el.name.toLowerCase(), el);
    }
    for (const el of inlineElements) {
        allElementsMap.set(el.name.toLowerCase(), el);
    }
    const allElements = Array.from(allElementsMap.values());

    let docsHtml = "";
    if (docs.length > 0) {
        docsHtml = `<div class="msg-bubble-docs">` + docs.map(d => `
            <div class="msg-doc-pill">
                <i data-lucide="file-text"></i>
                <span class="msg-doc-name" title="${d.name}">${d.name}</span>
                <span class="msg-doc-size">${formatFileSize(d.size)}</span>
            </div>
        `).join("") + `</div>`;
    }

    let imgsHtml = "";
    if (images.length > 0) {
        imgsHtml = `<div class="msg-bubble-images">` + images.map(img => `
            <div class="msg-img-card" data-full-img="${img.dataUrl}">
                <img src="${img.dataUrl}" alt="${img.name}">
            </div>
        `).join("") + `</div>`;
    }

    // Format message text with universal inline entity chips: [icon][text](background highlight)
    const missingSkillChips = mergedSkills
        .filter(s => s && s.id && !rawText.includes(`[${s.id}]`) && !rawText.includes(`[skill:${s.id}]`))
        .map(s => `[skill:${s.id}]`);
    const baseDisplayText = rawText || (allElements.length > 0 ? `[${allElements[0].name}]` : "");
    const displayText = missingSkillChips.length > 0
        ? `${missingSkillChips.join(" ")}${baseDisplayText ? " " + baseDisplayText : ""}`
        : baseDisplayText;
    const formattedText = formatMessageWithInlineEntities(displayText, mergedSkills);
    const textHtml = formattedText ? `<div class="msg-bubble-text">${formattedText}</div>` : "";

    userDiv.innerHTML = `
        <div class="user-bubble-content">
            ${docsHtml}
            ${imgsHtml}
            ${textHtml}
        </div>
    `;

    userDiv.dataset.rawText = displayText || (images.length > 0 ? "Attached image" : "Attached document");
    chat.appendChild(userDiv);
    renderIcons(userDiv);
    attachUserMessageCollapse(userDiv);
    forceReengageAutoScroll(chat);

    // Attach click listener for image lightbox
    userDiv.querySelectorAll(".msg-img-card").forEach(card => {
        card.addEventListener("click", () => {
            const fullImg = card.dataset.fullImg;
            if (fullImg) openImageLightbox(fullImg);
        });
    });

    let targetChatId = state.currentChatId;
    if (!targetChatId || !state.chatSessions[targetChatId]) {
        targetChatId = createNewChatSession(cleanText || rawText || "New chat with attachments");
    } else {
        saveCurrentChatState();
    }

    const session = state.chatSessions[targetChatId];
    const baseSysPrompt = state.activeSystemPrompt || "";

    // Progressive disclosure: inject lightweight index of all skills + any explicitly activated skills
    if (session && Array.isArray(session.messages)) {
        if (session.messages[0]?.role !== "system") {
            session.messages.unshift({ role: "system", content: baseSysPrompt });
        }
        let knownSkills = getAllKnownSkills();
        if (knownSkills.length === 0) {
            try { knownSkills = await fetchSkills(); } catch (_) {}
        }
        const modelSelectEl = document.getElementById("modelSelect");
        const activeModelOpt = modelSelectEl?.selectedOptions?.[0];
        const activeModelId = session?.model || modelSelectEl?.value || "gemini-2.5-flash";
        const activeModelName = (activeModelOpt && activeModelOpt.value === activeModelId && activeModelOpt.textContent)
            ? activeModelOpt.textContent.trim()
            : activeModelId;
        const identityTag = `\n\n<identity>Name: Mei | Model: ${activeModelName} (${activeModelId})</identity>`;

        const indexSysText = buildAvailableSkillsIndexPrompt(knownSkills, mergedSkills);
        const activatedSysText = mergedSkills.length > 0 ? buildSkillsSystemPrompt(mergedSkills) : "";
        session.messages[0].content = baseSysPrompt + identityTag + indexSysText + activatedSysText;
    }

    state.activeGenerations[targetChatId] = {
        isGenerating: true,
        abortRequested: false,
        abortController: new AbortController(),
        sleepResolve: null
    };

    updateSendButtonState(true);
    renderChatList();

    const currentAIMessage = createAIMessageShell();

    try {
        // Build multimodal payload or doc-augmented text
        let promptText = cleanPromptText(cleanText || rawText);

        if (docs.length > 0) {
            const docContexts = docs.map(d => {
                if (d.textContent) {
                    return `--- Attachment: ${d.name} ---\n${d.textContent}\n--- End Attachment ---`;
                }
                return `[Attached document: ${d.name} (${formatFileSize(d.size)})]`;
            }).join("\n\n");
            promptText = promptText ? `${promptText}\n\n${docContexts}` : docContexts;
        }

        if (allElements.length > 0) {
            const elContexts = allElements.map(el => {
                const d = el.elementData || {};
                return `<user_selected_ui_element>
Selector: ${d.selector || el.name}
Tag: <${d.tagName?.toLowerCase() || "element"}>
Dimensions: ${d.rect ? `${Math.round(d.rect.width)} × ${Math.round(d.rect.height)} px` : "unknown"}
Computed Styles:
  color: ${d.styles?.color || "inherit"}
  background-color: ${d.styles?.backgroundColor || "transparent"}
  font: ${d.styles?.font || "inherit"}
  padding: ${d.styles?.padding || "0"}
Accessibility:
  name: "${d.accessibility?.name || ""}"
  role: "${d.accessibility?.role || ""}"
  focusable: ${d.accessibility?.focusable ? "yes" : "no"}
Outer HTML:
${d.outerHTML || ""}
</user_selected_ui_element>`;
            }).join("\n\n");
            promptText = promptText ? `${promptText}\n\n${elContexts}` : elContexts;
        }

        const modelSelect = document.getElementById("modelSelect");
        const session = state.chatSessions[targetChatId];
        const selectedModel = session?.model || (modelSelect ? modelSelect.value : "gemini-2.5-flash");
        const selectedOption = modelSelect?.selectedOptions?.[0];
        const providerFromSelect = (selectedOption && selectedOption.value === selectedModel) ? selectedOption.dataset.provider : null;
        const resolvedProvider = session?.provider || providerFromSelect || (window.modelProviderMap && window.modelProviderMap[selectedModel]);
        const isPuter = resolvedProvider === "puter" || (!resolvedProvider && (selectedModel.startsWith("claude-") || selectedModel.startsWith("gpt-")));

        if (state.appMode === "build" && !isPuter) {
            await startServerAgent({
                projectId: state.currentProjectId || null,
                chatId: targetChatId,
                userText: promptText,
                model: selectedModel,
                provider: resolvedProvider || null,
                currentAIMessage
            });
            return;
        }

        await runAgent(promptText, currentAIMessage, targetChatId, images, null, { activatedSkills: mergedSkills });
    } catch (error) {
        const genState = state.activeGenerations[targetChatId];
        if (!genState?.abortRequested && error.message !== "Generation stopped by user") {
            console.error(error);
            logEvent("SEND_FATAL_ERROR", { userText: rawText, error: String(error && error.message || error) });
            
            const cleanErr = error.message || "Request could not be succeeded";
            const codeLabel = error.statusCode ? ` [HTTP ${error.statusCode}]` : "";

            const finalContent = currentAIMessage.querySelector(".final-content");
            if (finalContent) {
                finalContent.innerHTML = `
                    <div class="ai-error-notice">
                        <span class="ai-error-badge"><i data-lucide="alert-circle"></i> Request could not be succeeded${codeLabel}</span>
                        <span class="ai-error-text">${escapeHTML(cleanErr)}</span>
                    </div>
                `;
                renderIcons(finalContent);
            }
            const cursor = currentAIMessage.querySelector(".blinking-cursor");
            if (cursor) cursor.remove();

            // Crash persistence: record failure into session history and JSONL storage
            const session = state.chatSessions[targetChatId];
            if (session && Array.isArray(session.messages)) {
                const fullErrorPayload = {
                    message: cleanErr,
                    statusCode: error.statusCode || null,
                    code: error.code || null,
                    stack: error.stack || null,
                    raw: typeof error === "object" ? (error.raw || error.details || error.message || String(error)) : String(error),
                    timestamp: Date.now()
                };

                const errAssistantMsg = {
                    role: "assistant",
                    content: `[Error: Request could not be succeeded${codeLabel} - ${cleanErr}]`,
                    isError: true,
                    error: fullErrorPayload
                };

                session.messages.push(errAssistantMsg);
                state.messages = session.messages;
                currentAIMessage.dataset.rawText = errAssistantMsg.content;
                currentAIMessage.dataset.isError = "true";
            }

            showErrorRecoveryPopup({
                targetChatId,
                promptText: promptText || rawText,
                images,
                failedAIMessage: currentAIMessage,
                error
            });
        }
    } finally {
        delete state.activeGenerations[targetChatId];

        if (state.currentChatId === targetChatId) {
            updateSendButtonState(false);
            requestScrollToBottom(chat);
        }

        saveStoredChats();
        renderChatList();
    }
}

export function initComposer() {
    const inputArea = document.getElementById("inputArea");
    if (inputArea) {
        chatbox.mount(inputArea);
        updateModelPickerDisplay();
    }

    chatbox.onSend(() => {
        send();
    });

    const imageInput = document.getElementById("imageInput");
    const docInput = document.getElementById("docInput");

    if (imageInput) {
        imageInput.addEventListener("change", (e) => {
            addImageFiles(Array.from(e.target.files || []));
            imageInput.value = "";
        });
    }

    if (docInput) {
        docInput.addEventListener("change", (e) => {
            addDocumentFiles(Array.from(e.target.files || []));
            docInput.value = "";
        });
    }

    // Clipboard paste handling (e.g. screenshots & images)
    window.addEventListener("paste", (e) => {
        const target = e.target;
        if (target && target.tagName === "INPUT" && target.id !== "input") return;

        const items = Array.from(e.clipboardData?.items || []);
        const hasPlainText = Boolean(e.clipboardData?.getData("text/plain"));
        const files = [];
        for (const item of items) {
            if (item.kind === "file") {
                const f = item.getAsFile();
                if (f) files.push(f);
            }
        }
        if (files.length > 0 && (!hasPlainText || target?.id !== "input")) {
            const imgFiles = files.filter(isImageFile);
            const docFiles = files.filter(f => !isImageFile(f));
            if (imgFiles.length > 0) addImageFiles(imgFiles);
            if (docFiles.length > 0) addDocumentFiles(docFiles);
        }
    });

    // Drag and Drop support
    let dragCounter = 0;

    window.addEventListener("dragenter", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            dragCounter++;
            document.body.classList.add("drag-over");
        }
    });

    window.addEventListener("dragleave", (e) => {
        dragCounter = Math.max(0, dragCounter - 1);
        if (dragCounter === 0) {
            document.body.classList.remove("drag-over");
        }
    });

    window.addEventListener("dragover", (e) => {
        if (e.dataTransfer?.types?.includes("Files")) {
            e.preventDefault();
        }
    });

    window.addEventListener("drop", (e) => {
        e.preventDefault();
        dragCounter = 0;
        document.body.classList.remove("drag-over");

        const files = Array.from(e.dataTransfer?.files || []);
        if (files.length > 0) {
            const imgFiles = files.filter(isImageFile);
            const docFiles = files.filter(f => !isImageFile(f));
            if (imgFiles.length > 0) addImageFiles(imgFiles);
            if (docFiles.length > 0) addDocumentFiles(docFiles);
        }
    });
}
