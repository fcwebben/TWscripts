/**
 * Twactics Village Notes Backup v1.0.0
 * Run in the browser console on Map > See Village Notes (screen=notes).
 * Read-only: GET requests to explicit notes pagination links only.
 * Exports a local JSON file containing offline HTML and text for every collected page.
 * No uploads, deletion, or restore actions. Verify the backup before deleting notes.
 */
(async function () {
    "use strict";
    const start = new URL(location.href);
    if (start.searchParams.get("screen") !== "notes" || !window.game_data?.player) {
        alert("Open Map > See Village Notes and run this script there.");
        return;
    }
    const key = "__twacticsNotesBackup";
    if (window[key]) { console.warn("A backup is already running."); return; }
    window[key] = true;
    const queue = [], seen = new Set(), pages = [], errors = [], warnings = new Set();
    const villageIds = new Set();
    const pageKeys = ["page", "p", "offset", "start"];
    const safeKeys = new Set(["screen", "village", "mode", "t", "group", "order", "dir", "sort", ...pageKeys]);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const normalize = href => {
        let u;
        try { u = new URL(href, start); } catch { return null; }
        if (u.origin !== start.origin || u.pathname !== start.pathname ||
            u.searchParams.get("screen") !== "notes") return null;
        if ([...u.searchParams.keys()].some(k => !safeKeys.has(k))) return null;
        for (const k of ["village", "mode", "t", "group", "order", "dir", "sort"]) {
            if (u.searchParams.get(k) !== start.searchParams.get(k)) return null;
        }
        u.hash = "";
        u.searchParams.sort();
        return u.href;
    };
    const enqueue = href => {
        const url = normalize(href);
        if (!url || seen.has(url)) return;
        seen.add(url);
        queue.push(url);
    };
    const pagination = (root, base) => {
        for (const a of root.querySelectorAll("a[href], option[value]")) {
            const href = a.getAttribute("href") || a.getAttribute("value");
            if (!href) continue;
            let u;
            try { u = new URL(href, base); } catch { continue; }
            if (u.searchParams.get("screen") === "notes" &&
                pageKeys.some(k => u.searchParams.has(k))) {
                if (normalize(u.href)) enqueue(u.href);
                else warnings.add("A notes pagination link was skipped because its parameters differ from the current view.");
            }
        }
        for (const el of root.querySelectorAll("select, [onclick], a[href='#']")) {
            if (el.closest(".paged-nav, .pagination, .page-nav") ||
                /^(page|p|offset|start)$/i.test(el.name || "")) {
                if (el.tagName !== "SELECT" || [...el.options].some(o => !normalize(o.value))) {
                    warnings.add("A pagination control may require manual navigation. Verify that every page is included.");
                }
            }
        }
    };
    function collect(doc, url) {
        const root = doc.querySelector("#content_value");
        if (!root || /login\.php/.test(url)) throw new Error("Notes page content not found.");
        pagination(root, url);
        const clone = root.cloneNode(true);
        // Keep note editor text (including unsaved text on the current page).
        const originalFields = [...root.querySelectorAll("textarea")];
        [...clone.querySelectorAll("textarea")].forEach((el, i) => {
            const pre = doc.createElement("pre");
            pre.textContent = originalFields[i]?.value ?? el.textContent;
            el.replaceWith(pre);
        });
        // Preserve note content while removing scripts, form actions, and credentials.
        clone.querySelectorAll("script, style, iframe, object, embed, link, meta, input, button, select").forEach(el => el.remove());
        clone.querySelectorAll("form").forEach(el => el.replaceWith(...el.childNodes));
        for (const el of clone.querySelectorAll("*")) {
            for (const attr of [...el.attributes]) {
                if (/^on/i.test(attr.name) || /^(src|srcset|href|action|formaction|style|data-.*)$/i.test(attr.name)) {
                    // Preserve village ID as inert metadata, not a clickable URL.
                    if (attr.name === "href") {
                        try {
                            const u = new URL(attr.value, start);
                            if (u.origin === start.origin && u.searchParams.get("screen") === "info_village") {
                                const id = u.searchParams.get("id");
                                if (/^\d+$/.test(id || "")) {
                                    el.setAttribute("data-village-id", id);
                                    villageIds.add(id);
                                }
                            }
                        } catch {}
                    }
                    el.removeAttribute(attr.name);
                }
            }
            if (el.tagName === "IMG") {
                const alt = el.getAttribute("alt") || el.getAttribute("title") || "";
                el.replaceWith(doc.createTextNode(alt));
            }
        }
        // Capture every displayed row rather than relying on unverified note selectors.
        const rows = [...clone.querySelectorAll("tr")].filter(row => !row.querySelector("tr")).map(row => ({
            villageIds: [...new Set([...row.querySelectorAll("[data-village-id]")].map(el => el.getAttribute("data-village-id")))],
            cells: [...row.cells].map(cell => ({ text: cell.textContent.trim(), html: cell.innerHTML }))
        }));
        pages.push({
            page: Object.fromEntries([...new URL(url).searchParams].filter(([k]) => pageKeys.includes(k))),
            text: clone.textContent.trim(),
            html: clone.innerHTML,
            rows
        });
    }
    try {
        const initial = normalize(start.href);
        if (!initial) throw new Error("Unsupported notes URL; open the standard See Village Notes page.");
        seen.add(initial);
        collect(document, initial);
        while (queue.length) {
            if (pages.length >= 500) { warnings.add("Page safety limit reached; backup may be incomplete."); break; }
            const url = queue.shift();
            try {
                await sleep(500);
                const res = await fetch(url, {method: "GET", credentials: "same-origin", cache: "no-store"});
                if (!res.ok || !normalize(res.url)) throw new Error("Unexpected HTTP response: " + res.status);
                const doc = new DOMParser().parseFromString(await res.text(), "text/html");
                collect(doc, res.url);
                console.info("[Notes Backup] Pages collected:", pages.length, "Pending:", queue.length);
            } catch (e) {
                errors.push({page: Object.fromEntries([...new URL(url).searchParams].filter(([k]) => pageKeys.includes(k))), error: String(e)});
            }
        }
        if (!villageIds.size) warnings.add("No explicit village IDs were identified. Inspect the exported page text and HTML manually.");
        if (start.searchParams.has("group") || start.searchParams.has("mode")) warnings.add("Current view may be filtered. Select the all-notes view before export.");
        const data = {
            format: "twactics-village-notes-backup-v1",
            exportedAt: new Date().toISOString(),
            world: location.hostname,
            player: {id: game_data.player.id, name: game_data.player.name},
            pageCount: pages.length,
            uniqueLinkedVillageCount: villageIds.size,
            completeness: "UNVERIFIED — compare against the in-game list before deleting anything",
            warnings: [...warnings],
            errors,
            pages
        };
        const blob = new Blob([JSON.stringify(data, null, 2)], {type: "application/json;charset=utf-8"});
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objectUrl;
        a.download = "twactics-notes-" + location.hostname.split(".")[0] + "-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
        console.log("[Notes Backup]", {pages: pages.length, uniqueLinkedVillages: villageIds.size, warnings: [...warnings], errors});
        alert("Backup downloaded: " + pages.length + " page(s), " + villageIds.size + " unique linked villages.\n\nCompleteness is not verified. Open the JSON file and check every notes page before deleting anything." + (errors.length || warnings.size ? "\nSee console for warnings/errors." : ""));
    } catch (e) {
        console.error("[Notes Backup]", e);
        alert("Backup failed: " + e.message + ". Do not delete your notes.");
    } finally { delete window[key]; }
})();
