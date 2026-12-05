/* =========================================================
   MODULAR CHATBOX COMPONENT
   Smoothly expanding layout:
     - Plus button [36x36] and Send button [36x36] stay locked at their
       original sizes and bottom-aligned positions.
     - Only the top expands upwards smoothly via modern CSS animation.
     - Single-line / empty: sleek compact pill matching backup.
     - Multi-line (\n) / attachments: center column expands top with
       butter-smooth transition.
   ========================================================= */
import { renderIcons } from "../utils/icons.js";
import { isMobileBrowser, escapeHTML } from "../utils/dom.js";
import { onStartPageModeChange, isAndroidOrMobile } from "./aurora-theme.js";
import { state, setDeepSearchActive } from "../state/index.js";
import { getEntity, bindAtomicEntityDeletion } from "./inline-entity.js";
import { getActiveSkills, removeActiveSkill } from "./skills-menu.js";

class ChatBoxComponent {
    constructor() {
        this.container = null;
        this.root = null;
        this.inputEl = null;
        this.sendBtn = null;
        this.attachBtn = null;
        this.stagedStrip = null;
        this.clearBtn = null;
        this.heroModelPickerBtn = null;

        this.isComposing = false;
        this.hasAttachments = false;
        this.sendCallbacks = [];
    }

    /**
     * Return the HTML template for the ChatBox dock.
     * Includes start page hero header and footer model selector for new chats.
     */
    renderTemplate() {
        const isBuild = (state && state.appMode === "build") || (document.documentElement.getAttribute("data-app-mode") === "build");
        const heroTitleHtml = isBuild 
            ? `<span>Lets Build</span> <i data-lucide="hammer" class="start-page-title-icon"></i>` 
            : `How can I assist you today?`;
        const isMobile = isAndroidOrMobile();
        const auraHtml = isMobile ? "" : `
            <!-- Start Page Dynamic Cloud Glow Effect (Visible only in start page mode) -->
            <div class="start-page-glow-aura" aria-hidden="true">
                <div class="glow-cloud glow-cloud-1"></div>
                <div class="glow-cloud glow-cloud-2"></div>
                <div class="glow-cloud glow-cloud-3"></div>
                <div class="glow-cloud glow-cloud-4"></div>
                <div class="glow-cloud-shimmer"></div>
            </div>`;
        return `
        <!-- Start Page Hero Header (Visible only when in start page mode) -->
        <div class="start-page-hero" id="startPageHero">
            <h1 class="start-page-title" id="startPageTitle">${heroTitleHtml}</h1>
        </div>

        <div class="composer-dock composer composer-compact" id="chatboxDock">
            <!-- Top Resize Handle for Easy Vertical Resizing -->
            <div class="composer-top-resizer" id="composerTopResizer" title="Drag to resize chatbox"></div>
            ${auraHtml}

            <!-- Top: Staged Attachments Strip -->
            <div id="stagedAttachments" class="staged-attachments-strip" style="display: none;"></div>

            <!-- Top: Main textarea column with live syntax highlighter backdrop -->
            <div class="composer-main-col">
                <div class="composer-input-wrapper">
                    <div id="composerHighlighter" class="composer-highlighter" aria-hidden="true"></div>
                    <textarea 
                        id="input" 
                        class="composer-textarea" 
                        placeholder="Message AI…" 
                        rows="1" 
                        aria-label="Message AI"
                        enterkeyhint="enter"
                        autocomplete="off"
                        autocorrect="on"
                        spellcheck="true"></textarea>
                </div>
            </div>

            <!-- Bottom: Action Toolbar with Plus, Model Picker & Send -->
            <div class="composer-toolbar">
                <div class="composer-toolbar-left">
                    <!-- Smaller Plus Attachment Button -->
                    <button id="attachSheetBtn" type="button" class="icon-btn attach-btn" aria-label="Add attachments" title="Add attachments">
                        <i data-lucide="plus"></i>
                    </button>

                    <!-- Model Picker Button inside Chatbox -->
                    <button id="chatboxModelPickerBtn" class="chatbox-model-btn" type="button" aria-haspopup="dialog" aria-expanded="false" title="Select AI Model">
                        <span id="chatboxModelPickerName" class="model-picker-name">Select Model</span>
                        <i data-lucide="chevron-down" class="model-picker-chevron"></i>
                    </button>

                    <!-- Reasoning Effort Button (shown only for models with reasoning_control: true) -->
                    <button id="chatboxReasoningBtn" class="chatbox-reasoning-btn" type="button" style="display: none;" title="Cycle Reasoning Effort">
                        <span id="chatboxReasoningLabel">Medium</span>
                    </button>

                    <!-- Mode Pills / Tags Strip (Deep Search, etc.) -->
                    <div id="composerModePills" class="composer-mode-pills" style="display: none;"></div>
                </div>

                <div class="composer-toolbar-right">
                    <button type="button" class="composer-clear-btn" id="composerClearBtn" title="Clear text" aria-label="Clear text" style="display: none;">
                        <i data-lucide="x"></i>
                    </button>
                    <button id="send" type="button" class="composer-send-btn" aria-label="Send message" title="Send message">
                        <i data-lucide="arrow-up"></i>
                    </button>
                </div>
            </div>
        </div>

        <!-- Start Page Footer (Deprecated: model picker is integrated inside chatbox toolbar) -->
        <div class="start-page-footer" id="startPageFooter" style="display: none !important;">
            <button id="heroModelPickerBtn" class="hero-model-picker-btn" type="button" aria-haspopup="dialog" aria-expanded="false" title="Select AI Model">
                <i data-lucide="bot" class="hero-model-icon"></i>
                <span id="heroModelPickerName" class="model-picker-name">Select Model</span>
                <i data-lucide="chevron-down" class="hero-model-chevron"></i>
            </button>
        </div>
        `;
    }

    /**
     * Mounts the ChatBox component into the given DOM container.
     */
    mount(container) {
        if (!container) return;
        this.container = container;
        this.container.innerHTML = this.renderTemplate();

        this.root = this.container.querySelector("#chatboxDock");
        this.inputEl = this.container.querySelector("#input");
        this.highlighterEl = this.container.querySelector("#composerHighlighter");
        this.sendBtn = this.container.querySelector("#send");
        this.attachBtn = this.container.querySelector("#attachSheetBtn");
        this.stagedStrip = this.container.querySelector("#stagedAttachments");
        this.modePills = this.container.querySelector("#composerModePills");
        this.clearBtn = this.container.querySelector("#composerClearBtn");
        this.heroModelPickerBtn = this.container.querySelector("#heroModelPickerBtn");
        this.chatboxModelPickerBtn = this.container.querySelector("#chatboxModelPickerBtn");
        this.reasoningBtn = this.container.querySelector("#chatboxReasoningBtn");
        this.reasoningLabel = this.container.querySelector("#chatboxReasoningLabel");

        this.bindEvents();
        this.initComposerResizer();
        this.updateLayoutMode();
        updateStartPageHeroTitle();
        this.syncDeepSearchPill();
        this.syncReasoningControl();
        renderIcons(this.container);
    }

    /**
     * Bind internal interactions and keyboard ergonomics.
     */
    bindEvents() {
        if (!this.inputEl) return;

        // Auto-resize, update highlighter and adapt mode smoothly on input
        this.inputEl.addEventListener("input", () => {
            this.handleInputResize();
            this.updateInputMeta();
            this.updateHighlighter();
        });

        this.inputEl.addEventListener("paste", (e) => {
            const html = e.clipboardData?.getData("text/html") || "";
            if (html && (html.includes("katex") || html.includes("application/x-tex"))) {
                try {
                    const doc = new DOMParser().parseFromString(html, "text/html");
                    doc.querySelectorAll(".katex-display").forEach(el => {
                        const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
                        if (tex) el.replaceWith(doc.createTextNode(`\n$$\n${tex}\n$$\n`));
                    });
                    doc.querySelectorAll(".katex").forEach(el => {
                        const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
                        if (tex) el.replaceWith(doc.createTextNode(`$${tex}$`));
                    });
                    const cleanText = (doc.body.innerText || doc.body.textContent || "")
                        .replace(/\u200b/g, "")
                        .replace(/\n{3,}/g, "\n\n")
                        .trim();
                    if (cleanText) {
                        e.preventDefault();
                        if (!document.execCommand("insertText", false, cleanText)) {
                            const start = this.inputEl.selectionStart ?? this.inputEl.value.length;
                            const end = this.inputEl.selectionEnd ?? start;
                            this.inputEl.setRangeText(cleanText, start, end, "end");
                        }
                    }
                } catch (_) {}
            }
            requestAnimationFrame(() => {
                this.handleInputResize();
                this.updateInputMeta();
                this.updateHighlighter();
            });
        });

        this.inputEl.addEventListener("scroll", () => {
            if (this.highlighterEl) {
                this.highlighterEl.scrollTop = this.inputEl.scrollTop;
                this.highlighterEl.scrollLeft = this.inputEl.scrollLeft;
            }
        });

        this.inputEl.addEventListener("focus", () => {
            this.handleInputResize();
        });

        window.addEventListener("resize", () => {
            this.handleInputResize();
        }, { passive: true });

        // IME composition protection (Japanese, Chinese, Korean, etc.)
        this.inputEl.addEventListener("compositionstart", () => {
            this.isComposing = true;
        });
        this.inputEl.addEventListener("compositionend", () => {
            this.isComposing = false;
        });

        // Bind atomic deletion for inline entity tokens (removes whole entity in 1 keystroke)
        bindAtomicEntityDeletion(this.inputEl);

        // Safe Enter handling:
        // On mobile browsers: Enter never sends; it inserts a newline instead.
        // On desktop browsers: Enter sends, Shift+Enter inserts a newline.
        this.inputEl.addEventListener("keydown", (e) => {
            if (e.key === "Backspace" && !this.inputEl.value) {
                // If input is empty, Backspace removes the most recent active skill at once
                const active = getActiveSkills();
                if (active.length > 0) {
                    e.preventDefault();
                    removeActiveSkill(active[active.length - 1].id);
                }
                return;
            }

            if (e.key === "Enter") {
                if (this.isComposing || e.isComposing) return;

                // Never send if a slash command, skills menu, or file mentions popup is active
                if (document.getElementById("skillsMenuContainer") || document.getElementById("fileMentionsContainer")) {
                    return;
                }

                if (isMobileBrowser()) {
                    // Mobile browsers: do NOT send on Enter.
                    // Allow the native textarea action to insert a newline.
                    // The 'input' event will fire immediately after to resize and expand the chatbox.
                    return;
                }

                // Desktop browsers: Enter sends, Shift+Enter creates a newline
                if (!e.shiftKey) {
                    e.preventDefault();
                    this.triggerSend();
                }
            } else if (e.key === "Escape") {
                if (document.getElementById("skillsMenuContainer") || document.getElementById("fileMentionsContainer")) {
                    return;
                }
                if (this.inputEl.value) {
                    e.preventDefault();
                    this.clearInput();
                }
            }
        });

        // Send button click
        if (this.sendBtn) {
            this.sendBtn.addEventListener("click", () => {
                this.triggerSend();
            });
        }

        // Clear button click
        if (this.clearBtn) {
            this.clearBtn.addEventListener("click", () => {
                this.clearInput();
                this.focus();
            });
        }

        // Reasoning effort menu click
        if (this.reasoningBtn) {
            this.reasoningBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                this.toggleReasoningMenu();
            });
        }
    }

    /**
     * Initializes smooth vertical drag-to-resize on the chatbox top border.
     */
    initComposerResizer() {
        const resizer = this.container.querySelector("#composerTopResizer");
        if (!resizer || !this.inputEl || !this.root) return;

        const savedHeight = parseInt(localStorage.getItem("multiai_composer_height"), 10);
        if (savedHeight && savedHeight >= 22 && savedHeight <= 480) {
            this.manualHeight = savedHeight;
        }

        let isDragging = false;
        let startY = 0;
        let startHeight = 0;

        const onMouseMove = (e) => {
            if (!isDragging) return;
            const deltaY = startY - e.clientY; // Dragging UP increases height, DOWN decreases
            const minH = 22; // Minimal compact height
            const maxH = Math.min(window.innerHeight * 0.65, 480);
            const newHeight = Math.max(minH, Math.min(maxH, startHeight + deltaY));

            this.manualHeight = newHeight;
            this.inputEl.style.height = `${newHeight}px`;

            if (newHeight > 34) {
                this.root.classList.remove("composer-compact");
                this.root.classList.add("composer-expanded");
                this.inputEl.style.overflowY = "auto";
            } else {
                this.root.classList.remove("composer-expanded");
                this.root.classList.add("composer-compact");
                this.inputEl.style.overflowY = "hidden";
            }
        };

        const onMouseUp = () => {
            if (!isDragging) return;
            isDragging = false;
            resizer.classList.remove("is-resizing");
            document.body.style.cursor = "";
            document.body.style.userSelect = "";
            document.removeEventListener("mousemove", onMouseMove);
            document.removeEventListener("mouseup", onMouseUp);

            if (this.manualHeight) {
                localStorage.setItem("multiai_composer_height", String(this.manualHeight));
            }
        };

        resizer.addEventListener("mousedown", (e) => {
            isDragging = true;
            startY = e.clientY;
            startHeight = this.inputEl.getBoundingClientRect().height;
            resizer.classList.add("is-resizing");
            document.body.style.cursor = "ns-resize";
            document.body.style.userSelect = "none";
            document.addEventListener("mousemove", onMouseMove);
            document.addEventListener("mouseup", onMouseUp);
            e.preventDefault();
        });
    }

    /**
     * Smoothly calculates target height for the textarea and updates layout mode.
     * Supports explicit newlines (\n) AND natural text wrapping without newlines.
     * Keeps buttons anchored at the bottom while the top expands upwards.
     */
    handleInputResize() {
        if (!this.inputEl || !this.root) return;

        const baseHeight = 24;
        const maxHeight = 240;
        const text = this.inputEl.value || "";
        const trimmedText = text.trim();
        const hasNewline = text.includes("\n");
        const hasStaged = this.hasAttachments || 
            (this.stagedStrip && this.stagedStrip.children.length > 0 && this.stagedStrip.style.display !== "none");

        // If user manually resized the composer, respect it
        if (this.manualHeight && !hasNewline) {
            this.inputEl.style.height = `${this.manualHeight}px`;
            if (this.manualHeight > 34) {
                this.root.classList.remove("composer-compact");
                this.root.classList.add("composer-expanded");
                this.inputEl.style.overflowY = "auto";
            } else {
                this.root.classList.remove("composer-expanded");
                this.root.classList.add("composer-compact");
                this.inputEl.style.overflowY = "hidden";
            }
            return;
        }

        // 1. Completely empty with no attachments: cleanly collapse to compact mode
        if (!trimmedText && !hasStaged) {
            if (!this.root.classList.contains("composer-compact")) {
                this.root.classList.remove("composer-expanded");
                this.root.classList.add("composer-compact");
            }
            if (this.inputEl.style.height !== baseHeight + "px") {
                this.inputEl.style.height = baseHeight + "px";
            }
            this.inputEl.style.overflowY = "hidden";
            return;
        }

        // 2. Measure natural content height
        this.inputEl.style.height = "auto";
        const scrollH = this.inputEl.scrollHeight;

        // In expanded mode, threshold for multiline wrap is > 34px or explicit newline
        const threshold = 34;
        const isMultiLine = hasNewline || (scrollH > threshold);
        const shouldExpand = isMultiLine || hasStaged;

        if (shouldExpand) {
            if (!this.root.classList.contains("composer-expanded")) {
                this.root.classList.remove("composer-compact");
                this.root.classList.add("composer-expanded");
                this.inputEl.style.height = "auto";
            }
            const targetHeight = Math.min(Math.max(this.inputEl.scrollHeight, baseHeight), maxHeight);
            if (this.inputEl.style.height !== targetHeight + "px") {
                this.inputEl.style.height = targetHeight + "px";
            }
            this.inputEl.style.overflowY = this.inputEl.scrollHeight > maxHeight ? "auto" : "hidden";
        } else {
            if (!this.root.classList.contains("composer-compact")) {
                this.root.classList.remove("composer-expanded");
                this.root.classList.add("composer-compact");
            }
            if (this.inputEl.style.height !== baseHeight + "px") {
                this.inputEl.style.height = baseHeight + "px";
            }
            this.inputEl.style.overflowY = "hidden";
        }
    }

    /**
     * Synchronizes compact/expanded mode.
     */
    updateLayoutMode() {
        this.handleInputResize();
    }

    updateInputMeta() {
        const val = (this.inputEl?.value || "").trim();
        if (this.clearBtn) {
            this.clearBtn.style.display = val.length > 0 ? "inline-flex" : "none";
        }
    }

    setHasAttachments(hasAtts) {
        this.hasAttachments = !!hasAtts;
        this.handleInputResize();
    }

    triggerSend() {
        for (const cb of this.sendCallbacks) {
            try {
                cb({
                    text: this.getValue()
                });
            } catch (err) {
                console.error("ChatBox onSend error:", err);
            }
        }
    }

    /* =========================================================
       PUBLIC API FOR EXTERNAL COMPONENTS / SCRIPTS
       ========================================================= */

    onSend(cb) {
        if (typeof cb === "function") this.sendCallbacks.push(cb);
    }

    getValue() {
        return (this.inputEl?.value || "").trim();
    }

    setValue(val) {
        if (this.inputEl) {
            this.inputEl.value = val;
            this.handleInputResize();
            this.updateInputMeta();
            this.updateHighlighter();
        }
    }

    clearInput() {
        if (this.inputEl) {
            this.inputEl.value = "";
            this.handleInputResize();
            this.updateInputMeta();
            this.updateHighlighter();
        }
    }

    updateHighlighter() {
        if (!this.highlighterEl || !this.inputEl) return;
        const val = this.inputEl.value || "";
        this.highlighterEl.scrollTop = this.inputEl.scrollTop;
        this.highlighterEl.scrollLeft = this.inputEl.scrollLeft;

        if (!val) {
            this.highlighterEl.innerHTML = "";
            return;
        }

        let html = escapeHTML(val);

        // Highlight recognized skills only ([skill-id], /skill-id, >skill-id)
        const skills = (state && state.skills) ? state.skills : ((typeof window !== "undefined" && window.__knownSkills) ? window.__knownSkills : []);
        if (skills && skills.length > 0) {
            for (const skill of skills) {
                const idEsc = escapeHTML(skill.id).replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
                const nameEsc = escapeHTML(skill.name || "").replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
                const variants = nameEsc && nameEsc !== idEsc ? `${idEsc}|${nameEsc}` : idEsc;
                const regex = new RegExp(`(?:\\[\\s*(?:${variants})\\s*\\]|(?:^|(?<=\\s))(?:\\/|&gt;|\\>)\\s*(?:${variants})(?=\\s|$))`, "gi");

                html = html.replace(regex, (fullMatch) => {
                    return `<mark class="chatbox-entity-token entity-skill">${fullMatch}</mark>`;
                });
            }
        }

        if (val.endsWith("\n")) {
            html += "<br>&nbsp;";
        }

        this.highlighterEl.innerHTML = html;
    }

    focus() {
        if (this.inputEl && !this.inputEl.disabled) {
            this.inputEl.focus();
        }
    }

    setGenerating(active) {
        if (!this.sendBtn || !this.inputEl) return;
        const modelSelect = document.getElementById("modelSelect");
        const scrollBtn = document.getElementById("scrollToBottomBtn");
        if (scrollBtn) scrollBtn.classList.toggle("generating", active);

        if (active) {
            this.sendBtn.classList.add("generating");
            this.sendBtn.title = "Stop generation";
            this.sendBtn.setAttribute("aria-label", "Stop generation");
            this.sendBtn.innerHTML = '<i data-lucide="square" class="stop-icon"></i>';
            renderIcons(this.sendBtn);
            this.inputEl.disabled = true;
            if (modelSelect) modelSelect.disabled = true;
            if (this.attachBtn) this.attachBtn.disabled = true;
        } else {
            this.sendBtn.classList.remove("generating");
            this.sendBtn.title = "Send message";
            this.sendBtn.setAttribute("aria-label", "Send message");
            this.sendBtn.innerHTML = '<i data-lucide="arrow-up"></i>';
            renderIcons(this.sendBtn);
            this.inputEl.disabled = false;
            if (modelSelect) modelSelect.disabled = false;
            if (this.attachBtn) this.attachBtn.disabled = false;
            this.focus();
        }
    }

    /**
     * Syncs the reasoning effort button beside the model picker based on the active model's metadata.
     */
    syncReasoningControl() {
        const btn = this.reasoningBtn || document.getElementById("chatboxReasoningBtn");
        const label = this.reasoningLabel || document.getElementById("chatboxReasoningLabel");
        const modelSelect = document.getElementById("modelSelect");
        const opt = modelSelect?.selectedOptions?.[0];
        if (!btn || !label || !opt || opt.dataset.reasoningControl !== "true") {
            if (btn) btn.style.display = "none";
            return;
        }

        let efforts = ["low", "medium", "high"];
        try {
            if (opt.dataset.reasoningEfforts) {
                const parsed = JSON.parse(opt.dataset.reasoningEfforts);
                if (Array.isArray(parsed) && parsed.length > 0) efforts = parsed;
            }
        } catch (_) {}

        const modelId = opt.value || "";
        let saved = null;
        try {
            saved = localStorage.getItem(`multiai_reasoning_${modelId}`);
        } catch (_) {}

        const fallback = opt.dataset.defaultReasoningEffort && efforts.includes(opt.dataset.defaultReasoningEffort)
            ? opt.dataset.defaultReasoningEffort
            : (efforts.includes("medium") ? "medium" : efforts[0]);
        const active = (saved && efforts.includes(saved)) ? saved : fallback;

        const formatted = active.charAt(0).toUpperCase() + active.slice(1);
        btn.dataset.effort = active;
        btn.dataset.efforts = JSON.stringify(efforts);
        btn.style.display = "inline-flex";
        btn.title = `Reasoning Effort: ${formatted}`;
        label.textContent = formatted;
    }

    setReasoningEffort(effort) {
        const btn = this.reasoningBtn || document.getElementById("chatboxReasoningBtn");
        const label = this.reasoningLabel || document.getElementById("chatboxReasoningLabel");
        const modelSelect = document.getElementById("modelSelect");
        const opt = modelSelect?.selectedOptions?.[0];
        if (!btn || !label || !opt || opt.dataset.reasoningControl !== "true") return;

        const formatted = effort.charAt(0).toUpperCase() + effort.slice(1);
        btn.dataset.effort = effort;
        btn.title = `Reasoning Effort: ${formatted}`;
        label.textContent = formatted;
        try {
            localStorage.setItem(`multiai_reasoning_${opt.value}`, effort);
        } catch (_) {}
        this.closeReasoningMenu();
    }

    closeReasoningMenu() {
        const existing = document.getElementById("reasoningMenuContainer");
        if (existing) existing.remove();
        if (this._reasoningOutsideHandler) {
            document.removeEventListener("click", this._reasoningOutsideHandler);
            this._reasoningOutsideHandler = null;
        }
        if (this._reasoningKeyHandler) {
            document.removeEventListener("keydown", this._reasoningKeyHandler);
            this._reasoningKeyHandler = null;
        }
    }

    toggleReasoningMenu() {
        if (document.getElementById("reasoningMenuContainer")) {
            this.closeReasoningMenu();
            return;
        }
        this.openReasoningMenu();
    }

    openReasoningMenu() {
        const btn = this.reasoningBtn || document.getElementById("chatboxReasoningBtn");
        const dock = document.getElementById("chatboxDock");
        if (!btn || !dock || !dock.parentNode) return;

        let efforts = ["low", "medium", "high"];
        try {
            const parsed = JSON.parse(btn.dataset.efforts || "[]");
            if (Array.isArray(parsed) && parsed.length > 0) efforts = parsed;
        } catch (_) {}
        const current = btn.dataset.effort || efforts[0];

        this.closeReasoningMenu();

        const menu = document.createElement("div");
        menu.id = "reasoningMenuContainer";
        menu.className = "skills-menu-container";
        menu.innerHTML = `<div class="skills-menu-list" role="listbox">${efforts.map(eff => {
            const isSelected = eff === current;
            const label = eff.charAt(0).toUpperCase() + eff.slice(1);
            return `
                <div class="skills-menu-item ${isSelected ? "is-selected" : ""}" data-effort="${escapeHTML(eff)}" role="option" aria-selected="${isSelected ? "true" : "false"}">
                    <i data-lucide="${isSelected ? "check" : "sliders-horizontal"}" class="skills-menu-item-icon"></i>
                    <span class="skills-menu-item-name">${escapeHTML(label)}</span>
                </div>
            `;
        }).join("")}</div>`;

        dock.parentNode.insertBefore(menu, dock);
        renderIcons(menu);

        menu.querySelectorAll(".skills-menu-item").forEach(item => {
            item.addEventListener("mousedown", (e) => e.preventDefault());
            item.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const eff = item.dataset.effort;
                if (eff) this.setReasoningEffort(eff);
            });
        });

        this._reasoningOutsideHandler = (e) => {
            if (!menu.contains(e.target) && !btn.contains(e.target)) {
                this.closeReasoningMenu();
            }
        };
        this._reasoningKeyHandler = (e) => {
            if (e.key === "Escape") {
                e.preventDefault();
                this.closeReasoningMenu();
            }
        };
        setTimeout(() => {
            document.addEventListener("click", this._reasoningOutsideHandler);
            document.addEventListener("keydown", this._reasoningKeyHandler);
        }, 0);
    }

    getActiveReasoningEffort() {
        const btn = this.reasoningBtn || document.getElementById("chatboxReasoningBtn");
        const modelSelect = document.getElementById("modelSelect");
        const opt = modelSelect?.selectedOptions?.[0];
        if (!opt || opt.dataset.reasoningControl !== "true") return null;
        return btn?.dataset?.effort || null;
    }

    /**
     * Updates the Deep Search active pill inside composer dock.
     */
    setDeepSearchPill(active) {
        const pillsContainer = this.container?.querySelector("#composerModePills") || this.modePills;
        if (!pillsContainer) return;

        let deepSearchEl = pillsContainer.querySelector("#deepSearchPill");

        if (active) {
            pillsContainer.style.display = "flex";
            if (!deepSearchEl) {
                deepSearchEl = document.createElement("div");
                deepSearchEl.className = "composer-mode-pill active";
                deepSearchEl.id = "deepSearchPill";
                deepSearchEl.title = "Deep Search Active (Click X to disable)";
                deepSearchEl.innerHTML = `
                    <i data-lucide="compass"></i>
                    <span>Deep Search</span>
                    <button type="button" class="mode-pill-del" id="deepSearchPillRemove" aria-label="Remove Deep Search" title="Disable Deep Search">
                        <i data-lucide="x"></i>
                    </button>
                `;
                pillsContainer.prepend(deepSearchEl);
                renderIcons(deepSearchEl);
                const removeBtn = deepSearchEl.querySelector("#deepSearchPillRemove");
                if (removeBtn) {
                    removeBtn.addEventListener("click", (e) => {
                        e.stopPropagation();
                        setDeepSearchActive(false);
                    });
                }
            }
        } else {
            if (deepSearchEl) deepSearchEl.remove();
            if (pillsContainer.children.length === 0) {
                pillsContainer.style.display = "none";
            }
        }
        this.handleInputResize();
    }

    /**
     * Synchronizes the Deep Search pill with current application state.
     */
    syncDeepSearchPill() {
        this.setDeepSearchPill(Boolean(state.isDeepSearchActive));
    }
}

export const chatbox = new ChatBoxComponent();
if (typeof window !== "undefined") window.chatbox = chatbox;

/**
 * Toggles the Start Page (hero state for new chats) vs Active Chat mode.
 * In Start Page mode:
 *   - The chat messages view is hidden.
 *   - The chatbox is centered in the viewport, spacious, and expanded.
 *   - The hero title is displayed above the chatbox.
 *   - The model selector sits directly below the left corner of the chatbox.
 * In Active Chat mode:
 *   - The chatbox docks to the bottom.
 *   - The hero title and hero model selector are hidden.
 *   - Chat messages are visible.
 */
/**
 * Dynamically updates the hero title between Chat and Build modes.
 */
export function updateStartPageHeroTitle() {
    const titleEl = document.getElementById("startPageTitle");
    if (!titleEl) return;
    const isBuild = (state && state.appMode === "build") || (document.documentElement.getAttribute("data-app-mode") === "build");
    if (isBuild) {
        titleEl.innerHTML = `<span>Lets Build</span> <i data-lucide="hammer" class="start-page-title-icon"></i>`;
        renderIcons(titleEl);
    } else {
        titleEl.textContent = "How can I assist you today?";
    }
}

// Automatically sync start page hero title when app mode switches
if (typeof window !== "undefined") {
    window.addEventListener("app-mode-changed", (e) => {
        updateStartPageHeroTitle();
    });

    window.addEventListener("deepsearch-state-changed", (e) => {
        chatbox.setDeepSearchPill(Boolean(e.detail?.active));
    });
}

export function setStartPageMode(isStartPage) {
    const shell = document.getElementById("appShell");
    if (!shell) return;

    if (isStartPage) {
        shell.classList.add("is-start-page");
        updateStartPageHeroTitle();
        chatbox.handleInputResize();
    } else {
        shell.classList.remove("is-start-page");
        chatbox.handleInputResize();
    }

    try {
        onStartPageModeChange(isStartPage);
    } catch (_) {}
}
