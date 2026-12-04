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
