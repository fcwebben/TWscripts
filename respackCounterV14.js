/*
 * Copyright (c) 2026 Twactics
 * License: MIT
 *
 * Twactics Inventory Overview
 *
 * Reads Resource Packages across all Inventory pages, counts each percentage
 * and calculates the combined percentage. Displays a copyable in-game summary.
 * Groups other inventory items by their displayed names; unknown items remain in Other.
 * Does not activate items or request item details automatically. Diagnostics capture visible detail panels after manual selection, and inspect read-only function definitions for troubleshooting.
 * Navigates to Inventory when necessary. Run again after a full page navigation.
 * This script does not use or consume items or perform resource transfers.
 * Reads loaded Inventory definitions first; DOM pagination is a fallback.
 * Inventory page requests are sequential and spaced at least 210 ms apart.
 */

/*
 * Disclaimer:
 * By uploading a user-generated mod for use with Tribal Wars, the creator grants
 * InnoGames a perpetual, irrevocable, worldwide, royalty-free, non-exclusive
 * license to use, reproduce, distribute, publicly display, modify, and create
 * derivative works of the mod. This license permits InnoGames to incorporate the
 * mod into any aspect of the game and its related services, including promotional
 * and commercial endeavors, without any requirement for compensation or
 * attribution to the uploader. The uploader represents and warrants that they
 * have the legal right to grant this license and that the mod does not infringe
 * upon any third-party rights. German law applies.
 */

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
    const compact = !!document.querySelector("#mobileHeader") || innerWidth <= 760;
    if(compact) box.classList.add("twsr-compact");
    const styleId="twactics-respack-counter-style";
    if(!document.getElementById(styleId)){
        const style=document.createElement("style");style.id=styleId;
        style.textContent="#twactics-respack-counter {\n                position: fixed;\n                top: 72px;\n                right: 28px;\n                width: 400px;\n                max-width: 96vw;\n                max-height: 88vh;\n                z-index: 999999;\n                border: 1px solid #8f6a2f;\n                border-radius: 10px;\n                background: #f7ead0;\n                box-shadow: 0 16px 40px rgba(0,0,0,0.38);\n                color: #2e2112;\n                font-family: Verdana, Arial, sans-serif;\n                font-size: 12px;\n                overflow: hidden;\n            }\n#twactics-respack-counter * { box-sizing: border-box; }\n#twactics-respack-counter .twsr-header {\n                display: flex;\n                justify-content: space-between;\n                align-items: center;\n                padding: 11px 13px;\n                background: linear-gradient(180deg, #d8b776, #bd8f43);\n                border-bottom: 1px solid #8f6a2f;\n                cursor: move;\n            }\n#twactics-respack-counter .twsr-title {\n                display: flex;\n                flex-direction: column;\n                gap: 2px;\n                font-weight: bold;\n                font-size: 15px;\n            }\n#twactics-respack-counter .twsr-subtitle {\n                font-size: 11px;\n                font-weight: normal;\n                opacity: 0.82;\n            }\n#twactics-respack-counter .twsr-close {\n                width: 24px;\n                height: 24px;\n                border: 1px solid #7d510f;\n                background: #fff4d5;\n                color: #2f1b00;\n                border-radius: 5px;\n                cursor: pointer;\n                font-weight: bold;\n            }\n#twactics-respack-counter .twsr-body {\n                padding: 12px;\n                max-height: calc(88vh - 48px);\n                overflow-y: auto;\n            }\n#twactics-respack-counter .twsr-panel,\n            #twactics-respack-counter .twsr-summary-panel {\n                background: #fff7e5;\n                border: 1px solid #d0ad6a;\n                border-radius: 8px;\n                padding: 10px;\n                margin-bottom: 10px;\n            }\n#twactics-respack-counter .twsr-status {\n                padding: 8px;\n                margin: 9px 0;\n                border: 1px solid #d0ad6a;\n                background: #fff7e5;\n                border-radius: 7px;\n                line-height: 1.35;\n            }\n#twactics-respack-counter .twsr-status-success { background: #dff0d8; border-color: #9bc18e; }\n#twactics-respack-counter .twsr-status-warn { background: #fff4d5; }\n#twactics-respack-counter .twsr-status-error { background: #f2dede; border-color: #c99a9a; }\n#twactics-respack-counter .twsr-footer {\n                display: flex;\n                justify-content: flex-end;\n                align-items: center;\n                margin-top: 10px;\n                padding-top: 8px;\n                border-top: 1px solid #d0ad6a;\n                font-size: 11px;\n                opacity: 0.78;\n            }\n#twactics-respack-counter .twsr-table {\n                border-collapse: separate;\n                border-spacing: 0;\n                width: 100%;\n            }\n#twactics-respack-counter .twsr-table th {\n                background: #d4ad69;\n                border-bottom: 1px solid #b99351;\n                border-right: 1px solid #b99351;\n                padding: 7px 6px;\n                text-align: center;\n                position: sticky;\n                top: 0;\n                z-index: 1;\n                white-space: nowrap;\n            }\n#twactics-respack-counter .twsr-table td {\n                border-bottom: 1px solid #e1c999;\n                border-right: 1px solid #ead8b3;\n                padding: 7px 6px;\n                text-align: center;\n                background: #fffaf0;\n                vertical-align: middle;\n            }\n#twactics-respack-counter .twsr-table tr:nth-child(even) td { background: #f4e8cf; }\n#twactics-respack-counter.twsr-compact { top: 8px; left: 5px; right: 5px; width: auto; max-width: none; max-height: calc(100vh - 100px); max-height: calc(100dvh - 100px - env(safe-area-inset-bottom, 0px)); }\n#twactics-respack-counter.twsr-compact .twsr-body { max-height: calc(100vh - 155px); max-height: calc(100dvh - 155px - env(safe-area-inset-bottom, 0px)); overscroll-behavior: contain; }\n#twactics-respack-counter.twsr-compact .twsr-header { cursor: default; }\n#twactics-respack-counter.twsr-compact button { min-height: 40px; }";
        document.head.appendChild(style);
    }
    const header = document.createElement("div");
    header.className="twsr-header";
    const title = document.createElement("span");
    title.className="twsr-title";
    const titleText=document.createElement("span");titleText.textContent="Twactics Inventory Overview";
    const subtitle=document.createElement("span");subtitle.className="twsr-subtitle";subtitle.textContent="Resource packages and inventory items";
    title.appendChild(titleText);title.appendChild(subtitle);
    const close = document.createElement("button");
    close.className = "twsr-close";
    close.textContent = "x";
    close.title = "Close";
    close.type="button";
    close.onclick = () => { if(window.__twacticsRespackCounterRunning) box.style.display="none"; else { if(selectedObserver)selectedObserver.disconnect();clearTimeout(captureTimer);document.removeEventListener("click",captureSelection,true);box.remove(); } };
    header.appendChild(title);header.appendChild(close);box.appendChild(header);
    const body = document.createElement("div");
    body.className="twsr-body";
    const status = document.createElement("div");
    status.className="twsr-status twsr-status-warn";
    status.setAttribute("role","status");
    status.textContent = "Reading Inventory...";
    const summary = document.createElement("div");
    const table = document.createElement("table");
    table.className = "twsr-table";
    table.style.cssText = "width:100%;margin:0;border-collapse:separate;border-spacing:0;table-layout:fixed;";
    const tableWrap=document.createElement("div");
    tableWrap.style.cssText="border:1px solid #b99351;border-radius:6px;overflow:hidden;margin:12px 0 0;background:#fffaf0;";
    tableWrap.appendChild(table);
    const head=table.createTHead(), headRow=head.insertRow();
    for(const [label,width,align] of [["Resource Package","72%","left"],["Quantity","28%","right"]]){
        const th=document.createElement("th");
        th.scope="col";th.textContent=label;
        th.style.cssText="width:"+width+";text-align:"+align+";position:static;padding:8px 9px;font-size:12px;";
        if(align==="right")th.style.borderRight="0";
        headRow.appendChild(th);
    }
    const tableBody=table.createTBody();
    const actions = document.createElement("div");
    actions.style.cssText = "display:flex;justify-content:flex-end;gap:6px;margin-top:10px;";
    const copy = document.createElement("button");
    copy.className = "btn";copy.textContent = "Copy";copy.disabled=true;
    copy.style.cssText = "min-height:36px;min-width:80px;";
    actions.appendChild(copy);
    const panel=document.createElement("div");panel.className="twsr-summary-panel";
    panel.appendChild(summary);panel.appendChild(tableWrap);panel.appendChild(actions);
    const inventoryPanel=document.createElement("div");inventoryPanel.className="twsr-summary-panel";inventoryPanel.hidden=true;
    const inventoryTitle=document.createElement("strong");inventoryTitle.textContent="Inventory Overview";inventoryTitle.style.cssText="display:block;font-size:14px;margin-bottom:10px;";inventoryPanel.appendChild(inventoryTitle);
    const categoryList=document.createElement("div");inventoryPanel.appendChild(categoryList);
    const inventoryActions=document.createElement("div");inventoryActions.style.cssText="display:flex;justify-content:flex-end;margin-top:10px;";
    const copyAll=document.createElement("button");copyAll.type="button";copyAll.className="btn";copyAll.textContent="Copy All";copyAll.disabled=true;copyAll.style.cssText="min-height:36px;min-width:80px;";inventoryActions.appendChild(copyAll);inventoryPanel.appendChild(inventoryActions);
    const exportPanel=document.createElement("details");exportPanel.className="twsr-summary-panel";
    const exportTitle=document.createElement("summary");exportTitle.textContent="Item Catalog / Diagnostics";exportTitle.style.cssText="font-weight:bold;cursor:pointer;";exportPanel.appendChild(exportTitle);
    const exportInfo=document.createElement("p");exportInfo.textContent="Copy all loaded item definitions, descriptions, categories and variants directly from the game. No manual item selection is required.";exportInfo.style.cssText="line-height:1.45;margin:8px 0;";exportPanel.appendChild(exportInfo);
    const exportStatus=document.createElement("div");exportStatus.style.cssText="font-size:11px;margin:8px 0;";exportStatus.textContent="Waiting for inventory scan...";exportPanel.appendChild(exportStatus);
    const exportButton=document.createElement("button");exportButton.type="button";exportButton.className="btn";exportButton.textContent="Copy Full Item Catalog";exportButton.disabled=true;exportButton.style.cssText="min-height:36px;width:100%;";exportPanel.appendChild(exportButton);
    const captureButton=document.createElement("button");captureButton.type="button";captureButton.className="btn";captureButton.textContent="Capture Selected Detail";captureButton.disabled=true;captureButton.style.cssText="min-height:36px;width:100%;margin-top:6px;";exportPanel.appendChild(captureButton);captureButton.hidden=true;
    const detailStatus=document.createElement("div");detailStatus.style.cssText="font-size:11px;line-height:1.4;margin-top:8px;overflow-wrap:anywhere;";exportPanel.appendChild(detailStatus);
    const footer=document.createElement("div");footer.className="twsr-footer";footer.style.justifyContent="space-between";
    const version=document.createElement("span");version.textContent="1.2.0";
    const credit=document.createElement("span");credit.textContent="Created by Twactics (zidrox)";
    footer.appendChild(version);footer.appendChild(credit);
    body.appendChild(status);body.appendChild(panel);body.appendChild(inventoryPanel);body.appendChild(exportPanel);body.appendChild(footer);
    box.appendChild(body);document.body.appendChild(box);
    if(!compact) header.addEventListener("mousedown", function(e) {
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
    let report="", fullReport="";
    const catalog=new Map();
    const detailsById=new Map();
    let pendingDetail=null;
    let selectedObserver=null;
    let lastSelectedId=null, lastSelection=null, captureTimer=null;
    const captureLog=[];
    function logCapture(message){captureLog.push(message);if(captureLog.length>150)captureLog.shift();detailStatus.textContent=message;}
    copy.onclick=()=>copyReport(report);
    copyAll.onclick=()=>copyReport(fullReport);
    async function copyReport(text){
        if(!text)return;
        status.style.display="block";
        try{
            if(!navigator.clipboard || !navigator.clipboard.writeText)throw new Error("Clipboard unavailable");
            await navigator.clipboard.writeText(text);
            status.className="twsr-status twsr-status-success";status.textContent="Copied to clipboard.";
        }catch(_){
            const field=document.createElement("textarea");
            field.value=text;field.readOnly=true;
            field.style.cssText="width:100%;height:130px;box-sizing:border-box;font-size:16px;";
            body.appendChild(field);field.focus();field.select();
            try{if(document.execCommand("copy")){field.remove();status.className="twsr-status twsr-status-success";status.textContent="Copied to clipboard.";return;}}catch(_){}
            status.textContent="Select and copy the report below.";
        }
    };
    const root = document.querySelector("#inventory_container");
    if (!root) { status.textContent="Open your Inventory first, then close and run the script again.";return; }
    window.__twacticsRespackCounterRunning = true;
    const totals = new Map(), seen = new Set(), otherItems = new Map();
    function clean(value){return String(value||"").replace(/\s+/g," ").trim();}
    function itemRecord(el,count,page){
        const img=el.querySelector("img");
        const attributes={};
        for(const attr of el.attributes){
            if(/^data-(?:title|description|duration|effect|bonus|value|type|level|name|rarity|item(?:-id)?)$/i.test(attr.name))attributes[attr.name]=attr.value;
        }
        let icon="";
        if(img){try{icon=new URL(img.getAttribute("src"),location.href).pathname.split("/").pop();}catch(_){}}
        return {id:el.id,title:clean(el.getAttribute("data-title")),count,page:page+1,icon,attributes,visibleText:clean(el.textContent),imageTitle:clean(img&&img.getAttribute("title")),imageAlt:clean(img&&img.getAttribute("alt"))};
    }
    function updateExportStatus(){
        exportStatus.textContent=catalog.size+" unique item variants · "+detailsById.size+" manually inspected";
    }
    function detailPanels(){
        const selectors=[".inventory_detail","#inventory_detail",".inventory_details","#inventory_details",".inventory_item_detail","#inventory_item_detail",".inventory_item_details","#inventory_item_details"];
        const found=[...document.querySelectorAll(selectors.join(","))];
        for(const node of document.querySelectorAll(".detail_head,.detail_descriptions")){
            const parent=node.parentElement;
            if(parent && !found.some(p=>p.contains(node)))found.push(parent);
        }
        return [...new Set(found)].filter(p=>!box.contains(p)&&visible(p));
    }
    function safeMarkup(panel){
        const clone=panel.cloneNode(true);
        clone.querySelectorAll("script,style,form,input,button,select,textarea,iframe,a,[onclick],[onmousedown],[onmouseup]").forEach(node=>{
            if(node.matches("a")){const replacement=document.createElement("span");replacement.textContent=node.textContent;node.replaceWith(replacement);}
            else if(node.matches("[onclick],[onmousedown],[onmouseup]")&&!node.matches("script,style,form,input,button,select,textarea,iframe")){node.removeAttribute("onclick");node.removeAttribute("onmousedown");node.removeAttribute("onmouseup");}
            else node.remove();
        });
        for(const node of [clone,...clone.querySelectorAll("*")]){
            for(const attr of [...node.attributes]){
                if(!/^(?:id|class|title|alt|data-title|data-description|data-duration|data-effect|data-bonus|data-type|data-value)$/i.test(attr.name))node.removeAttribute(attr.name);
            }
        }
        return clone.outerHTML.slice(0,18000);
    }
    function detailSnapshot(panel){
        const head=panel.querySelector(".detail_head")||panel;
        const desc=panel.querySelector(".detail_descriptions,.detail_description,.description");
        return {selector:panel.id?"#"+panel.id:panel.className||panel.tagName,name:clean(head.querySelector(".name,.item_name,.detail_name,h2,h3,h4")?.textContent),line1:clean(head.querySelector(".line1")?.textContent),line2:clean(head.querySelector(".line2")?.textContent),description:clean(desc?.innerText||desc?.textContent),text:clean(panel.innerText||panel.textContent).slice(0,12000),markup:safeMarkup(panel)};
    }
    function snapshots(){return detailPanels().map(detailSnapshot);}
    function selectedTile(){
        if(!lastSelectedId)return null;
        const node=document.getElementById(lastSelectedId);
        return node&&root.contains(node)?node:null;
    }
    function captureSelection(event){
        if(!exportPanel.open||exportButton.disabled)return;
        const el=event.target.closest&&event.target.closest("#inventory_container .inventory_items .item[data-title]");
        if(!el||!catalog.has(el.id))return;
        clearTimeout(captureTimer);
        lastSelectedId=el.id;
        const before=snapshots();
        lastSelection={id:el.id,attributes:[...el.attributes].filter(a=>/^(id|class|data-title|data-item-id|data-type|data-effect|data-duration|title)$/.test(a.name)).map(a=>[a.name,a.value])};
        pendingDetail={id:el.id,before:JSON.stringify(before.map(x=>[x.name,x.line1,x.line2,x.description,x.text])),started:performance.now()};
        captureButton.disabled=false;
        logCapture("Selected "+catalog.get(el.id).title+" ("+el.id+"). Reading details...");
        const attempt=()=>{
            if(!pendingDetail||!exportPanel.open)return;
            captureDetails(false);
            if(pendingDetail&&performance.now()-pendingDetail.started<4000)captureTimer=setTimeout(attempt,200);
            else if(pendingDetail){logCapture("No verified panel change for "+pendingDetail.id+". If the correct item is visible, use Capture Selected Detail.");pendingDetail=null;}
        };
        captureTimer=setTimeout(attempt,150);
    }
    function captureDetails(manual){
        if(!exportPanel.open)return;
        const id=manual?lastSelectedId:pendingDetail?.id;
        const record=catalog.get(id);
        if(!record||!selectedTile())return;
        const panels=snapshots();
        if(!panels.length){if(manual)logCapture("No visible item detail panel found. Select an item and try again.");return;}
        const base=record.title.toLowerCase();
        const matches=panels.filter(p=>{
            const name=p.name.toLowerCase();
            return (name&&(name===base||base.startsWith(name+" (")||name.startsWith(base+" (")))||p.text.toLowerCase().includes(base);
        });
        const current=JSON.stringify(panels.map(x=>[x.name,x.line1,x.line2,x.description,x.text]));
        if(!manual&&(!matches.length||current===pendingDetail.before))return;
        if(manual&&!matches.length){logCapture("Panel title did not match "+record.title+". Captured as unverified diagnostic data.");}
        detailsById.set(id,{verification:manual?(matches.length?"manual-title-match":"manual-unverified"):"automatic-panel-change",panels:matches.length?matches:panels,selection:lastSelection});
        pendingDetail=null;clearTimeout(captureTimer);updateExportStatus();
        logCapture("Captured "+record.title+" ("+id+")"+(manual&&!matches.length?" — unverified":"")+".");
    }
    captureButton.onclick=()=>captureDetails(true);
    function inventoryMethods(){
        try{
            if(typeof Inventory==="undefined")return {available:false};
            const names=Object.getOwnPropertyNames(Inventory);
            const methods={};
            for(const name of names){
                if(!/select|detail|show|load|item|info|display|tooltip/i.test(name)||/use|activate|consume|buy|sell|redeem|purchase/i.test(name))continue;
                const d=Object.getOwnPropertyDescriptor(Inventory,name);
                if(d&&typeof d.value==="function")methods[name]=Function.prototype.toString.call(d.value).slice(0,14000);
            }
            return {available:true,keys:names,methods};
        }catch(error){return {error:String(error.message||error)};}
    }
    function exportLoadedCatalog(){
        if(typeof Inventory==="undefined")throw new Error("Inventory data unavailable");
        const data=Inventory.original_item_data||Inventory.item_data;
        const owned=Inventory.owned_items;
        if(!data||!owned)throw new Error("Inventory data has not loaded");
        function safeValue(value,depth=0){
            if(depth>10)return null;
            if(value===null||typeof value==="boolean"||typeof value==="number")return value;
            if(typeof value==="string")return value.replace(/https?:\/\/[^\s"'<>]+/gi,"[URL omitted]").slice(0,20000);
            if(Array.isArray(value))return value.map(v=>safeValue(v,depth+1));
            if(typeof value==="object"){
                const out={};
                for(const [k,v] of Object.entries(value)){
                    if(/^(?:__proto__|constructor|prototype)$|token|password|session|csrf|cookie|secret|link|url|action|href/i.test(k))continue;
                    if(typeof v!=="function"&&typeof v!=="undefined")out[k]=safeValue(v,depth+1);
                }
                return out;
            }
            return null;
        }
        const variants=[],missing=[];
        for(const [key,entry] of Object.entries(owned)){
            const info=data[key];
            if(!info){missing.push(key);continue;}
            const amount=Number(entry.amount);
            if(!Number.isSafeInteger(amount)||amount<1){missing.push(key);continue;}
            variants.push({key,itemId:info.item_id,instanceId:info.instance_id,name:info.name,count:amount,category:info.category,categoryName:safeValue(Inventory.item_categories?.[info.category]),type:info.type,typeName:safeValue(Inventory.item_types?.[info.type]),tags:safeValue(info.tags),descriptions:safeValue(info.descriptions),metadata:safeValue(info)});
        }
        return {format:"Twactics Loaded Item Catalog v3",variantCount:variants.length,missing,categoryDefinitions:safeValue(Inventory.item_categories),typeDefinitions:safeValue(Inventory.item_types),tagDefinitions:safeValue(Inventory.item_tags),variants};
    }
    exportButton.onclick=()=>{
        try{
            const result=exportLoadedCatalog();
            exportStatus.textContent=result.variantCount+" item variants exported directly from loaded Inventory data"+(result.missing.length?" ("+result.missing.length+" unresolved)":"");
            copyReport(JSON.stringify(result,null,2));
        }catch(error){logCapture("Export failed: "+error.message);}
    };
    const categories=["Offensive Items","Defensive Items","Recruitment Items","Academy & Nobling","Resources & Economy","Village & Special Items","Premium & Account","Paladin & Skill Books","Cosmetics","Relic Items","Event Items","Other Items"];
    function classifyItem(name,category){
        const n=name.toLowerCase();
        if(category===1||/premium account|account manager|premium points/.test(n))return categories[6];
        if(category===7)return categories[8];
        if(category===8)return categories[9];
        if(/skill book|paladin|knight/.test(n))return categories[7];
        if(/noble decree|war chest|academy edict|privilege|flamboyant speech/.test(n))return categories[3];
        if(/war footing|war commander|recruit|training|weapon master|improved saddles|barracks booster|stable booster|workshop booster/.test(n)||category===6&&!/reinforcement/.test(n))return categories[2];
        if(/mounted archer booster|axe booster|light cavalry booster|attack booster|offensive|catapult|ram booster|noble booster/.test(n))return categories[0];
        if(/defen[cs]|sword booster|spear booster|archer booster|heavy cavalry booster|sigil of distress/.test(n))return categories[1];
        if(/war effort|sharpened tools|solid bricks|improved mine carts|raid booster|barbarian raider|good connections|resource production/.test(n))return categories[4];
        if(category===5)return categories[5];
        if(category===3)return categories[10];
        return categories[11];
    }
    function plain(value){return clean(String(value||"").replace(/<br\s*\/?>/gi," | ").replace(/<[^>]*>/g," "));}
    function variantDetails(info){
        const descriptions=(Array.isArray(info.descriptions)?info.descriptions:[]).map(d=>plain(d.text)).filter(Boolean);
        const effect=descriptions.filter(d=>!/^(?:reward )?duration:|^applies to:|^arrival time:/i.test(d));
        const first=effect[0]||"";
        const dur=descriptions.find(d=>/^(?:reward )?duration:/i.test(d));
        const time=dur?.match(/(\d+):(\d{2}):(\d{2})/);
        const hours=time?Number(time[1])+Number(time[2])/60+Number(time[3])/3600:null;
        const pct=[...new Set([...first.matchAll(/[+-]?\d+(?:\.\d+)?%/g)].map(m=>m[0].replace(/^\+/,"")))];
        const arrival=descriptions.find(d=>/^arrival time:/i.test(d));
        let parts=[];
        if(/war footing/i.test(info.name))parts.push("+25% recruitment / -10% production");
        else if(/noble booster/i.test(info.name)){const m=first.match(/loyalty loss by (\d+)/i);if(m)parts.push("+"+m[1]+" loyalty loss");}
        else if(/flag booster/i.test(info.name))parts.push("2x flag effect");
        else if(pct.length)parts.push(pct.join(" / "));
        if(hours!==null)parts.push(Number.isInteger(hours)?hours+"h":time[0]);
        else if(/permanently/i.test(first))parts.push("Permanent");
        if(arrival)parts.push(arrival.replace(/^arrival time:\s*/i,"")+" arrival");
        if(!parts.length&&/current gain:/i.test(effect.join(" ")))parts.push(effect.find(d=>/^current gain:/i.test(d)));
        return {label:parts.join(" · "),descriptions,hours,bonus:pct.length?Number.parseFloat(pct[0]):null};
    }
    function readLoadedInventory(){
        if(typeof Inventory==="undefined")return false;
        const data=Inventory.original_item_data||Inventory.item_data,owned=Inventory.owned_items;
        if(!data||!owned)return false;
        const entries=Object.entries(owned);
        if(!entries.length&&!empty())return false;
        const nextTotals=new Map(),nextItems=new Map();
        for(const [key,entry] of entries){
            const info=data[key],count=Number(entry.amount);
            if(!info||!Number.isSafeInteger(count)||count<1||!info.name)return false;
            const name=clean(info.name);
            const m=name.match(/^Resource package\s*\(\s*(\d+)\s*%\s*\)$/i);
            if(m){const pct=Number(m[1]);nextTotals.set(pct,(nextTotals.get(pct)||0)+count);}
            else {
                const category=classifyItem(name,Number(info.category));
                nextItems.set(key,{category,name,count,variants:[{id:key,count}],...variantDetails(info)});
            }
        }
        totals.clear();otherItems.clear();
        for(const [k,v] of nextTotals)totals.set(k,v);
        for(const [k,v] of nextItems)otherItems.set(k,v);
        return true;
    }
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
    const MIN_PAGE_INTERVAL_MS = 210;
    let lastPageRequestAt = performance.now();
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
        const remaining = MIN_PAGE_INTERVAL_MS - (performance.now() - lastPageRequestAt);
        if (remaining > 0) await sleep(Math.ceil(remaining));
        const before = signature();
        lastPageRequestAt = performance.now();
        Inventory.showPage(page, true);
        for(let i=0;i<100;i++){
            if(currentPage() === page && !loading() && ((items().length && signature() !== before) || empty())) return;
            await sleep(100);
        }
        throw new Error("Could not verify inventory page " + (page + 1) + ".");
    }
    function scan() {
        for(const el of items()){
            const name=el.getAttribute("data-title").trim().replace(/\s+/g," ");
            const m=name.match(/^Resource package\s*\(\s*(\d+)\s*%\s*\)$/i);
            const key=el.id;
            if(!key)throw new Error("Inventory item is missing its ID: "+name);
            if(seen.has(key))continue;
            const raw=el.querySelector(".count");
            const count=raw?Number(raw.textContent.replace(/[\s.,]/g,"")):1;
            if(!Number.isSafeInteger(count)||count<1)throw new Error("Invalid item count: "+name);
            catalog.set(key,itemRecord(el,count,currentPage()));
            if(m){
                const pct=Number(m[1]);
                if(!Number.isSafeInteger(pct)||pct<1)throw new Error("Invalid package percentage: "+name);
                totals.set(pct,(totals.get(pct)||0)+count);
            }else{
                const category=classifyItem(name);
                const itemKey=category+"|"+key;
                if(!otherItems.has(itemKey))otherItems.set(itemKey,{category,name,count:0,variants:[]});
                const item=otherItems.get(itemKey);
                item.count+=count;item.variants.push({id:key,count});
            }
            seen.add(key);
        }
    }

    function renderInventoryOverview(){
        const lines=[];
        for(const category of categories){
            const entries=[...otherItems.values()].filter(item=>item.category===category).sort((a,b)=>a.name.localeCompare(b.name)||(a.bonus??0)-(b.bonus??0)||(a.hours??0)-(b.hours??0));
            if(!entries.length)continue;
            const count=entries.reduce((sum,item)=>sum+item.count,0);
            const details=document.createElement("details");
            details.style.cssText="border:1px solid #d0ad6a;border-radius:6px;overflow:hidden;margin-bottom:7px;background:#fffaf0;";
            const title=document.createElement("summary");title.style.cssText="padding:10px 9px;background:#f0dfb8;cursor:pointer;font-weight:bold;line-height:1.4;";
            const badge=document.createElement("span");badge.style.cssText="float:right;font-weight:bold;color:#60421e;";
            badge.textContent=count+"x";title.textContent=category+" ";title.appendChild(badge);details.appendChild(title);
            lines.push("",category+" ("+count+"x)");
            const groups=new Map();
            for(const item of entries){if(!groups.has(item.name))groups.set(item.name,[]);groups.get(item.name).push(item);}
            for(const [name,variants] of groups){
                const row=document.createElement("div");row.style.cssText="display:flex;justify-content:space-between;gap:8px;padding:8px 9px;background:#f4e8cf;border-top:1px solid #d0ad6a;font-weight:bold;";
                const label=document.createElement("span");label.textContent=name;
                const amount=document.createElement("span");amount.textContent=variants.reduce((sum,v)=>sum+v.count,0)+"x";row.append(label,amount);details.appendChild(row);
                for(const v of variants){
                    const sub=document.createElement("div");sub.style.cssText="display:flex;justify-content:space-between;gap:8px;padding:7px 9px 7px 18px;border-top:1px solid #ead8b3;font-size:12px;";
                    const label=document.createElement("span");label.textContent=v.label||(!v.descriptions?.length?"Variant "+v.variants[0].id:(v.descriptions[0]||"Details available"));label.title=(v.descriptions||[]).join("\n");
                    const amount=document.createElement("strong");amount.textContent=v.count+"x";amount.style.whiteSpace="nowrap";sub.append(label,amount);details.appendChild(sub);
                    lines.push(name+(v.label?" ("+v.label+")":!v.descriptions?.length?" ["+v.variants[0].id+"]":"")+": "+v.count+"x");
                }
            }
            categoryList.appendChild(details);
        }
        if(!lines.length){const empty=document.createElement("div");empty.textContent="No other inventory items.";categoryList.appendChild(empty);}
        fullReport=report+lines.join("\n");inventoryPanel.hidden=false;copyAll.disabled=false;
    }
    try {
        await waitReady();
        const loaded=readLoadedInventory();
        if(!loaded){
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
        }
        const sorted = [...totals].sort((a,b)=>a[0]-b[0]);
        const total = sorted.reduce((sum,[pct,count])=>sum+pct*count,0);
        report = ["Total Resource Packages: " + total + "%", "", ...sorted.map(([pct,count])=>"Resource Package ("+pct+"%): "+count+"x")].join("\n");
        if(switched) await goTo(originalPage);
        const heading=document.createElement("div");
        const label=document.createElement("span");label.textContent="Total Resource Packages: ";
        const value=document.createElement("strong");value.textContent=total+"%";
        heading.appendChild(label);heading.appendChild(value);
        heading.style.cssText="display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;text-align:center;padding:15px 10px 14px;border:1px solid #c8a765;border-radius:6px;background:linear-gradient(180deg,#fffaf0 0%,#f0dfb8 100%);box-shadow:inset 0 1px 0 #fff;line-height:1.3;";
        label.style.cssText="font-size:12px;font-weight:normal;color:#60421e;";
        value.style.cssText="font-size:30px;font-weight:bold;white-space:nowrap;color:#3d290f;font-variant-numeric:tabular-nums;line-height:1.15;";
        summary.appendChild(heading);
        for(const [pct,count] of sorted){
            const row=tableBody.insertRow();
            const name=row.insertCell(), amount=row.insertCell();
            name.textContent="Resource Package ("+pct+"%)";name.style.cssText="text-align:left;padding:8px 9px;font-size:12px;";
            amount.textContent=count+"x";amount.style.cssText="text-align:right;font-weight:bold;padding:8px 9px;font-size:12px;border-right:0;";
        }
        if(tableBody.rows.length){for(const cell of tableBody.rows[tableBody.rows.length-1].cells)cell.style.borderBottom="0";}
        else{const cell=tableBody.insertRow().insertCell();cell.colSpan=2;cell.textContent="No resource packages";cell.style.border="0";}
        status.textContent="";status.style.display="none";
        copy.addEventListener("click",()=>{status.style.display="block";});
        copy.disabled=false;
        renderInventoryOverview();
        updateExportStatus();exportButton.disabled=false;
        exportStatus.textContent="Ready to export all loaded item definitions."
    } catch(error) {
        if(switched && currentPage()!==originalPage) {
            try { await goTo(originalPage); } catch(_) {}
        }
        status.textContent = "Error: " + error.message + " No complete total could be verified.";
        status.className="twsr-status twsr-status-error";
    } finally {
        window.__twacticsRespackCounterRunning = false;
    }
})();
