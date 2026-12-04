(function () {
    const table = document.getElementById('incomings_table');
    if (!table) { alert('Incoming attacks table not found.'); return; }
    const key = '__twAllyIncomingFilter';
    if (table[key]) {
        table[key].forEach((display, row) => { row.style.display = display; });
        delete table[key];
        return;
    }
    const hidden = new Map();
    for (const row of table.rows) {
        if (!row.querySelector('td') || row.querySelector('th') || row.querySelector('td[colspan]')) continue;
        if (!row.querySelector('span.commandicon-ally.command_hover_details')) {
            hidden.set(row, row.style.display);
            row.style.display = 'none';
        }
    }
    table[key] = hidden;
})();
