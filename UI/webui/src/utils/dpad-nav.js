/* =========================================================
   GLOBAL D-PAD / TV SPATIAL NAVIGATION
   Enables ArrowUp/Down/Left/Right spatial focus, Enter/Select
   activation, and Escape/Back dismissal across all WebUI views.
   ========================================================= */

const FOCUSABLE_SELECTOR = [
    "button:not([disabled])",
    "a[href]",
    "input:not([disabled]):not([type='hidden'])",
    "textarea:not([disabled])",
    "select:not([disabled])",
    "summary",
    "[role='button']:not([aria-disabled='true'])",
    "[role='option']",
    "[role='tab']",
    "[role='menuitem']",
    "[tabindex]:not([tabindex='-1'])",
    ".chat-item",
    ".model-option",
    ".model-item",
    ".model-picker-item",
    ".context-menu-item",
    ".attach-sheet-item",
    ".settings-nav-item",
    ".settings-select-option",
    ".lc-compactor-item",
    ".dock-tab-btn"
].join(", ");

const SCOPE_SELECTORS = [
    "#msgContextMenu",
    "#chatItemContextMenu",
    "#chatItemMenu",
    "#projectItemMenu",
    "#lcCompactorPicker.is-open #lcCompactorMenu",
    "#modelPickerDropdown.is-open",
    "#attachSheet.active",
    "#historyEditorBackdrop:not(.hidden)",
    "#localConnectModal:not(.hidden)",
    "#projectModal",
    "#errorRecoveryPopup.active",
    ".modal-backdrop.open",
    ".modal:not(.hidden)",
    "#terminalDrawer.open",
    "#sidePanel[aria-hidden='false']",
    "body.right-panel-open #rightPanel"
];

function isVisible(el) {
    if (!el || el.disabled) return false;
    if (el.closest("[aria-hidden='true']")) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.pointerEvents === "none") {
        return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function getActiveScope() {
    for (const sel of SCOPE_SELECTORS) {
        const el = document.querySelector(sel);
        if (el && isVisible(el)) return el;
    }
    return document.body;
}

function getCandidates(scope) {
    const raw = Array.from(scope.querySelectorAll(FOCUSABLE_SELECTOR));
    const seen = new Set();
    const list = [];
    for (const el of raw) {
        if (seen.has(el) || !isVisible(el)) continue;
        seen.add(el);
        list.push(el);
    }
    return list;
}

function focusElement(el) {
    if (!el) return;
    if (el.tabIndex < 0 && !/^(BUTTON|A|INPUT|TEXTAREA|SELECT|SUMMARY)$/.test(el.tagName)) {
        el.tabIndex = 0;
    }
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
}

function findBestCandidate(current, direction, candidates, scope) {
    if (!current || !candidates.includes(current)) {
        // When entering a newly opened menu/sheet/modal, focus the first actionable item (not just search if options exist)
        if (scope !== document.body) {
            return candidates[0] || null;
        }
        const input = candidates.find(c => c.id === "input");
        return input || candidates[0] || null;
    }

    const cur = current.getBoundingClientRect();
    const curCx = cur.left + cur.width / 2;
    const curCy = cur.top + cur.height / 2;

    let best = null;
    let bestScore = Infinity;

    for (const cand of candidates) {
        if (cand === current) continue;
        const r = cand.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;

        let primary = 0;
        let secondary = 0;
        let aligned = false;

        if (direction === "ArrowUp") {
            if (cy >= curCy - 2) continue;
            primary = curCy - cy;
            const overlap = Math.min(cur.right, r.right) - Math.max(cur.left, r.left);
            aligned = overlap > 0;
            secondary = aligned ? 0 : Math.abs(cx - curCx);
        } else if (direction === "ArrowDown") {
            if (cy <= curCy + 2) continue;
            primary = cy - curCy;
            const overlap = Math.min(cur.right, r.right) - Math.max(cur.left, r.left);
            aligned = overlap > 0;
            secondary = aligned ? 0 : Math.abs(cx - curCx);
        } else if (direction === "ArrowLeft") {
            if (cx >= curCx - 2) continue;
            primary = curCx - cx;
            const overlap = Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top);
            aligned = overlap > 0;
            secondary = aligned ? 0 : Math.abs(cy - curCy);
        } else if (direction === "ArrowRight") {
            if (cx <= curCx + 2) continue;
            primary = cx - curCx;
            const overlap = Math.min(cur.bottom, r.bottom) - Math.max(cur.top, r.top);
            aligned = overlap > 0;
            secondary = aligned ? 0 : Math.abs(cy - curCy);
        }

        const score = primary + secondary * 2.5 + (aligned ? 0 : 120);
        if (score < bestScore) {
            bestScore = score;
            best = cand;
        }
    }

    return best;
}

function shouldYieldInputArrow(el, key) {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === "INPUT") {
        const type = (el.type || "text").toLowerCase();
        if (type === "range" && (key === "ArrowLeft" || key === "ArrowRight")) {
            return true;
        }
        if (["text", "search", "url", "email", "password", "number"].includes(type)) {
            const val = el.value || "";
            if (key === "ArrowLeft" && el.selectionStart > 0) return true;
            if (key === "ArrowRight" && el.selectionEnd < val.length) return true;
            // Allow ArrowUp / ArrowDown to move out of search inputs into menu items
        }
    } else if (tag === "TEXTAREA") {
        const val = el.value || "";
        if (key === "ArrowLeft" && el.selectionStart > 0) return true;
        if (key === "ArrowRight" && el.selectionEnd < val.length) return true;
        if (key === "ArrowUp" && el.selectionStart > 0 && val.slice(0, el.selectionStart).includes("\n")) return true;
        if (key === "ArrowDown" && el.selectionEnd < val.length && val.slice(el.selectionEnd).includes("\n")) return true;
    } else if (tag === "SELECT") {
        if (key === "ArrowUp" || key === "ArrowDown") return true;
    }
    return false;
}

function handleBackKey() {
    const scope = getActiveScope();
    if (scope !== document.body) {
        const closeBtn = scope.querySelector(
            "[data-close], .close-btn, .modal-close-btn, #attachSheetClose, #projectModalCloseBtn, #heCloseBtn, #settingsCloseBtn, #rightPanelCloseBtn, #panelClose"
        );
        if (closeBtn) {
            closeBtn.click();
            return true;
        }
        // Fallback: click backdrop if present
        if (scope.id === "modelPickerDropdown") {
            document.getElementById("modelPickerBackdrop")?.click();
            return true;
        }
        if (scope.id === "sidePanel") {
            document.getElementById("backdrop")?.click();
            return true;
        }
        if (scope.id === "rightPanel") {
            document.getElementById("rightPanelCloseBtn")?.click();
            return true;
        }
    }
    if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
        return true;
    }
    return false;
}

export function initDpadNav() {
    if (typeof window === "undefined" || window.__dpadNavInit) return;
    window.__dpadNavInit = true;

    const disableDpadClass = () => {
        document.documentElement.classList.remove("dpad-nav");
    };
    window.addEventListener("mousedown", disableDpadClass, { passive: true });
    window.addEventListener("touchstart", disableDpadClass, { passive: true });

    document.addEventListener("keydown", (e) => {
        // Yield when skills popup menu is open
        const skillsMenu = document.getElementById("skillsMenuContainer");
        if (skillsMenu && isVisible(skillsMenu) && ["ArrowUp", "ArrowDown", "Enter", "Escape"].includes(e.key)) {
            return;
        }

        if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            const active = document.activeElement;
            if (shouldYieldInputArrow(active, e.key)) return;

            const scope = getActiveScope();
            const candidates = getCandidates(scope);
            const next = findBestCandidate(active, e.key, candidates, scope);
            if (next) {
                e.preventDefault();
                document.documentElement.classList.add("dpad-nav");
                focusElement(next);
            }
            return;
        }

        if (e.key === "Enter" || e.key === "NumpadEnter") {
            const active = document.activeElement;
            if (!active || active === document.body) return;
            const isNativeInteractive = /^(BUTTON|A|INPUT|TEXTAREA|SELECT|SUMMARY)$/.test(active.tagName);
            if (!isNativeInteractive) {
                e.preventDefault();
                active.click();
            }
            return;
        }

        if (e.key === "GoBack" || e.key === "BrowserBack") {
            if (handleBackKey()) {
                e.preventDefault();
            }
        }
    });
}
