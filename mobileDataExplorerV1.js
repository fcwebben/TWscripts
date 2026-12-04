/* Twactics Mobile Data Explorer v1.0.0 - read-only diagnostics */
(function(){
'use strict';
const ID='twactics-mobile-data-explorer';
document.getElementById(ID)?.remove();
const box=document.createElement('div');box.id=ID;
box.style.cssText='position:fixed;z-index:2147483647;top:8px;left:8px;right:8px;max-width:760px;margin:auto;max-height:calc(100vh - 110px);max-height:calc(100dvh - 110px);overflow:auto;background:#fff8e6;color:#30220f;border:2px solid #a98a4f;border-radius:10px;padding:12px;box-sizing:border-box;font:14px/1.45 system-ui,sans-serif;';
box.innerHTML='<div style="display:flex;align-items:center;justify-content:space-between"><strong>Twactics Mobile Data Explorer v1</strong><button type="button" data-close>Close</button></div><p>Read-only checks of overview data. No transfers or account setting changes.</p><label>Group ID <input data-group inputmode="numeric" style="width:100px;font-size:16px"></label><p><button type="button" data-run>Run checks</button> <button type="button" data-copy>Copy report</button></p><div data-status role="status"></div><pre data-report style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;user-select:text"></pre>';
document.body.appendChild(box);
const q=x=>box.querySelector(x), gd=window.game_data||{}, p=new URLSearchParams(location.search);
q('[data-group]').value=p.get('group')||gd.group_id||'0';
let cancelled=false, running=false, lines=[];
const clean=v=>String(v||'').replace(/\s+/g,' ').trim();
const log=v=>{lines.push(String(v));q('[data-report]').textContent=lines.join('\n');};
const safe=v=>String(v||'').replace(/([?&](?:h|csrf|token|key)=)[^&"'\s]+/gi,'$1[redacted]').slice(0,500);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
function inspect(doc,label){
 const nodes=[...doc.querySelectorAll('.quickedit-vn[data-id]')], ids=new Set(nodes.map(n=>n.dataset.id));
 const links=[...doc.querySelectorAll('a[href*="screen=market"]')];
 const markers=[...doc.querySelectorAll('[id*="merchant"],[class*="merchant"],[id*="trader"],[class*="trader"]')];
 const pairs=[];
 for(const n of nodes){
  let b=n.parentElement;
  while(b&&b!==doc.body){
   if([...b.querySelectorAll('.quickedit-vn[data-id]')].some(x=>x.dataset.id!==n.dataset.id))break;
   const a=[...b.querySelectorAll('a[href*="screen=market"],[id*="merchant"],[class*="merchant"],[id*="trader"],[class*="trader"]')].map(e=>clean(e.textContent)).filter(t=>/^\d[\d.,\s]*\/\s*\d[\d.,\s]*$/.test(t));
   const iron=b.querySelector('.res.iron,.warn.iron,.warn_90.iron');
   const wh=iron?.closest('td')?.nextElementSibling;
   const merchant=wh?.nextElementSibling;
   if(merchant&&/^\d[\d.,\s]*\/\s*\d[\d.,\s]*$/.test(clean(merchant.textContent)))a.push(clean(merchant.textContent));
   if(a.length){pairs.push({id:n.dataset.id,coord:clean(n.textContent).match(/\d{1,3}\|\d{1,3}/)?.[0],values:[...new Set(a)]});break;}
   b=b.parentElement;
  }
 }
 log('Layout: '+(doc.querySelector('.mheader.ressources,.res.mwood,#mobileHeader')?'mobile markers present':'no mobile markers')+' | villages: '+ids.size+' | market links: '+links.length+' | merchant markers: '+markers.length);
 log('Village-scoped merchant pairs: '+pairs.length+' / '+ids.size+' (candidates, not validated)');
 if(pairs.length)log('Pair samples: '+JSON.stringify(pairs.slice(0,6)));
 log('Tables: '+[...doc.querySelectorAll('table')].slice(0,12).map(t=>safe(t.id+' '+t.className+' ['+clean(t.querySelector('tr')?.textContent).slice(0,140)+']')).join('; '));
 log('Merchant marker samples: '+markers.slice(0,8).map(e=>safe(e.tagName+' '+e.id+' '+e.className+' = '+clean(e.textContent).slice(0,80))).join('; '));
 if(nodes.length){const n=nodes[0], tile=n.closest('.overview-container-item,tr')||n.parentElement;log('First village tile: '+safe(tile.outerHTML));}
 const scripts=[...doc.querySelectorAll('script:not([src])')].map(e=>e.textContent||'');
 const terms=['merchant','trader','market','available_merchants','merchant_count','village_data'];
 log('Inline script keyword counts: '+terms.map(k=>k+'='+scripts.filter(t=>t.toLowerCase().includes(k)).length).join(', '));
 const menu=[...doc.querySelectorAll('a[href]')].filter(a=>/screen=market|mode=combined|mode=prod|mode=trader/.test(a.getAttribute('href')||''));
 log('Relevant link examples: '+menu.slice(0,8).map(a=>safe(clean(a.textContent)+' '+a.getAttribute('href'))).join('; '));
 return {ids,pairs};
}
async function run(){
 if(running)return;running=true;cancelled=false;lines=[];q('[data-run]').disabled=true;
 const group=q('[data-group]').value.trim();
 try{
 if(!/^\d+$/.test(group))throw Error('Enter a numeric group ID.');
 const village=String(gd.village?.id||p.get('village')||'');
 const sitter=Number(gd.player?.sitter||0)>0?'&t='+encodeURIComponent(gd.player.id):'';
 const base='/game.php?'+(village?'village='+encodeURIComponent(village)+'&':'')+'screen=overview_villages&group='+encodeURIComponent(group)+'&page=-1'+sitter;
 log('Twactics Mobile Data Explorer v1 | '+new Date().toISOString());
 log('Group '+group+' | viewport '+innerWidth+'x'+innerHeight+' | game_data '+Boolean(window.game_data));
 log('Runtime object keys (names only): '+['game_data','VillageGroups','VillageGroupMenu','Market','TribalWars','MDS'].map(k=>k+': '+Object.keys(window[k]||{}).slice(0,35).join(',')).join('\n'));
 log('game_data.village keys: '+Object.keys(gd.village||{}).join(', '));
 const checks=[['Production baseline',base+'&mode=prod'],['Combined overview',base+'&mode=combined'],['All transports overview',base+'&mode=trader&type=all']];
 if(village)checks.push(['Single village market baseline','/game.php?village='+encodeURIComponent(village)+'&screen=market&mode=send'+sitter],['Market call page (GET only)','/game.php?village='+encodeURIComponent(village)+'&screen=market&mode=call'+sitter]);
 for(const [label,url] of checks){
  if(cancelled)break;
  q('[data-status]').textContent='Checking '+label+'...';log('\n--- '+label+' ---');
  const start=performance.now();
  try{
   const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),15000);
   let response, html;
   try{response=await fetch(url,{credentials:'same-origin',signal:controller.signal,headers:{'X-Requested-With':'XMLHttpRequest','Accept':'text/html, application/json, */*; q=0.01'}});html=await response.text();}finally{clearTimeout(timer);}
   log('HTTP '+response.status+' | '+Math.round(performance.now()-start)+' ms | '+html.length+' chars | final path '+safe(new URL(response.url,location.href).pathname));
   if(!response.ok)continue;
   inspect(new DOMParser().parseFromString(html,'text/html'),label);
  }catch(e){log('Error: '+e.message);}
  await wait(300);
 }
 log('\nDone. Candidate pairs must be checked against actual merchant values before use.');
 }catch(e){log('Error: '+e.message);}
 finally{running=false;q('[data-run]').disabled=false;q('[data-status]').textContent=cancelled?'Stopped':'Complete';}
}
q('[data-close]').onclick=()=>{cancelled=true;box.remove();};
q('[data-run]').onclick=run;
q('[data-copy]').onclick=async()=>{const value=lines.join('\n');try{await navigator.clipboard.writeText(value);q('[data-status]').textContent='Copied';}catch(e){const a=document.createElement('textarea');a.value=value;a.style.cssText='width:100%;height:130px;font-size:16px';box.appendChild(a);a.focus();a.select();a.setSelectionRange(0,value.length);try{if(document.execCommand('copy')){a.remove();q('[data-status]').textContent='Copied';return;}}catch(_){}q('[data-status]').textContent='Copy selected text manually';}};
})();