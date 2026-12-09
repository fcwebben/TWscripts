(async function () {
    "use strict";
    const root = document.querySelector("#inventory_container");
    if (!root) { alert("Open your Inventory first."); return; }
    if (window.__twacticsRespackCounterRunning) return;
    window.__twacticsRespackCounterRunning = true;
    const totals = new Map(), seen = new Set();
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const items = () => [...root.querySelectorAll(".inventory_items .item[data-title]")];
    const currentPage = () => {
        const node = root.querySelector(".inventory_pages .pages strong");
        const match = node && node.textContent.match(/\d+/);
        return match ? Number(match[0]) - 1 : 0;
    };
    const signature = () => items().map(el => el.id + ":" + el.textContent.trim()).join("|");
    const visible = el => !!el && el.getClientRects().length > 0;
    const loading = () => visible(root.querySelector(".inventory_message_loading"));
    const empty = () => visible(root.querySelector(".inventory_message_empty"));
    const originalPage = currentPage();
    let switched = false;
    async function waitReady() {
        for(let i=0;i<100;i++){
            if(!loading() && (items().length || empty())) return;
            await sleep(100);
        }
        throw new Error("Inventory did not finish loading.");
    }
    async function goTo(page) {
        if(currentPage() === page) { await waitReady(); return; }
        if(typeof Inventory === "undefined" || typeof Inventory.showPage !== "function") throw new Error("Inventory pagination is unavailable.");
        const before = signature();
        Inventory.showPage(page, true);
        for(let i=0;i<100;i++){
            if(currentPage() === page && !loading() && ((items().length && signature() !== before) || empty())) return;
            await sleep(100);
        }
        throw new Error("Could not verify inventory page " + (page + 1) + ".");
    }
    function scan() {
        for(const el of items()){
            const m = el.getAttribute("data-title").trim().match(/^Resource package\s*\(\s*(\d+)\s*%\s*\)$/i);
            if(!m) continue;
            const key = el.id;
            if(!key) throw new Error("Resource package is missing its inventory ID.");
            if(seen.has(key)) continue;
            const raw = el.querySelector(".count");
            const count = raw ? Number(raw.textContent.replace(/[\s.,]/g,"")) : 1;
            const pct = Number(m[1]);
            if(!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(pct) || pct < 1) throw new Error("Invalid package count: " + el.getAttribute("data-title"));
            seen.add(key);
            totals.set(pct, (totals.get(pct) || 0) + count);
        }
    }
    try {
        await waitReady();
        const pages = new Set([originalPage]);
        const visited = new Set();
        function discover() {
            for(const link of root.querySelectorAll(".inventory_pages .pages a[onclick]")){
                const m = link.getAttribute("onclick").match(/Inventory\.showPage\(\s*(\d+)/);
                if(m) pages.add(Number(m[1]));
            }
            pages.add(currentPage());
        }
        discover();
        scan(); visited.add(originalPage);
        while([...pages].some(p=>!visited.has(p))){
            const page = [...pages].sort((a,b)=>a-b).find(p=>!visited.has(p));
            switched = true;
            await goTo(page);
            scan(); visited.add(page); discover();
        }
        const sorted = [...totals].sort((a,b)=>a[0]-b[0]);
        const total = sorted.reduce((sum,[pct,count])=>sum+pct*count,0);
        const report = ["Total Resource Packages (%): " + total + "%", "", ...sorted.map(([pct,count])=>"Resource Package ("+pct+"%): "+count+"x")].join("\n");
        if(switched) await goTo(originalPage);
        console.log(report);
        alert(report);
    } catch(error) {
        if(switched && currentPage()!==originalPage) {
            try { await goTo(originalPage); } catch(_) {}
        }
        alert("Resource Package Counter: " + error.message + "\nNo complete total could be verified.");
    } finally {
        window.__twacticsRespackCounterRunning = false;
    }
})();
