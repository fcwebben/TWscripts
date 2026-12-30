/*
 * Copyright (c) 2026 Twactics
 * License: MIT
 *
 * Twactics Incoming Date Filter - v1.0.0
 * Filters the existing incomings overview using arrival time in server time.
 * Hidden commands are deselected and disabled, including on bulk selection.
 * No server requests, automatic bulk actions, attacks or support are performed.
 * Unofficial third-party script; obtain any required world/script approval.
 * Always review selected commands before using Ignore or other bulk actions.
 */
(function () {
    'use strict';
    const KEY = '__twIncomingDateFilterV1';
    const STYLE_ID = 'tw-incoming-date-style';
    const HIDDEN = 'tw-incoming-date-hidden';
    const table = document.getElementById('incomings_table');
    const mode = new URLSearchParams(location.search).get('mode') || window.game_data?.mode;
    if (mode !== 'incomings' || !table) {
        alert('Open Overview > Incomings before running this script.');
        return;
    }
    if (table[KEY]) {
        table[KEY].focus();
        return;
    }
    // Civil timestamps use UTC arithmetic only to avoid the PC's time zone/DST.
    const DAY = 86400000;
    const pad = (v, n = 2) => String(v).padStart(n, '0');
    function civil(y, m, d, h = 0, min = 0, s = 0, ms = 0) {
        if (y < 2000 || y > 2199 || m < 1 || m > 12 || d < 1 || d > 31 ||
            h < 0 || h > 23 || min < 0 || min > 59 || s < 0 || s > 59 || ms < 0 || ms > 999) return NaN;
        const t = Date.UTC(y, m - 1, d, h, min, s, ms);
        const date = new Date(t);
        return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? t : NaN;
    }
    function parseDate(text, base) {
        const a = text.match(/\b(20\d{2}|21\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
        if (a) return civil(+a[1], +a[2], +a[3]);
        const b = text.match(/\b(\d{1,2})[./-](\d{1,2})(?:[./-](\d{4}|\d{2})\b)?/);
        if (!b) return NaN;
        if (b[3]) return civil(+b[3] < 100 ? 2000 + +b[3] : +b[3], +b[2], +b[1]);
        if (!Number.isFinite(base)) return NaN;
        let y = new Date(base).getUTCFullYear();
        let value = civil(y, +b[2], +b[1]);
        if (Number.isFinite(value) && value < base) value = civil(y + 1, +b[2], +b[1]);
        return value;
    }
    function serverDay() {
        const explicit = parseDate(document.getElementById('serverDate')?.textContent || '');
        if (Number.isFinite(explicit)) return explicit;
        const seconds = Number(window.server_utc_diff);
        if (Number.isFinite(seconds) && Math.abs(seconds) <= 14 * 3600 && window.server_utc_diff != null) {
            const now = new Date(Date.now() + seconds * 1000);
            return civil(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
        }
        return NaN;
    }
    const base = serverDay();
    if (!Number.isFinite(base)) {
        alert('Could not read the game server date. No filter was applied.');
        return;
    }
    const normal = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    const header = [...table.rows].find(r => [...r.cells].some(c => c.tagName === 'TH' &&
        /^(arrival time|arrival|time of arrival|ankomsttid)(?:\s|$)/i.test(normal(c.textContent))));
    const arrivalIndex = header ? [...header.cells].findIndex(c =>
        /^(arrival time|arrival|time of arrival|ankomsttid)(?:\s|$)/i.test(normal(c.textContent))) : -1;
    if (arrivalIndex < 0) {
        alert('Arrival time column not found. No filter was applied.');
        return;
    }
    function arrival(text) {
        text = normal(text);
        // Milliseconds can be rendered as a nested span: 12:34:56:789.
        const clock = text.match(/\b(\d{1,2}):(\d{2}):(\d{2})(?:\s*[:.]\s*(\d{1,3}))?(?!\d)/);
        if (!clock) return NaN;
        const prefix = text.slice(0, clock.index);
        let date = /\b(today|idag)\b/.test(prefix) ? base :
            /\b(tomorrow|imorgon)\b/.test(prefix) ? base + DAY : parseDate(prefix, base);
        // A time without a date is ambiguous, so never select it by guessing.
        if (!Number.isFinite(date)) return NaN;
        const d = new Date(date);
        return civil(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(),
            +clock[1], +clock[2], +clock[3], +(clock[4] || '').padEnd(3, '0'));
    }
    function inputTime(value, end = false) {
        const m = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
        if (!m) return NaN;
        // datetime-local omits zero seconds; the inclusive end includes all 999 ms of that second.
        return civil(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0), end ? 999 : 0);
    }
    function inputDate(value) {
        const d = new Date(value);
        return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = '.' + HIDDEN + '{display:none!important}' +
        '#tw-incoming-date-panel{box-sizing:border-box;margin:8px 0;padding:9px;border:1px solid #b39a69;background:#f4e4bc}' +
        '#tw-incoming-date-panel .twidf-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:end}' +
        '#tw-incoming-date-panel label{display:flex;flex-direction:column;gap:3px;font-weight:bold}' +
        '#tw-incoming-date-panel input{max-width:100%;box-sizing:border-box;padding:4px}' +
        '#tw-incoming-date-panel .twidf-info{margin-top:7px;line-height:1.4}';
    document.head.append(style);
    const panel = document.createElement('section');
    panel.id = 'tw-incoming-date-panel';
    panel.innerHTML = '<strong>Twactics Incoming Date Filter</strong> <small>(server time)</small>' +
        '<div class="twidf-controls" style="margin-top:7px">' +
        '<label>From<input type="datetime-local" step="1" data-field="from"></label>' +
        '<label>To (inclusive)<input type="datetime-local" step="1" data-field="to"></label>' +
        '<button type="button" class="btn" data-action="apply">Filter</button>' +
        '<button type="button" class="btn" data-action="select">Select visible</button>' +
        '<button type="button" class="btn" data-action="reset">Reset</button>' +
        '<button type="button" class="btn" data-action="close">Close</button></div>' +
        '<div class="twidf-info" role="status" aria-live="polite"></div>';
    table.before(panel);
    const from = panel.querySelector('[data-field=from]');
    const to = panel.querySelector('[data-field=to]');
    const info = panel.querySelector('.twidf-info');
    from.value = inputDate(base) + 'T00:00:00';
    to.value = inputDate(base) + 'T23:59:59';
    const originals = new Map();
    const hiddenRows = new Set();
    let range = null;
    let disposed = false;
    function commands() {
        return [...table.rows].filter(row => row.querySelector('td') && !row.querySelector('th') &&
            row.querySelector('input[type=checkbox]'));
    }
    function hide(row) {
        if (!hiddenRows.has(row)) {
            hiddenRows.add(row);
            row.classList.add(HIDDEN);
        }
        for (const box of row.querySelectorAll('input[type=checkbox]')) {
            if (!originals.has(box)) originals.set(box, box.disabled);
            box.checked = false;
            box.disabled = true;
        }
    }
    function restore() {
        for (const [box, disabled] of originals) {
            box.checked = false;
            box.disabled = disabled;
        }
        for (const row of hiddenRows) row.classList.remove(HIDDEN);
        originals.clear();
        hiddenRows.clear();
    }
    function visible(row) {
        return !row.hidden && getComputedStyle(row).display !== 'none' &&
            getComputedStyle(row).visibility !== 'hidden';
    }
    function guard() {
        if (disposed || !range) return;
        // Also catches rows inserted after filtering, and rows hidden by another filter.
        let total = 0, shown = 0, selected = 0, unknown = 0;
        for (const row of commands()) {
            total++;
            const t = arrival(row.cells[arrivalIndex]?.textContent || '');
            if (!Number.isFinite(t)) unknown++;
            if (!Number.isFinite(t) || t < range[0] || t > range[1] ||
                hiddenRows.has(row) || !visible(row)) {
                hide(row);
                continue;
            }
            shown++;
            if ([...row.querySelectorAll('input[type=checkbox]')].some(b => b.checked && !b.disabled)) selected++;
        }
        info.textContent = shown + ' / ' + total + ' visible · ' + selected + ' selected' +
            (unknown ? ' · ' + unknown + ' unreadable arrival time(s) excluded' : '') +
            ' · Current page only.';
    }
    function apply() {
        const lo = inputTime(from.value);
        const hi = inputTime(to.value, true);
        if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
            info.textContent = 'Enter a valid From and To range. Existing filter is unchanged.';
            return;
        }
        // Keep previously disabled inputs disabled when another supported filter is active.
        restore();
        range = [lo, hi];
        guard();
    }
    function reset() {
        range = null;
        restore();
        info.textContent = 'No date filter active. Previously hidden commands remain unselected.';
    }
    function selectVisible() {
        if (!range) { info.textContent = 'Apply a date filter first.'; return; }
        guard();
        let lastChanged = null;
        for (const row of commands()) {
            if (!visible(row)) continue;
            for (const box of row.querySelectorAll('input[type=checkbox]')) {
                if (!box.disabled && !box.checked) {
                    box.checked = true;
                    lastChanged = box;
                }
            }
        }
        if (lastChanged) lastChanged.dispatchEvent(new Event('change', { bubbles: true }));
        guard();
    }
    function afterEvent() {
        if (!range) return;
        guard();
        queueMicrotask(guard);
    }
    function close() {
        disposed = true;
        reset();
        observer.disconnect();
        document.removeEventListener('click', guard, true);
        document.removeEventListener('click', afterEvent);
        document.removeEventListener('change', afterEvent);
        document.removeEventListener('submit', guard, true);
        panel.remove();
        style.remove();
        delete table[KEY];
    }
    // Game Select all handlers may set checked on disabled inputs. Guard before,
    // after and at submit, with disabled inputs excluded from form serialization.
    document.addEventListener('click', guard, true);
    document.addEventListener('click', afterEvent);
    document.addEventListener('change', afterEvent);
    document.addEventListener('submit', guard, true);
    // Observe actual added/removed table rows without reacting to countdown text mutations.
    const observer = new MutationObserver(records => {
        if (range && records.some(record => [...record.addedNodes, ...record.removedNodes]
            .some(node => node.nodeType === 1 && (node.matches('tr,input[type=checkbox]') || node.querySelector('tr,input[type=checkbox]'))))) guard();
    });
    observer.observe(table, { childList: true, subtree: true });
    panel.querySelector('[data-action=apply]').addEventListener('click', apply);
    panel.querySelector('[data-action=select]').addEventListener('click', selectVisible);
    panel.querySelector('[data-action=reset]').addEventListener('click', reset);
    panel.querySelector('[data-action=close]').addEventListener('click', close);
    table[KEY] = { focus() { from.focus(); } };
    info.textContent = 'Choose a date/time range, then Filter. Only this loaded page is filtered.';
})();
