/*
 * Twactics - Battle of the Tower Regiments PP Log v1.0
 * Read-only companion to the Twactics Premium Points Log (twactics.com/script/ppLog.js).
 * Uses only the player's own Premium Points log. No game actions, external requests,
 * purchases, transfers or changes to the existing PP Log cache.
 */
(async () => {
    'use strict';

    const NAME = 'Battle of the Tower - Regiments PP Log';
    const VERSION = '1.0';
    const MATCH = /^battle of the tower regiments\b/i;
    const MIN_INTERVAL = 210;
    const ROOT_ID = 'twactics-tower-regiments-pp-log';
    const KEY = 'TwacticsTowerRegimentsPPLog_v1';
    const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const esc = s => String(s ?? '').replace(/[&<>"']/g, c =>
        ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const format = n => new Intl.NumberFormat('en-US').format(n);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const game = typeof game_data !== 'undefined' ? game_data : {};
    const current = new URL(location.href);
    const village = game.village?.id || current.searchParams.get('village');
    const sitter = current.searchParams.get('t') ||
        (Number(game.player?.sitter) > 0 ? game.player?.id : null);
    const account = game.player?.id || sitter;
    const storageKey = account ? KEY + ':' + account + ':' + (sitter || 'own') : null;

    if (!village && current.pathname !== '/game.php') {
        alert('Open Tribal Wars and run the script again.');
        return;
    }
    const old = document.getElementById(ROOT_ID);
    if (old) { old.focus(); return; }

    let lastStarted = 0;
    let cancelled = false;
    let running = false;
    const overlay = document.createElement('div');
    overlay.id = ROOT_ID;
    overlay.tabIndex = -1;
    overlay.style.cssText = 'position:fixed;inset:0;z-index:1000000;background:#0007;display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;';
    overlay.innerHTML = `
        <div style="width:960px;max-width:100%;max-height:92vh;overflow:auto;box-sizing:border-box;background:#f4e4bc;border:2px solid #7d510f;padding:12px;color:#33210e;border-radius:4px;box-shadow:0 6px 25px #0005;font:13px Arial,sans-serif;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;">
                <h2 style="margin:0;font-size:19px;color:#532b10;">${NAME} <small style="font-size:11px;">v${VERSION}</small></h2>
                <button type="button" class="btn" data-close>Close</button>
            </div>
            <div data-body></div>
        </div>`;
    document.body.appendChild(overlay);
    const body = overlay.querySelector('[data-body]');
    overlay.querySelector('[data-close]').onclick = () => {
        cancelled = true;
        overlay.remove();
    };
    overlay.focus();

    function logUrl(page) {
        const url = new URL('/game.php', location.origin);
        if (village) url.searchParams.set('village', String(village));
        if (sitter) url.searchParams.set('t', String(sitter));
        url.searchParams.set('screen', 'premium');
        url.searchParams.set('mode', 'log');
        url.searchParams.set('page', String(page));
        return url;
    }

    async function getPage(page) {
        for (let attempt = 0; attempt < 3; attempt++) {
            if (cancelled) throw new Error('Cancelled.');
            const wait = MIN_INTERVAL - (Date.now() - lastStarted);
            if (wait > 0) await sleep(wait);
            if (cancelled) throw new Error('Cancelled.');
            lastStarted = Date.now();
            try {
                const response = await fetch(logUrl(page), {
                    method: 'GET', credentials: 'same-origin', cache: 'no-store'
                });
                if (!response.ok) {
                    const error = new Error('HTTP ' + response.status + ' on page ' + (page + 1));
                    error.retry = response.status === 429 || response.status >= 500;
                    throw error;
                }
                return new DOMParser().parseFromString(await response.text(), 'text/html');
            } catch (error) {
                if (attempt === 2 || error.retry === false) throw error;
                await sleep(600 * (attempt + 1));
            }
        }
    }

    function maxPage(doc) {
        let max = 0;
        for (const n of doc.querySelectorAll('a[href*="mode=log"], option[value*="mode=log"]')) {
            try {
                const url = new URL(n.getAttribute('href') || n.getAttribute('value'), location.origin);
                const page = Number(url.searchParams.get('page') || 0);
                if (Number.isSafeInteger(page) && page >= 0) max = Math.max(max, page);
            } catch (_) {}
        }
        return max;
    }

    function readRows(doc) {
        const tables = [...doc.querySelectorAll('table.vis')];
        const rowsOf = table => [...table.querySelectorAll('tr')]
            .map(row => [...row.cells])
            .filter(cells => cells.length >= 6 && cells.every(c => c.tagName === 'TD'));
        const table = tables.find(t => {
            const heads = [...t.querySelectorAll('th')].map(h => clean(h.textContent).toLowerCase());
            return heads.some(h => h === 'change') &&
                heads.some(h => h.includes('more information'));
        }) || tables.find(t => t.querySelectorAll('th').length >= 6 && rowsOf(t).length);
        if (!table) throw new Error('Could not identify the Premium Points log table.');
        return rowsOf(table).map(cells => {
            const [date, world, transaction, change, newTotal, info] =
                cells.slice(0, 6).map(c => clean(c.textContent));
            const normalized = change.replace(/\u2212/g, '-').replace(/[\s,.']/g, '');
            const amount = /^[+-]?\d+$/.test(normalized) ? Number(normalized) : null;
            return {date, world, transaction, change, newTotal, info,
                amount: Number.isSafeInteger(amount) ? amount : null};
        });
    }

    function fingerprint(row) {
        return JSON.stringify([row.date, row.world, row.transaction, row.change, row.newTotal, row.info]);
    }
    function isRegiment(row) { return MATCH.test(row.info); }
    function size(row) {
        const match = row.info.match(/\bregiments\s*[-–—:]\s*(\d+)\s*$/i);
        return match ? Number(match[1]) : null;
    }
    function load() {
        if (!storageKey) return null;
        try {
            const state = JSON.parse(localStorage.getItem(storageKey) || 'null');
            if (state && state.version === 1 && Array.isArray(state.rows) &&
                typeof state.marker === 'string') return state;
        } catch (_) {}
        return null;
    }
    function save(state) {
        if (!storageKey) return false;
        try { localStorage.setItem(storageKey, JSON.stringify(state)); return true; }
        catch (_) { return false; }
    }

    const table = (heads, rows) => `<div style="overflow:auto;"><table class="vis" style="width:100%;border-collapse:collapse;"><thead><tr>${heads.map(x => '<th>'+esc(x)+'</th>').join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
    const td = x => '<td>'+esc(x)+'</td>';
    const spent = rows => rows.reduce((sum, row) => sum - row.amount, 0);
    const card = (label, value) => `<div style="flex:1;min-width:120px;padding:10px;background:#fff7e2;border:1px solid #c8b58b;"><div style="font-size:11px;text-transform:uppercase;">${esc(label)}</div><div style="font-size:22px;font-weight:bold;margin-top:3px;">${esc(value)}</div></div>`;

    function render(state, pages, scanned, cached, saved) {
        const all = state.rows.filter(r => r.amount < 0);
        const invalid = state.rows.filter(r => r.amount === null);
        const worlds = [...new Set(all.map(r => r.world))].sort((a,b) => a.localeCompare(b, undefined, {numeric:true}));
        body.innerHTML = `
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
                <label for="tw-tower-world"><b>World:</b></label>
                <select id="tw-tower-world"><option value="">All worlds</option>${worlds.map(w=>'<option>'+esc(w)+'</option>').join('')}</select>
                <button class="btn" type="button" data-rebuild style="margin-left:auto;">Rebuild from log</button>
            </div>
            <div data-result></div>
            <p style="font-size:11px;margin:9px 0 0;">${format(pages)} page(s) read, ${format(scanned)} new log entries checked${cached?' (incremental scan)':''}. ${saved?'History saved locally.':'History not saved; next run may rescan.'} Only matching negative Change values are counted. The result covers the accessible PP log history, not just the current event.</p>
            ${invalid.length?`<p style="color:#a00;">${format(invalid.length)} matching row(s) had unreadable Change values and were excluded.</p>`:''}`;
        const select = body.querySelector('select');
        const result = body.querySelector('[data-result]');
        function update() {
            const rows = all.filter(r => !select.value || r.world === select.value);
            const totalRegiments = rows.reduce((sum,r) => sum + (size(r) || 0), 0);
            const packs = {};
            for (const r of rows) {
                const qty = size(r);
                const key = qty === null ? '?' : String(qty);
                const p = packs[key] ||= {purchases:0, units:0, pp:0};
                p.purchases++;
                p.units += qty || 0;
                p.pp -= r.amount;
            }
            const sorted = Object.keys(packs).sort((a,b) => a==='?'?1:b==='?'?-1:Number(a)-Number(b));
            const breakdown = sorted.map(k => '<tr>'+[k==='?'?'Unknown':k,format(packs[k].purchases),k==='?'?'Unknown':format(packs[k].units),format(packs[k].pp)+' PP'].map(td).join('')+'</tr>').join('');
            const details = rows.map(r => '<tr>'+[r.date,r.world,r.info,r.change].map(td).join('')+'</tr>').join('');
            result.innerHTML = `
                <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;">
                    ${card('Total PP spent',format(spent(rows))+' PP')}
                    ${card('Purchases',format(rows.length))}
                    ${card('Regiments bought',format(totalRegiments)+(rows.some(r=>size(r)===null)?' (known)':''))}
                </div>
                <h3 style="margin:8px 0;">Breakdown by pack</h3>
                ${table(['Pack size','Purchases','Regiments','PP spent'],breakdown||'<tr><td colspan="4">No matching purchases</td></tr>')}
                <h3 style="margin:14px 0 8px;">Purchase history</h3>
                <div style="max-height:48vh;overflow:auto;">${table(['Date','World','More information','Change'],details||'<tr><td colspan="4">No matching purchases</td></tr>')}</div>`;
        }
        select.onchange = update;
        update();
        body.querySelector('[data-rebuild]').onclick = () => {
            if (confirm('Re-scan all available Premium Points log pages?')) run(true);
        };
    }

    async function run(rebuild = false) {
        if (running || cancelled) return;
        running = true;
        const prior = rebuild ? null : load();
        try {
            body.textContent = 'Reading Premium Points log...';
            let page = 0, last = 0, pages = 0, scanned = 0, marker = null;
            let found = !prior;
            let stop = false;
            const additions = [];
            const visited = new Set();
            while (!stop && page <= last) {
                if (cancelled) return;
                const doc = await getPage(page);
                const rows = readRows(doc);
                last = Math.max(last, maxPage(doc));
                pages++;
                if (page === 0) marker = rows.length ? fingerprint(rows[0]) : null;
                if (rows.length) {
                    const pageId = JSON.stringify([fingerprint(rows[0]), fingerprint(rows[rows.length-1]), rows.length]);
                    if (visited.has(pageId)) throw new Error('A log page was repeated. The scan was stopped to avoid double counting.');
                    visited.add(pageId);
                }
                for (const row of rows) {
                    if (prior && fingerprint(row) === prior.marker) {
                        found = true; stop = true; break;
                    }
                    scanned++;
                    if (isRegiment(row)) additions.push(row);
                }
                body.textContent = 'Reading PP log: ' + pages + '/' + (last+1) +
                    ' pages - ' + format(additions.filter(r => r.amount < 0).length) + ' new regiment purchases found.';
                page++;
            }
            if (!found) throw new Error('The saved history marker is no longer in the accessible log. Rebuild to use the current available history.');
            // Ensure the log did not shift due to a new transaction during the scan.
            if (pages > 1) {
                const latest = readRows(await getPage(0));
                if ((latest.length ? fingerprint(latest[0]) : null) !== marker)
                    throw new Error('The PP log changed while scanning. Run the scan again to avoid missing or duplicate rows.');
            }
            if (cancelled) return;
            const state = {version:1, marker, rows:[...additions,...(prior?.rows || [])]};
            const saved = marker ? save(state) : false;
            render(state,pages,scanned,Boolean(prior),saved);
        } catch (error) {
            if (cancelled) return;
            console.error(NAME, error);
            body.innerHTML = `<p style="color:#a00;white-space:pre-wrap;">${esc(error.message || error)}</p><p>No saved data was changed.</p><button class="btn" type="button" data-retry>Retry</button> <button class="btn" type="button" data-rebuild>Rebuild from log</button>`;
            body.querySelector('[data-retry]').onclick = () => run(rebuild);
            body.querySelector('[data-rebuild]').onclick = () => {
                if (confirm('Re-scan all available Premium Points log pages?')) run(true);
            };
        } finally { running = false; }
    }
    await run();
})();
