/* =========================================================
   APPLICATION BOOTSTRAP & LIFECYCLE CONTROLLER
   ========================================================= */
import { state } from "./state.js";
window.state = state;
import { ACTIVE_CHAT_KEY } from "./config.js";
import { initSystemEnvironment } from "./services/system.js";
import { loadStoredChats, saveStoredChats, syncFromBackendDisk, syncBuildProjectsFromDisk } from "./services/storage.js";
import { initGestures } from "./components/gestures.js";
import { initSidePanel, renderChatList, switchToChat, syncActiveModeConversation } from "./components/side-panel.js";
window.switchToChat = switchToChat;
import { initChatDelegation } from "./components/chat-ui.js";
import { initComposer } from "./components/composer.js";
import { initContextMenu } from "./components/context-menu.js";
import { initBottomSheet } from "./components/bottom-sheet.js";
import { initErrorRecovery } from "./components/error-recovery.js";
import { initModelPicker } from "./components/model-picker.js";
import { initSettingsView, applyTheme, applyUIStyle } from "./components/settings-view.js";
import { initSettingsSelects } from "./components/settings-select.js";
import { initPlanDock } from "./components/chat-plan-dock.js";
import { initSkillsMenu } from "./components/skills-menu.js";
import { initFileMentions } from "./components/file-mentions.js";

import { renderIcons } from "./utils/dom.js";
import { setStartPageMode } from "./components/chatbox.js";
import { initUiScale } from "./components/ui-scale.js";
import { initAuroraTheme } from "./components/aurora-theme.js";
import { initModeSwitcher } from "./components/mode-switcher.js";
import { McpActiveTools } from "./tools/mcp/index.js";
import { initTaskWatcher } from "./tools/terminal/task-watcher.js";
import { initTerminalDrawer } from "./components/terminal-drawer.js";
import { initRightPanel } from "./components/right-panel.js";
import { initElementInspector } from "./components/element-inspector.js";
import { initHistoryEditor } from "./components/history-editor.js";
import { initDpadNav } from "./utils/dpad-nav.js";

async function initChatSessions() {
    loadStoredChats();

    // Await backend disk sync to guarantee all persistent chats and build projects from ~/.MultiAI/ are in memory
    try {
        await syncFromBackendDisk();
        await syncBuildProjectsFromDisk();
    } catch (_) {}

    let hasCleaned = false;
    for (const id of Object.keys(state.chatSessions)) {
        const sess = state.chatSessions[id];
        // Session has no user messages and is not backed by disk — prune it
        const hasUserMsg = sess.messages
            ? sess.messages.some(m => m.role === "user")
            : (Boolean(sess.messageCount && sess.messageCount > 0) || Boolean(sess.workspace));
        if (!hasUserMsg) {
            delete state.chatSessions[id];
            hasCleaned = true;
        }
    }
    if (hasCleaned) {
        saveStoredChats(true); // immediate: startup cleanup should flush right away
    }

    // Activate the appropriate conversation according to the active mode (Chat vs Build)
    await syncActiveModeConversation(state.appMode);
}

async function initConfig() {
    try {
        const res = await fetch("/api/config");
        if (res.ok) {
            const data = await res.json();
            state.config = data || {};

            const defaultLLM = state.config.General?.DefaultStartupLLM;
            const modelSelect = document.getElementById("modelSelect");
            if (defaultLLM && modelSelect && !state.currentChatId) {
                const hasOption = Array.from(modelSelect.options).some(o => o.value === defaultLLM);
                if (hasOption) {
                    modelSelect.value = defaultLLM;
                }
            }

            // Apply theme if configured
            const theme = state.config.UI?.Theme || localStorage.getItem("multiai_theme") || "dark";
            applyTheme(theme);

            // Apply UI style if configured
            const uiStyle = state.config.General?.UIStyle || localStorage.getItem("multiai_ui_style") || "multiai";
            applyUIStyle(uiStyle);

            // Sync configured Aurora theme
            initAuroraTheme();
        }
    } catch (e) {
        console.warn("[CONFIG] Could not load /api/config:", e);
    }
}

// Global bootstrap with readyState guard
async function bootstrap() {
    if (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent)) {
        document.documentElement.classList.add("is-android");
    }
    applyUIStyle(localStorage.getItem("multiai_ui_style") || "multiai");
    renderIcons();
    initUiScale();
    initAuroraTheme();
    initSettingsView();
    initSettingsSelects();
    initComposer();
    initGestures();
    initSidePanel();
    initModeSwitcher();
    initChatDelegation();
    initContextMenu();
    initBottomSheet();
    initErrorRecovery();
    initModelPicker();
    initPlanDock();
    initSkillsMenu();
    initFileMentions();
    initTerminalDrawer();
    initRightPanel();
    initElementInspector();
    initHistoryEditor();
    initDpadNav();

    await initConfig();
    if (state.config?.Tools?.EnableMcp !== false) {
        await McpActiveTools.refresh().catch(() => {});
    }
    initSystemEnvironment();
    await initChatSessions();
    initTaskWatcher();
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
} else {
    bootstrap();
}

