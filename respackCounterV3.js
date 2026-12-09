(async function () {
    "use strict";
    if (!document.querySelector("#inventory_container")) {
        const url = new URL(location.href);
        if (url.searchParams.get("screen") !== "inventory") {
            const link = document.querySelector('a[href*="screen=inventory"]');
            if (link) {
                const destination = new URL(link.getAttribute("href"), location.href);
                if (destination.origin === location.origin) { location.assign(destination.href); return; }
            }
            url.searchParams.set("screen","inventory");
            for (const key of ["mode","ajax","ajaxaction","action","h","page","id"]) url.searchParams.delete(key);
            location.assign(url.href);
            return;
        }
        for(let i=0;i<100 && !document.querySelector("#inventory_container");i++) await new Promise(resolve=>setTimeout(resolve,100));
    }
    const existing = document.getElementById("twactics-respack-counter");
    if (existing) { existing.style.display = ""; return; }
    if (window.__twacticsRespackCounterRunning) return;
    const box = document.createElement("div");
    box.id = "twactics-respack-counter";
    box.style.cssText = "position:fixed;top:72px;right:20px;width:340px;max-width:calc(100vw - 24px);max-height:calc(100vh - 90px);overflow:auto;z-index:999999;background:#f4e4bc;border:1px solid #7d510f;box-shadow:0 3px 14px #0005;color:#3b250c;font:13px Arial,sans-serif;box-sizing:border-box;border-radius:4px;";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;justify-content:space-between;background:#60421e;color:#fff4d8;padding:9px 10px;font-weight:bold;gap:8px;cursor:move;";
    const title = document.createElement("span");
    title.textContent = "Twactics Resource Package Counter 1.0.2";
    const close = document.createElement("button");
    close.className = "btn";
    close.textContent = "×";
    close.title = "Close";
    close.style.cssText = "min-width:28px;cursor:pointer;";
    close.onclick = () => { if(window.__twacticsRespackCounterRunning) box.style.display="none"; else box.remove(); };
    header.appendChild(title);header.appendChild(close);box.appendChild(header);
    const body = document.createElement("div");
    body.style.cssText = "padding:12px;";
    const status = document.createElement("div");
    status.style.cssText = "margin-bottom:8px;white-space:normal;overflow-wrap:anywhere;";
    status.setAttribute("role","status");
    status.textContent = "Reading Inventory...";
    const summary = document.createElement("div");
    const table = document.createElement("table");
    table.className = "vis";
    table.style.cssText = "width:100%;margin:8px 0;border-collapse:collapse;";
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:6px;margin-top:10px;";
    const copy = document.createElement("button");
    copy.className = "btn";copy.textContent = "Copy";copy.disabled=true;
    copy.style.cssText = "min-height:36px;min-width:80px;";
    actions.appendChild(copy);
    body.appendChild(status);body.appendChild(summary);body.appendChild(table);body.appendChild(actions);
    box.appendChild(body);document.body.appendChild(box);
    header.addEventListener("mousedown", function(e) {
        if(e.button!==0 || e.target.closest("button")) return;
        const rect=box.getBoundingClientRect(), dx=e.clientX-rect.left, dy=e.clientY-rect.top;
        function move(ev) {
            box.style.right="auto";
            box.style.left=Math.max(0,Math.min(innerWidth-box.offsetWidth,ev.clientX-dx))+"px";
            box.style.top=Math.max(0,Math.min(innerHeight-40,ev.clientY-dy))+"px";
        }
        function end(){document.removeEventListener("mousemove",move);document.removeEventListener("mouseup",end);}
        document.addEventListener("mousemove",move);document.addEventListener("mouseup",end);e.preventDefault();
    });
    let report="";
    copy.onclick=async function(){
        if(!report)return;
        try{
            if(!navigator.clipboard || !navigator.clipboard.writeText)throw new Error("Clipboard unavailable");
            await navigator.clipboard.writeText(report);
            status.textContent="Copied to clipboard.";
        }catch(_){
            const field=document.createElement("textarea");
            field.value=report;field.readOnly=true;
            field.style.cssText="width:100%;height:130px;box-sizing:border-box;font-size:16px;";
            body.appendChild(field);field.focus();field.select();
            try{if(document.execCommand("copy")){field.remove();status.textContent="Copied to clipboard.";return;}}catch(_){}
            status.textContent="Select and copy the report below.";
        }
    };
    const root = document.querySelector("#inventory_container");
    if (!root) { status.textContent="Open your Inventory first, then close and run the script again.";return; }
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
            status.textContent = "Reading Inventory page " + (page + 1) + "...";
            await goTo(page);
            scan(); visited.add(page); discover();
        }
        const sorted = [...totals].sort((a,b)=>a[0]-b[0]);
        const total = sorted.reduce((sum,[pct,count])=>sum+pct*count,0);
        report = ["Total Resource Packages (%): " + total + "%", "", ...sorted.map(([pct,count])=>"Resource Package ("+pct+"%): "+count+"x")].join("\n");
        if(switched) await goTo(originalPage);
        const heading=document.createElement("strong");
        heading.textContent="Total Resource Packages (%): "+total+"%";
        heading.style.cssText="display:block;font-size:16px;margin:4px 0 10px;";
        summary.appendChild(heading);
        for(const [pct,count] of sorted){
            const row=table.insertRow();
            const name=row.insertCell(), amount=row.insertCell();
            name.textContent="Resource Package ("+pct+"%)";
            amount.textContent=count+"x";amount.style.cssText="text-align:right;font-weight:bold;";
        }
        status.textContent="";status.style.display="none";
        copy.addEventListener("click",()=>{status.style.display="block";});
        copy.disabled=false;
    } catch(error) {
        if(switched && currentPage()!==originalPage) {
            try { await goTo(originalPage); } catch(_) {}
        }
        status.textContent = "Error: " + error.message + " No complete total could be verified.";
        status.style.color="#a02020";
    } finally {
        window.__twacticsRespackCounterRunning = false;
    }
})();
