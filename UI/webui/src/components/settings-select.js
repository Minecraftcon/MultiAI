/* =========================================================
   IN-PAGE SETTINGS DROPDOWN
   Several Android WebView wrappers never show the native
   <select> popup, so the option list is rendered in the page
   itself while the underlying <select> keeps its value and
   fires the usual input/change events.
   ========================================================= */

let openMenuEl = null;
let openSelectEl = null;
let initialized = false;

function closeMenu(refocus = false) {
    const menu = openMenuEl;
    const select = openSelectEl;
    openMenuEl = null;
    openSelectEl = null;

    if (menu && menu.parentNode) {
        menu.parentNode.removeChild(menu);
    }
    if (select) {
        select.setAttribute("aria-expanded", "false");
        if (refocus && typeof select.focus === "function") {
            try {
                select.focus({ preventScroll: true });
            } catch (_) {
                select.focus();
            }
        }
    }
}

function positionMenu(menu, select) {
    const margin = 8;
    const gap = 6;
    const rect = select.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;

    const width = Math.max(180, Math.min(rect.width || 220, vw - margin * 2));
    menu.style.width = `${Math.round(width)}px`;
    const left = Math.min(Math.max(margin, rect.left), Math.max(margin, vw - width - margin));
    menu.style.left = `${Math.round(left)}px`;

    menu.style.maxHeight = `${Math.round(Math.max(140, Math.min(340, vh * 0.55)))}px`;

    const menuHeight = menu.offsetHeight;
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    let top;
    if (menuHeight <= spaceBelow || spaceBelow >= spaceAbove) {
        top = rect.bottom + gap;
    } else {
        top = Math.max(margin, rect.top - gap - menuHeight);
    }
    menu.style.top = `${Math.round(top)}px`;
}

function openMenu(select) {
    if (!select || select.disabled) return;
    if (openSelectEl === select && openMenuEl) return;
    closeMenu();

    const menu = document.createElement("div");
    menu.className = "settings-select-menu";
    menu.setAttribute("role", "listbox");

    Array.from(select.options || []).forEach((option) => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "settings-select-option";
        item.setAttribute("role", "option");
        item.dataset.value = option.value;

        if (option.value === select.value) {
            item.classList.add("is-selected");
            item.setAttribute("aria-selected", "true");
        }

        const label = document.createElement("span");
        label.className = "settings-select-option-label";
        label.textContent = option.textContent;
        item.appendChild(label);

        const check = document.createElement("span");
        check.className = "settings-select-option-check";
        check.setAttribute("aria-hidden", "true");
        check.textContent = "✓";
        item.appendChild(check);

        item.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (select.value !== option.value) {
                select.value = option.value;
                const view = (select.ownerDocument && select.ownerDocument.defaultView) || window;
                select.dispatchEvent(new view.Event("input", { bubbles: true }));
                select.dispatchEvent(new view.Event("change", { bubbles: true }));
            }
            closeMenu(true);
        });

        menu.appendChild(item);
    });

    document.body.appendChild(menu);
    openMenuEl = menu;
    openSelectEl = select;
    select.setAttribute("aria-expanded", "true");

    positionMenu(menu, select);

    const selectedItem = menu.querySelector(".settings-select-option.is-selected") || menu.firstElementChild;
    if (selectedItem) {
        menu.scrollTop = Math.max(
            0,
            selectedItem.offsetTop - Math.round(menu.clientHeight / 2) + Math.round(selectedItem.offsetHeight / 2)
        );
        try {
            selectedItem.focus({ preventScroll: true });
        } catch (_) {
            selectedItem.focus();
        }
    }
}

function findSettingsSelect(target) {
    if (!(target instanceof Element)) return null;
    const select = target.closest("select.settings-select");
    if (!select || select.disabled) return null;
    return select;
}

function moveMenuFocus(delta) {
    if (!openMenuEl) return;
    const items = Array.from(openMenuEl.querySelectorAll(".settings-select-option"));
    if (!items.length) return;
    const current = items.indexOf(document.activeElement);
    const next = Math.max(0, Math.min(items.length - 1, (current === -1 ? 0 : current) + delta));
    try {
        items[next].focus({ preventScroll: true });
    } catch (_) {
        items[next].focus();
    }
    const item = items[next];
    const itemTop = item.offsetTop;
    const itemBottom = itemTop + item.offsetHeight;
    if (itemTop < openMenuEl.scrollTop) {
        openMenuEl.scrollTop = itemTop;
    } else if (itemBottom > openMenuEl.scrollTop + openMenuEl.clientHeight) {
        openMenuEl.scrollTop = itemBottom - openMenuEl.clientHeight;
    }
}

export function initSettingsSelects() {
    if (initialized) return;
    initialized = true;

    // Suppress the native popup (which never opens in some WebViews) and
    // render the options in-page instead.
    document.addEventListener(
        "pointerdown",
        (e) => {
            const select = findSettingsSelect(e.target);
            if (select) {
                e.preventDefault();
                openMenu(select);
                return;
            }
            if (openMenuEl && !openMenuEl.contains(e.target)) {
                closeMenu();
            }
        },
        true
    );

    // Fallback for environments that only deliver click on the select.
    document.addEventListener("click", (e) => {
        const select = findSettingsSelect(e.target);
        if (!select) return;
        e.preventDefault();
        openMenu(select);
    });

    document.addEventListener("keydown", (e) => {
        if (openMenuEl) {
            if (e.key === "Escape") {
                e.preventDefault();
                closeMenu(true);
            } else if (e.key === "ArrowDown") {
                e.preventDefault();
                moveMenuFocus(1);
            } else if (e.key === "ArrowUp") {
                e.preventDefault();
                moveMenuFocus(-1);
            } else if (e.key === "Tab") {
                closeMenu();
            }
            return;
        }

        const select = findSettingsSelect(e.target);
        if (select && (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            openMenu(select);
        }
    });

    window.addEventListener("resize", () => closeMenu());

    document.addEventListener(
        "scroll",
        (e) => {
            if (!openMenuEl) return;
            if (e.target instanceof Node && openMenuEl.contains(e.target)) return;
            closeMenu();
        },
        true
    );

    window.addEventListener("hashchange", () => closeMenu());
}
