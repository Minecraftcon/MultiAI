/* =========================================================
   @ FILE MENTIONS AUTOCOMPLETE MENU
   Triggers when typing @ in the chatbox and suggests files/dirs
   from the active workspace via POST /api/file/find.
   ========================================================= */

import { renderIcons } from "../utils/icons.js";
import { escapeHTML } from "../utils/dom.js";

let isMenuOpen = false;
let currentFilter = "";
let currentResults = [];
let selectedIndex = 0;
let menuContainer = null;
let isSelectingFile = false;
let debounceTimer = null;
let activeFetchId = 0;
let cachedRootFiles = null;

function closeFileMentionsMenu() {
    isMenuOpen = false;
    currentFilter = "";
    selectedIndex = 0;
    if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
    }
    if (menuContainer && menuContainer.parentNode) {
        menuContainer.parentNode.removeChild(menuContainer);
    }
    menuContainer = null;
}

async function queryWorkspaceFiles(query) {
    const q = (query || "").trim();
    if (!q && Array.isArray(cachedRootFiles)) {
        return cachedRootFiles;
    }
    const res = await fetch("/api/file/find", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: q })
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data.results) ? data.results : [];
    // Prefer files before directories, preserving relative order
    list.sort((a, b) => {
        if (Boolean(a.isDir) !== Boolean(b.isDir)) return a.isDir ? 1 : -1;
        return 0;
    });
    const capped = list.slice(0, 30);
    if (!q) cachedRootFiles = capped;
    return capped;
}

function renderMenu(items) {
    const dock = document.getElementById("chatboxDock");
    if (!dock || !dock.parentNode) return;

    if (!menuContainer) {
        menuContainer = document.createElement("div");
        menuContainer.id = "fileMentionsContainer";
        menuContainer.className = "skills-menu-container";
        dock.parentNode.insertBefore(menuContainer, dock);
    }

    if (!items || items.length === 0) {
        menuContainer.innerHTML = `<div class="skills-menu-list"><div class="skills-menu-empty">No matching files in workspace</div></div>`;
        isMenuOpen = true;
        return;
    }

    selectedIndex = Math.min(Math.max(0, selectedIndex), items.length - 1);

    menuContainer.innerHTML = `<div class="skills-menu-list" role="listbox">${items.map((item, idx) => {
        const isSelected = idx === selectedIndex;
        const iconName = item.isDir ? "folder" : "file-text";
        const displayPath = item.path || item.name || "";
        const slashIdx = displayPath.lastIndexOf("/");
        const dirPart = slashIdx > 0 ? displayPath.slice(0, slashIdx) : "";
        return `
            <div class="skills-menu-item ${isSelected ? "is-selected" : ""}" data-index="${idx}" role="option" aria-selected="${isSelected ? "true" : "false"}">
                <i data-lucide="${iconName}" class="skills-menu-item-icon"></i>
                <span class="skills-menu-item-name">${escapeHTML(item.name || displayPath)}</span>
                ${dirPart ? `<span class="skills-menu-item-desc">${escapeHTML(dirPart)}</span>` : ""}
            </div>
        `;
    }).join("")}</div>`;

    renderIcons(menuContainer);
    isMenuOpen = true;

    const activeEl = menuContainer.querySelector(".skills-menu-item.is-selected");
    if (activeEl) {
        activeEl.scrollIntoView({ block: "nearest" });
    }

    menuContainer.querySelectorAll(".skills-menu-item").forEach(el => {
        el.addEventListener("mousedown", (e) => e.preventDefault());
        el.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            const idx = parseInt(el.dataset.index, 10);
            if (!isNaN(idx) && items[idx]) {
                chooseFileMention(items[idx]);
            }
        });
    });
}

function openOrUpdateFileMentions(query = "") {
    currentFilter = query;
    const fetchId = ++activeFetchId;

    const run = async () => {
        try {
            const results = await queryWorkspaceFiles(query);
            if (fetchId !== activeFetchId) return;
            currentResults = results;
            renderMenu(results);
        } catch (err) {
            if (fetchId !== activeFetchId) return;
            currentResults = [];
            renderMenu([]);
        }
    };

    if (!query && Array.isArray(cachedRootFiles)) {
        run();
        return;
    }

    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(run, query ? 90 : 0);
}

function chooseFileMention(item) {
    if (!item) return;
    isSelectingFile = true;
    closeFileMentionsMenu();

    const input = document.getElementById("input");
    if (input) {
        const val = input.value || "";
        const selStart = (typeof input.selectionStart === "number" && input.selectionStart >= 0)
            ? input.selectionStart
            : val.length;
        const before = val.slice(0, selStart);
        const after = val.slice(selStart);
        const replacedBefore = before.replace(/(^|\s)@([^\s@]*)$/, `$1@${item.path} `);
        const newVal = replacedBefore + after;
        input.value = newVal;
        input.focus();
        if (typeof input.setSelectionRange === "function") {
            input.setSelectionRange(replacedBefore.length, replacedBefore.length);
        }
        input.dispatchEvent(new Event("input", { bubbles: true }));
    }

    setTimeout(() => {
        isSelectingFile = false;
    }, 100);
}

export function initFileMentions() {
    const input = document.getElementById("input");
    if (!input) return;

    window.addEventListener("workspace-files-changed", () => {
        cachedRootFiles = null;
    });

    const handleInput = () => {
        if (isSelectingFile) {
            if (isMenuOpen) closeFileMentionsMenu();
            return;
        }
        const val = input.value || "";
        const selStart = (typeof input.selectionStart === "number" && input.selectionStart >= 0)
            ? input.selectionStart
            : val.length;
        const textBeforeCursor = val.slice(0, selStart);
        const match = textBeforeCursor.match(/(?:^|\s)@([^\s@]*)$/);

        if (match) {
            const query = match[1] || "";
            openOrUpdateFileMentions(query);
        } else if (isMenuOpen) {
            closeFileMentionsMenu();
        }
    };

    input.addEventListener("input", handleInput);
    input.addEventListener("keyup", (e) => {
        if (["ArrowDown", "ArrowUp", "Enter", "Escape", "Tab"].includes(e.key)) return;
        handleInput();
    });

    input.addEventListener("keydown", (e) => {
        if (!isMenuOpen || !menuContainer) return;

        if (e.key === "ArrowDown") {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (currentResults.length > 0) {
                selectedIndex = (selectedIndex + 1) % currentResults.length;
                renderMenu(currentResults);
            }
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (currentResults.length > 0) {
                selectedIndex = (selectedIndex - 1 + currentResults.length) % currentResults.length;
                renderMenu(currentResults);
            }
        } else if (e.key === "Enter" || e.key === "Tab") {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            if (currentResults.length > 0) {
                const chosen = currentResults[selectedIndex] || currentResults[0];
                if (chosen) chooseFileMention(chosen);
            } else {
                closeFileMentionsMenu();
            }
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            closeFileMentionsMenu();
        }
    }, { capture: true });

    document.addEventListener("click", (e) => {
        if (!isMenuOpen) return;
        if (menuContainer && !menuContainer.contains(e.target) && e.target !== input) {
            closeFileMentionsMenu();
        }
    });
}
