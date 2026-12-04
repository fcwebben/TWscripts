/*
 * Copyright (c) 2026 Twactics
 * License: MIT
 *
 * Twactics Ally Incoming Filter
 * Version: 3
 *
 * This script:
 * - Filters the existing incoming commands table by the ally command icon
 * - Hides non-ally rows and disables and clears their checkboxes
 * - Uses local click, change and submit listeners to keep hidden checkboxes unselected
 * - Restores the table and checkbox availability when run again
 *
 * This script does NOT:
 * - Send attacks, support or troops
 * - Automatically click Select All, Ignore or other game actions
 * - Make game-server requests or transmit player data
 * - Automatically ignore incoming commands
 *
 * Disclaimer:
 * This is an unofficial third-party script, provided as is, without warranty.
 * It is not affiliated with or endorsed by InnoGames or Tribal Wars.
 * Approval by the relevant Tribal Wars team has not been verified.
 * Obtain any required approval before use and follow your world's script rules.
 * Always verify selected commands before applying bulk actions such as Ignore.
 * The author is not responsible for unintended selections, losses or other
 * consequences arising from use of this script.
 */

(function () {
    const table = document.getElementById('incomings_table');
    if (!table) { alert('Incoming attacks table not found.'); return; }
    const key = '__twAllyIncomingFilterV2';
    if (table[key]) { table[key](); return; }
    const hidden = new Map();
    const boxes = new Map();
    const selector = 'span.commandicon-ally.command_hover_details';
    for (const row of table.rows) {
        if (!row.querySelector('td') || row.querySelector('th') || !row.querySelector('input[type="checkbox"]') || row.querySelector(selector)) continue;
        hidden.set(row, row.style.display);
        row.style.display = 'none';
        for (const box of row.querySelectorAll('input[type="checkbox"]')) {
            boxes.set(box, box.disabled);
        }
    }
    function guard() {
        for (const box of boxes.keys()) { box.checked = false; box.disabled = true; }
    }
    function afterClick() { guard(); queueMicrotask(guard); }
    guard();
    document.addEventListener('click', afterClick);
    document.addEventListener('change', guard);
    document.addEventListener('submit', guard, true);
    document.addEventListener('click', guard, true);
    table[key] = function () {
        document.removeEventListener('click', afterClick);
        document.removeEventListener('change', guard);
        document.removeEventListener('submit', guard, true);
        document.removeEventListener('click', guard, true);
        for (const [box, disabled] of boxes) { box.checked = false; box.disabled = disabled; }
        for (const [row, display] of hidden) row.style.display = display;
        delete table[key];
    };
    console.info('[Ally filter] Protected ' + boxes.size + ' hidden checkboxes.');
})();
