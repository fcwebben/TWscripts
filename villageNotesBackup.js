/**
 * Twactics Village Notes Backup v1.1.0
 * Run on the unfiltered personal Village Notes screen (Own notes).
 * Read-only. No form submission, note edits, deletion or external uploads.
 * Original BBCode is preserved exactly as provided in data-note-bb.
 * Explicit same-origin pagination links are followed sequentially.
 * For JS-only pagination, open the next page manually and run again in the
 * same tab; exports accumulate in sessionStorage until the tab is closed.
 * Verify the final count against the game's own notes before deleting anything.
 */
(async function () {
    "use strict";
    const url = new URL(location.href);
    const gd = window.game_data;
    if (url.searchParams.get("screen") !== "notes" || !gd?.player?.id) {
        alert("Open Map > See Village Notes > Own notes first."); return;
    }
    const lock = "__twacticsNotesBackupRunning";
    if (window[lock]) { console.warn("Backup already running."); return; }
    window[lock] = true;
    const storageKey = "twactics-notes-backup-v1.1:" + location.hostname + ":" + gd.player.id;
    const records = new Map(), visited = new Set(), queue = [], errors = [];
    let storageOK = true, pagesRead = 0, linksFound = 0, partialRows = 0;
    const pageKeys = ["page", "p", "offset", "start"];
    const safeKeys = new Set(["screen", "village", "mode", "search", "player", "t", "order", "dir", "sort", ...pageKeys]);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const text = el => el?.textContent.trim() || "";
    const idFromLink = el => {
        if (!el) return null;
        const id = new URL(el.getAttribute("href"), url).searchParams.get("id");
        return /^\d+$/.test(id || "") ? id : null;
    };
    function formFor(doc) {
        const form = [...doc.querySelectorAll("form[action]")].find(f => {
            const a = new URL(f.getAttribute("action"), url);
            return a.origin === url.origin && a.searchParams.get("screen") === "notes" &&
                a.searchParams.get("action") === "delete_notes";
        });
        if (!form) throw new Error("Personal notes table not found.");
        const a = new URL(form.getAttribute("action"), url);
        if (a.searchParams.get("mode") !== "own" || (a.searchParams.get("search") || "").trim() ||
            !["", "0"].includes(a.searchParams.get("player") || "")) {
            throw new Error("Select Own notes and clear all search/player filters before exporting.");
        }
        return form;
    }
    function safePage(href, base) {
        let u;
        try { u = new URL(href, base); } catch { return null; }
        if (u.origin !== url.origin || u.pathname !== url.pathname ||
            u.searchParams.get("screen") !== "notes" ||
            [...u.searchParams.keys()].some(k => !safeKeys.has(k)) ||
            !pageKeys.some(k => /^\d+$/.test(u.searchParams.get(k) || ""))) return null;
        if ((u.searchParams.get("mode") || "own") !== "own" ||
            (u.searchParams.get("search") || "").trim() ||
            !["", "0"].includes(u.searchParams.get("player") || "") ||
            u.searchParams.get("village") !== url.searchParams.get("village") ||
            u.searchParams.get("t") !== url.searchParams.get("t")) return null;
        for (const k of ["order", "dir", "sort"]) {
            if (u.searchParams.get(k) !== url.searchParams.get(k)) return null;
        }
        u.hash = ""; u.searchParams.sort();
        return u.href;
    }
    function discover(doc, base) {
        for (const el of doc.querySelectorAll("a[href], option[value]")) {
            const href = el.getAttribute("href") || el.getAttribute("value");
            if (!href) continue;
            const candidate = safePage(href, base);
            if (candidate && !visited.has(candidate)) {
                visited.add(candidate); queue.push(candidate); linksFound++;
            }
        }
    }
    function collect(doc, base) {
        const form = formFor(doc);
        const boxes = [...form.querySelectorAll('input[name="note_village[]"]')];
        if (!boxes.length) throw new Error("No note rows found on this page.");
        for (const box of boxes) {
            const row = box.closest("tr");
            const villageId = box.value;
            const anchor = row?.querySelector(".village_anchor[data-id]");
            const bodies = [...(row?.querySelectorAll(".village-note-body") || [])];
            if (!/^\d+$/.test(villageId) || !anchor || anchor.getAttribute("data-id") !== villageId ||
                !bodies.length || bodies.some(b => !b.hasAttribute("data-note-bb"))) {
                errors.push("Missing original note or village metadata for village ID " + villageId);
                partialRows++; continue;
            }
            const villageLabel = text(anchor.querySelector("a[href]"));
            const coord = villageLabel.match(/\((\d{1,3}\|\d{1,3})\)/);
            const playerLink = row.cells[1]?.querySelector("a[href]");
            const tribeLink = row.cells[2]?.querySelector("a[href]");
            const entry = {
                villageId,
                villageName: villageLabel.replace(/\s*\(\d{1,3}\|\d{1,3}\)\s*K\d+\s*$/, ""),
                coordinates: coord?.[1] || null,
                villageLabel,
                owner: text(row.cells[1]),
                ownerId: idFromLink(playerLink),
                tribe: text(row.cells[2]),
                tribeId: idFromLink(tribeLink),
                notes: bodies.map(body => ({
                    dateDisplayed: text(body.closest(".village-note")?.querySelector(".village-note-time")),
                    bbcode: body.getAttribute("data-note-bb"),
                    renderedText: text(body)
                }))
            };
            const old = records.get(villageId);
            if (old && JSON.stringify(old.notes) !== JSON.stringify(entry.notes)) {
                errors.push("Note changed between captures for village ID " + villageId + "; previous version retained in history.");
                entry.previousVersions = [...(old.previousVersions || []), old.notes];
            } else if (old?.previousVersions) entry.previousVersions = old.previousVersions;
            records.set(villageId, entry);
        }
        pagesRead++;
        discover(doc, base);
        console.info("[Notes Backup] Pages this run:", pagesRead, "| Unique villages:", records.size);
    }
    function download() {
        const data = {
            format: "twactics-village-notes-backup-v1.1",
            exportedAt: new Date().toISOString(),
            world: location.hostname,
            player: {id: gd.player.id, name: gd.player.name},
            uniqueVillageCount: records.size,
            noteCount: [...records.values()].reduce((n, r) => n + r.notes.length, 0),
            pagesReadThisRun: pagesRead,
            paginationLinksFound: linksFound,
            skippedRowsThisRun: partialRows,
            completeness: "UNVERIFIED: compare with total personal notes in game before deletion.",
            errors,
            villages: [...records.values()]
        };
        const blob = new Blob([JSON.stringify(data, null, 2)], {type:"application/json;charset=utf-8"});
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = objectUrl;
        a.download = "twactics-notes-" + location.hostname.split(".")[0] + "-" + records.size +
            "-villages-" + new Date().toISOString().replace(/[:.]/g, "-") + ".json";
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
        console.log("[Notes Backup] Export summary:", {villages: data.uniqueVillageCount, notes: data.noteCount,
            pagesRead, linksFound, partialRows, errors, sessionSaved: storageOK});
        alert("Exported " + data.noteCount + " notes across " + records.size + " villages.\n" +
            (linksFound ? "Followed available pagination links.\n" : "No supported pagination links found. If more pages exist, open them manually and rerun in this same tab.\n") +
            (storageOK ? "Manual page captures accumulate in this tab.\n" : "Session storage failed; keep each downloaded file separately.\n") +
            (errors.length ? "Warnings/errors: " + errors.length + ". Check console.\n" : "") +
            "Verify the final count and file contents before deleting notes.");
    }
    try {
        formFor(document);
        try {
            const saved = JSON.parse(sessionStorage.getItem(storageKey) || "[]");
            for (const entry of saved) records.set(entry.villageId, entry);
        } catch { storageOK = false; }
        const current = safePage(url.href, url.href);
        if (current) visited.add(current);
        collect(document, url.href);
        while (queue.length) {
            if (pagesRead >= 500) { errors.push("Page limit reached."); break; }
            const next = queue.shift();
            try {
                await sleep(600);
                const res = await fetch(next, {method:"GET", credentials:"same-origin", cache:"no-store", redirect:"error"});
                if (!res.ok) throw new Error("HTTP " + res.status);
                collect(new DOMParser().parseFromString(await res.text(), "text/html"), next);
            } catch (e) { errors.push("Page fetch failed: " + String(e)); }
        }
        try { sessionStorage.setItem(storageKey, JSON.stringify([...records.values()])); }
        catch { storageOK = false; }
        if (!records.size) throw new Error("No complete notes could be extracted.");
        download();
    } catch (e) {
        console.error("[Notes Backup]", e);
        alert("Backup failed: " + e.message + ". Do not delete notes.");
    } finally { delete window[lock]; }
})();
