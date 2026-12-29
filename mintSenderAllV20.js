/*
 * Copyright (c) 2026 Twactics
 * License: MIT
 *
 * Twactics Smart Mint Resource Sender
 *
 * Creates manual resource transfer plans toward one final target village, or
 * toward multiple saved mint villages mapped to separate Tribal Wars village groups.
 *
 * This script:
 * - Reads production overview data for the current group in single-target mode
 * - Supports a saved multi-mint mode where each configured village group routes to its own mint village
 * - Reads wood, clay, iron, warehouse capacity and available merchants
 * - Resolves one user-entered final target coordinate
 * - Sends villages inside the configured direct radius straight to that target
 * - Uses distance, warehouse fullness, merchant availability and receiver balance to choose direct sends or relays
 * - Supports a saved direct-only mode that disables relays and uses an optional per-group max distance (0 = unlimited)
 * - Requires every relay village to be closer to the final target than its origin
 * - Uses the configured field radius as the maximum relay-hop distance
 * - Determines warehouse fullness from the fullest individual resource, not an average
 * - Uses the 28,000 / 30,000 / 25,000 wood/clay/iron proportional ratio for direct sends
 * - Reads existing incoming market transports and includes them in projected relay warehouse calculations
 * - Simulates planned relay incoming resources before choosing later relay destinations
 * - Existing incoming resources are never treated as available outbound stock before they arrive
 * - Uses one shared network limiter for all script-started GET/POST traffic
 * - Groups planned transfers by destination and uses one manual market request per target village
 * - On insufficient-resource errors, refreshes only affected request origins and safely adjusts the existing unsent plan
 * - Skips any planned transfer below 900 total resources so every send uses at least one meaningful merchant load
 * - Optional Respacks Optimizer with per-warehouse pack percentage, per-resource relay priorities,
 *   internal two-percentage-point warehouse reserve, safe relay receiver limits,
 *   strict 28:30:25 direct-to-mint shipments, and a projected no-waste pack-readiness summary
 * - Supports TribalWars.scriptData settings input when enabled in the Script Library
 *
 * Routing overview:
 * - With relays disabled, every eligible village in the selected source group requests directly to its mint village
 * - Direct-only Max distance is measured from each origin to its assigned mint village; 0 means unlimited
 * - Villages inside the direct radius send straight to the configured mint village
 * - Villages farther away first try to move resources through a useful village closer to the mint
 * - High/full origins favor relay receivers with warehouse room, with available merchants preferred
 * - Resource-imbalanced receivers can be used when they have useful room for the origin's fullest resources
 * - A relay receiver must stay below the configured safe warehouse ceiling
 * - If no useful relay is available, the remaining resources may be requested directly to the mint village
 *
 * Important warehouse rule:
 *   WH% = max(wood, clay, iron) / warehouse capacity.
 *   Example: 30k wood, 20k clay, 350k iron in a 400k warehouse = 87.5% WH.
 *
 * Direct-send ratio:
 *   Wood  = 28,000 / 83,000
 *   Clay  = 30,000 / 83,000
 *   Iron  = 25,000 / 83,000
 *   If one resource cannot support its share, all three are scaled down together
 *   so the direct shipment keeps the same ratio.
 *
 * This script does NOT:
 * - Send attacks, support, or troops
 * - Automatically request every planned target
 * - Auto-click game actions
 * - Use external servers or external files
 * - Treat planned relay incoming resources as instantly available for another outgoing hop
 *
 * Expected TribalWars.scriptData format:
 * {
 *   "settings": {
 *     "targetCoord": "454|598",
 *     "directRadius": 10,
 *     "keepWhPct": 0,
 *     "triggerPct": 70,
 *     "imbalanceGapPct": 15,
 *     "safeCeilingPct": 90,
 *     "respacksOptimizer": false,
 *     "respackPct": 30,
 *     "relayEnabled": true,
 *     "maxDistance": 0,
 *     "multiMintEnabled": false,
 *     "multiMintCount": 2,
 *     "multiMintMappings": [
 *       { "groupId": "123", "groupName": "North", "targetCoord": "454|598" },
 *       { "groupId": "456", "groupName": "South", "targetCoord": "460|620" }
 *     ]
 *   }
 * }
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

(async function twacticsSmartResourceSender() {
    'use strict';

    const SCRIPT_NAME = 'Twactics Smart Mint Resource Sender';
    const SCRIPT_VERSION = '2.0.3';
    const SCRIPT_ID = 'twactics-smart-resource-sender';
    const STYLE_ID = 'twactics-smart-resource-sender-style';
    const DATA_VERSION = 5;
    const SETTINGS_STORAGE_KEY = 'twacticsSmartResourceSenderSettings';
    const LEGACY_STORAGE_KEY = 'smartTargetResourceRouter.settings.v2';
    const RESOURCE_KEYS = ['wood', 'stone', 'iron'];
    const RESPACK_SAFETY_BUFFER_PP = 2; // Internal only; never changes the selected pack percentage.
    const MERCHANT_CAPACITY = 1000;
    const MIN_TRANSFER_TOTAL = 900;
    const MERCHANT_MINUTES_PER_FIELD = 6;
    const WORLD_CONFIG_CACHE_MS = 60 * 60 * 1000;
    const WORLD_CONFIG_STORAGE_KEY = 'twacticsSmartMintResourceSenderWorldConfig';

    // Script Library review requirement: keep script-started traffic below 5 requests/second.
    const NETWORK_MIN_INTERVAL_MS = 210;
    let networkRequestChain = Promise.resolve();
    let lastNetworkRequestStartedAt = 0;

    // Same direct-send ratio and proportional scaling logic as the referenced sender.
    const DIRECT_RATIO = {
        wood: 28000 / 83000,
        stone: 30000 / 83000,
        iron: 25000 / 83000
    };

    const MID_BAND_MAX = 18;
    const FAR_BAND_MAX = 24;
    const SIDE_DIRECT_FLOOR = 0.50;

    const DEFAULTS = {
        targetCoord: '',
        directRadius: 10,
        keepWhPct: 0,
        triggerPct: 70,
        imbalanceGapPct: 15,
        safeCeilingPct: 90,
        respacksOptimizer: false,
        respackPct: 30,
        relayEnabled: true,
        maxDistance: 0,
        multiMintEnabled: false,
        multiMintCount: 2,
        multiMintMappings: []
    };

    let villages = [];
    let plan = [];
    let resolvedTarget = null;
    let multiMintTargets = [];
    let multiMintVillageSets = new Map();
    let villageGroups = [];
    const groupNamePriorities = new Map();
    let planRequestTotal = 0;
    const completedRequestKeys = new Set();
    let multiMintOverlapSkips = [];
    let existingIncomingByCoord = new Map();
    let sendLocked = false;
    let enterKeyHeld = false;
    let worldSpeed = 1;
    let planCreatedAtServerMs = 0;
    let planSettingsSignature = null;
    let planDirtyDuringSend = false;
    let settings;

    try {
        settings = loadSettings();
    } catch (error) {
        settings = { ...DEFAULTS };
    }

    function getWorldKey(name) {
        const world = typeof game_data !== 'undefined' && game_data.world ? game_data.world : 'world';
        return world + ':' + name;
    }

    function getCurrentVillageCoord() {
        if (typeof game_data === 'undefined' || !game_data.village) return '';

        const direct = parseCoord(game_data.village.coord || '');
        if (direct) return direct.coord;

        const x = Number(game_data.village.x);
        const y = Number(game_data.village.y);
        if (Number.isFinite(x) && Number.isFinite(y)) return x + '|' + y;

        return '';
    }

    function getScriptDataObject() {
        if (typeof TribalWars === 'undefined' || TribalWars.scriptData === undefined || TribalWars.scriptData === null) {
            return null;
        }

        if (typeof TribalWars.scriptData === 'string') {
            try {
                return JSON.parse(TribalWars.scriptData);
            } catch (error) {
                return null;
            }
        }

        return typeof TribalWars.scriptData === 'object' ? TribalWars.scriptData : null;
    }

    function loadSettings() {
        let localSettings = null;

        try {
            const raw = localStorage.getItem(getWorldKey(SETTINGS_STORAGE_KEY));
            if (raw) {
                const parsed = JSON.parse(raw);
                localSettings = parsed && parsed.settings ? parsed.settings : parsed;
            }
        } catch (error) {
        }

        // Preserve settings from the earlier prototype if the new key has not been used yet.
        if (!localSettings) {
            try {
                const legacyRaw = localStorage.getItem(LEGACY_STORAGE_KEY);
                if (legacyRaw) localSettings = JSON.parse(legacyRaw);
            } catch (_) {}
        }

        const scriptData = getScriptDataObject();
        const scriptSettings = scriptData && scriptData.settings ? scriptData.settings : null;

        const merged = sanitizeSettings(Object.assign({}, DEFAULTS, localSettings || {}, scriptSettings || {}));
        const currentVillageCoord = getCurrentVillageCoord();

        // Normal single-target mode always starts from the village currently open.
        // Multi-mint mappings are persistent and must not be replaced by the current village.
        if (!merged.multiMintEnabled && currentVillageCoord) merged.targetCoord = currentVillageCoord;

        return merged;
    }

    function saveSettings(value) {
        const normalized = sanitizeSettings(value || DEFAULTS);
        const data = { version: DATA_VERSION, settings: normalized };

        try {
            localStorage.setItem(getWorldKey(SETTINGS_STORAGE_KEY), JSON.stringify(data));
        } catch (error) {
        }

        if (typeof TribalWars !== 'undefined') {
            const existing = getScriptDataObject() || {};
            TribalWars.scriptData = Object.assign({}, existing, data);
        }

        return normalized;
    }

    function wait(ms) {
        return new Promise(resolve => window.setTimeout(resolve, Math.max(0, ms || 0)));
    }

    function getServerNowMs() {
        if (typeof Timing !== 'undefined' && typeof Timing.getCurrentServerTime === 'function') {
            const value = Number(Timing.getCurrentServerTime());
            if (Number.isFinite(value) && value > 0) return value;
        }
        return Date.now();
    }

    function getVisibleServerClockSeconds() {
        const text = String(document.querySelector('#serverTime')?.textContent || '').trim();
        const match = text.match(/(\d{1,2}):(\d{2}):(\d{2})/);
        if (match) {
            return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        }

        const now = new Date();
        return now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
    }

    function formatServerClock(targetMs) {
        const nowMs = getServerNowMs();
        const serverSecondsNow = getVisibleServerClockSeconds();
        let seconds = serverSecondsNow + (Number(targetMs) - nowMs) / 1000;
        let dayOffset = Math.floor(seconds / 86400);

        seconds %= 86400;
        if (seconds < 0) {
            seconds += 86400;
            dayOffset -= 1;
        }

        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const time = String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');

        return dayOffset > 0 ? '+' + dayOffset + 'd ' + time : time;
    }

    async function ensureWorldSpeed() {
        const cacheKey = getWorldKey(WORLD_CONFIG_STORAGE_KEY);

        try {
            const raw = localStorage.getItem(cacheKey);
            if (raw) {
                const cached = JSON.parse(raw);
                const cachedSpeed = Number(cached?.speed);
                const cachedAt = Number(cached?.cachedAt);

                if (
                    Number.isFinite(cachedSpeed) &&
                    cachedSpeed > 0 &&
                    Number.isFinite(cachedAt) &&
                    Date.now() - cachedAt < WORLD_CONFIG_CACHE_MS
                ) {
                    worldSpeed = cachedSpeed;
                    return worldSpeed;
                }
            }
        } catch (_) {}

        try {
            const xmlText = await fetchText('/interface.php?func=get_config', 'World config');
            const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
            const parsed = Number(doc.querySelector('config > speed, speed')?.textContent);

            if (Number.isFinite(parsed) && parsed > 0) {
                worldSpeed = parsed;
                try {
                    localStorage.setItem(cacheKey, JSON.stringify({
                        speed: parsed,
                        cachedAt: Date.now()
                    }));
                } catch (_) {}
                return worldSpeed;
            }
        } catch (_) {}

        worldSpeed = 1;
        return worldSpeed;
    }

    function estimateRelayTravelMs(transfer) {
        const fields = Math.max(0, Number(transfer?.legDistance) || 0);
        const speed = Math.max(0.01, Number(worldSpeed) || 1);
        return fields * MERCHANT_MINUTES_PER_FIELD * 60 * 1000 / speed;
    }

    const pendingMarketReads = new Set();
    function runRateLimitedNetworkRequest(task, label, overlapMarketRead = false) {
        const execute = async function () {
            const elapsed = Date.now() - lastNetworkRequestStartedAt;
            const remaining = Math.max(0, NETWORK_MIN_INTERVAL_MS - elapsed);
            if (remaining > 0) await wait(remaining);

            lastNetworkRequestStartedAt = Date.now();
            return task();
        };

        if (overlapMarketRead) {
            let result;
            const start = async () => {
                const remaining = Math.max(0, NETWORK_MIN_INTERVAL_MS - (Date.now() - lastNetworkRequestStartedAt));
                if (remaining > 0) await wait(remaining);
                lastNetworkRequestStartedAt = Date.now();
                result = Promise.resolve().then(task);
                pendingMarketReads.add(result);
                result.then(()=>pendingMarketReads.delete(result),()=>pendingMarketReads.delete(result));
            };
            const started = networkRequestChain.then(start,start);
            networkRequestChain = started.catch(()=>{});
            return started.then(()=>result);
        }
        const serial = async () => {
            await Promise.allSettled([...pendingMarketReads]);
            return execute();
        };
        const scheduled = networkRequestChain.then(serial, serial);
        networkRequestChain = scheduled.catch(function () {});
        return scheduled;
    }

    const platformDiagnostics = { production: 'Not loaded', incoming: 'Not loaded', network: 'Not tested', groups: new Map(), planning: [] };
    function compactUi() {
        return !!document.querySelector('#mobileHeader') || window.innerWidth <= 760;
    }
    function updateDiagnostics() {
        const node = document.querySelector('#twsr-platform-diagnostics');
        if (node) node.textContent = [
            'Layout: ' + (compactUi() ? 'Compact / mobile' : 'Desktop'),
            'game_data: ' + (typeof game_data !== 'undefined'),
            'TribalWars.post: ' + (typeof TribalWars !== 'undefined' && typeof TribalWars.post === 'function'),
            'DOMParser: ' + (typeof DOMParser !== 'undefined'),
            'Network: ' + platformDiagnostics.network,
            'Production: ' + platformDiagnostics.production,
            'Incoming: ' + platformDiagnostics.incoming,
            platformDiagnostics.groupDiscovery || 'Groups: not loaded',
            platformDiagnostics.marketPerformance || 'Market fallback: not run',
            platformDiagnostics.externalPerformance || 'External Send timing: not run',
            ...platformDiagnostics.groups.values(),
            ...platformDiagnostics.planning
        ].join('\n');
    }
    async function fetchText(url, label, overlapMarketRead = false) {
        const tag = label || ('GET ' + url);
        try {
            if (typeof fetch !== 'function') throw new Error('fetch unavailable');
            const result = await runRateLimitedNetworkRequest(async function () {
                const response = await fetch(url, {
                    method: 'GET', credentials: 'same-origin',
                    headers: {'X-Requested-With':'XMLHttpRequest','Accept':'text/html, application/json, */*; q=0.01'}
                });
                if (!response.ok) throw new Error('HTTP ' + response.status);
                return response.text();
            }, tag, overlapMarketRead);
            platformDiagnostics.network = 'fetch OK'; updateDiagnostics();
            return result;
        } catch (error) {
            if (typeof window.jQuery === 'undefined' || typeof window.jQuery.ajax !== 'function') {
                platformDiagnostics.network = String(error.message || error); updateDiagnostics(); throw error;
            }
            const result = await runRateLimitedNetworkRequest(() => new Promise((resolve,reject) => {
                window.jQuery.ajax({url,method:'GET',dataType:'text',timeout:15000})
                    .done(resolve).fail((xhr,status) => reject(new Error('GET failed: ' + status + ' / ' + xhr.status)));
            }), tag + ' (jQuery fallback)', overlapMarketRead);
            platformDiagnostics.network = 'jQuery GET OK'; updateDiagnostics();
            return result;
        }
    }

    function getCsrfToken() {
        if (typeof window.csrf_token !== 'undefined' && window.csrf_token) return window.csrf_token;
        if (typeof game_data !== 'undefined' && game_data.csrf) return game_data.csrf;

        const input = document.querySelector('input[name="h"]');
        return input ? input.value : '';
    }

    function responseHasError(response) {
        if (!response) return false;
        return Boolean(response.error || response.errors || response.warning || response.warnings);
    }

    function getResponseMessage(response, fallback) {
        if (!response) return fallback;
        return response.success || response.message || response.error || response.warning || fallback;
    }

    function collectErrorText(value, depth = 0, seen = new Set()) {
        if (value === undefined || value === null || depth > 5) return [];
        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            return [String(value)];
        }

        if (typeof value !== 'object') return [];
        if (seen.has(value)) return [];
        seen.add(value);

        const texts = [];

        if (value instanceof Error && value.message) {
            texts.push(String(value.message));
        }

        const priorityKeys = [
            'message',
            'error',
            'errors',
            'warning',
            'warnings',
            'responseJSON',
            'responseText',
            'statusText',
            'detail',
            'details'
        ];

        for (const key of priorityKeys) {
            if (!(key in value)) continue;
            const nested = value[key];

            if (key === 'responseText' && typeof nested === 'string') {
                texts.push(nested);

                try {
                    const parsed = JSON.parse(nested);
                    texts.push(...collectErrorText(parsed, depth + 1, seen));
                } catch (_) {}
                continue;
            }

            texts.push(...collectErrorText(nested, depth + 1, seen));
        }

        if (Array.isArray(value)) {
            value.forEach(item => {
                texts.push(...collectErrorText(item, depth + 1, seen));
            });
        }

        return texts;
    }

    function isResourceAvailabilityError(error) {
        const texts = collectErrorText(error);
        const directMessage = getResponseMessage(error, error?.message || '');
        if (directMessage !== undefined && directMessage !== null) {
            texts.push(String(directMessage));
        }

        const message = cleanText(texts.join(' ')).toLowerCase();
        if (!message) return false;

        return (
            /not[\s_-]*enough[\s\S]{0,120}(resource|wood|clay|stone|iron|merchant|trader|transport)/i.test(message) ||
            /(resource|wood|clay|stone|iron|merchant|trader|transport)[\s\S]{0,120}not[\s_-]*enough/i.test(message) ||
            /insufficient[\s\S]{0,120}(resource|wood|clay|stone|iron|merchant|trader|transport)/i.test(message) ||
            /(resource|wood|clay|stone|iron|merchant|trader|transport)[\s\S]{0,120}insufficient/i.test(message) ||
            /do not have enough[\s\S]{0,120}(resource|wood|clay|stone|iron|merchant|trader|transport)/i.test(message) ||
            /don't have enough[\s\S]{0,120}(resource|wood|clay|stone|iron|merchant|trader|transport)/i.test(message)
        );
    }

    function postMarketRequest(targetId, payload, action = 'call') {
        const options = {
            village: targetId,
            ajaxaction: action
        };

        const csrf = getCsrfToken();
        if (csrf) options.h = csrf;

        return runRateLimitedNetworkRequest(function () {
            return new Promise((resolve, reject) => {
                let settled = false;

                const finishResolve = value => {
                    if (settled) return;
                    settled = true;
                    window.clearTimeout(timeoutId);
                    resolve(value);
                };

                const finishReject = error => {
                    if (settled) return;
                    settled = true;
                    window.clearTimeout(timeoutId);
                    reject(error);
                };

                // Never leave the UI permanently locked if Tribal Wars fails to
                // invoke either callback. The user can safely refresh the plan
                // before retrying after a timeout.
                const timeoutId = window.setTimeout(() => {
                    finishReject(new Error('Market request timed out after 15 seconds.'));
                }, 15000);

                try {
                    TribalWars.post(
                        'market',
                        options,
                        payload,
                        response => {
                            if (responseHasError(response)) {
                                finishReject(response);
                                return;
                            }
                            finishResolve(response);
                        },
                        error => finishReject(error)
                    );
                } catch (error) {
                    finishReject(error);
                }
            });
        }, 'POST market call');
    }

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function parseNumber(value) {
        if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
        const digits = String(value ?? '').replace(/[^0-9]/g, '');
        return digits ? Number(digits) : 0;
    }

    function fmt(value) {
        return Math.floor(Number(value) || 0).toLocaleString('en-US');
    }

    function pct(value) {
        return `${(Number(value) * 100).toFixed(1)}%`;
    }

    function escapeHtml(value) {
        const div = document.createElement('div');
        div.textContent = String(value ?? '');
        return div.innerHTML;
    }

    function parseCoord(coord) {
        const match = String(coord || '').match(/(\d+)\|(\d+)/);
        if (!match) return null;
        return { coord: `${match[1]}|${match[2]}`, x: Number(match[1]), y: Number(match[2]) };
    }

    function distance(a, b) {
        return Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y));
    }

    function maxFill(village) {
        const wh = Math.max(1, Number(village.warehouse) || 1);
        return Math.max(village.wood / wh, village.stone / wh, village.iron / wh);
    }

    function projectedValue(village, key) {
        return Number(village[`projected_${key}`] ?? village[key] ?? 0);
    }

    function maxProjectedFill(village) {
        const wh = Math.max(1, Number(village.warehouse) || 1);
        return Math.max(...RESOURCE_KEYS.map(key => projectedValue(village, key) / wh));
    }

    function projectedImbalance(village) {
        const wh = Math.max(1, Number(village.warehouse) || 1);
        const ratios = RESOURCE_KEYS.map(key => projectedValue(village, key) / wh);
        return Math.max(...ratios) - Math.min(...ratios);
    }

    function totalResources(amount) {
        return RESOURCE_KEYS.reduce((sum, key) => sum + Math.max(0, Number(amount[key]) || 0), 0);
    }

    function getCurrentGroupId() {
        const currentParams = new URLSearchParams(location.search);
        const group = currentParams.get('group');
        if (group !== null && group !== '') return String(group);
        if (game_data?.group_id !== undefined && game_data?.group_id !== null && game_data.group_id !== '') {
            return String(game_data.group_id);
        }
        return '';
    }

    function buildOverviewUrl(groupId) {
        const sitter = Number(game_data?.player?.sitter || 0) > 0;
        const sitterPart = sitter ? `t=${encodeURIComponent(game_data.player.id)}&` : '';
        const selectedGroup = groupId === undefined || groupId === null ? getCurrentGroupId() : String(groupId);
        const groupPart = selectedGroup !== '' ? `&group=${encodeURIComponent(selectedGroup)}` : '';
        return `game.php?${sitterPart}screen=overview_villages&mode=prod&page=-1${groupPart}`;
    }

    function mergeVillageGroupsFromDocument(doc, source = 'page') {
        const found = new Map(villageGroups.map(group => [String(group.id), group]));
        const nativeOrder = new Map();
        const candidates = new Map();
        const sourceRank = source === 'management' ? 100 : source === 'overview' ? 50 : 0;

        function addGroup(id, name, element, quality = 0) {
            if (id === undefined || id === null || !/^\d+$/.test(String(id))) return;
            const key = String(id);
            const cleanName = String(name || '').replace(/\s+/g, ' ').trim().replace(/^\[|\]$/g,'');
            if (element && cleanName && !nativeOrder.has(key)) nativeOrder.set(key,element);
            if (!found.has(key)) found.set(key, {id:key, name:key === '0' ? 'All villages' : ('Group ' + key)});
            if (key === '0' || !cleanName || /^(?:Current group|Group\s+\d+|edit|rename|delete|remove|manage groups|groups|overview|production)$/i.test(cleanName)) return;
            const rank = (quality >= 25 ? sourceRank : 0) + quality;
            const prev = candidates.get(key);
            // Prefer a real native option/label to generic navigation links within this page.
            if (!prev || rank > prev.rank) candidates.set(key, {name:cleanName, rank});
        }

        const currentGroupId = getCurrentGroupId();
        if (currentGroupId) addGroup(currentGroupId, 'Current group');

        const scope = doc || document;

        scope.querySelectorAll('select').forEach(select => {
            const marker = ((select.name || '') + ' ' + (select.id || '') + ' ' + (select.className || '')).toLowerCase();
            if (!marker.includes('group') || select.closest('#'+SCRIPT_ID)) return;

            select.querySelectorAll('option').forEach(option => {
                const value = String(option.value || '');
                const id = /^\d+$/.test(value) ? value : value.match(/[?&]group(?:_id)?=(\d+)(?!\d)/i)?.[1];
                if (id !== undefined) addGroup(id, option.textContent, option, 40);
            });
        });

        scope.querySelectorAll('a[href*="group="], a[href*="group_id="]').forEach(link => {
            if(link.closest('#'+SCRIPT_ID) || !cleanText(link.textContent)) return;
            try {
                const url = new URL(link.getAttribute('href'), location.origin);
                const id = url.searchParams.get('group') ?? url.searchParams.get('group_id');
                const inGroupMenu = !!link.closest('[id*="group" i], [class*="group" i]');
                if (id !== null && /^\d+$/.test(id) && (inGroupMenu || url.searchParams.get('screen') === 'overview_villages' || source === 'management')) {
                    addGroup(id, link.textContent, link, inGroupMenu ? 25 : 10);
                }
            } catch (_) {}
        });

        // Mobile group navigation can use data attributes, JS handlers or URL-valued options.
        const groupRoots = [...scope.querySelectorAll('[id*="group"], [class*="group"], [id*="Group"], [class*="Group"]')]
            .filter(e=>/group/i.test(String(e.id)+' '+String(e.className)) && !e.closest('#'+SCRIPT_ID));
        const groupNodes = new Set();
        for (const root of groupRoots) {
            groupNodes.add(root);
            root.querySelectorAll('a, option, button, [data-group-id], [data-group_id], [data-group], [onclick]').forEach(e=>groupNodes.add(e));
        }
        scope.querySelectorAll('[data-group-id], [data-group_id], [data-group]').forEach(e=>{if(!e.closest('#'+SCRIPT_ID))groupNodes.add(e);});
        for (const el of groupNodes) {
            const name=cleanText(el.textContent);
            if(!name || name.length>150 || el.querySelector('select, ul, table, a, option, button')) continue;
            const attrs=['data-group-id','data-group_id','data-group','data-id','group_id','group-id'];
            let id=attrs.map(a=>el.getAttribute(a)).find(v=>v!==null && /^\d+$/.test(v));
            // Generic data-id is only valid on explicitly group-labelled elements or menu entries.
            if(id && id===el.getAttribute('data-id') && !/group/i.test(String(el.className)+' '+String(el.id)) && !el.closest('[id*="group"],[class*="group"],[id*="Group"],[class*="Group"]')) id=null;
            for(const raw of [el.getAttribute('href'),el.getAttribute('value'),el.getAttribute('onclick'),el.getAttribute('data-url')]) {
                if(id!==undefined && id!==null) break;
                if(!raw)continue;
                const m=raw.match(/(?:[?&]group(?:_id)?=|(?:selectGroup|setGroup|changeGroup|switchGroup|loadGroup|select_group|set_group)\s*\(\s*['"]?)(\d+)(?!\d)/i);
                if(m)id=m[1];
            }
            if((id===undefined||id===null) && el.tagName==='OPTION' && /^\d+$/.test(el.value) && el.closest('select') && /group/i.test(el.closest('select').outerHTML.split('>')[0])) id=el.value;
            if(id!==undefined && id!==null && /^\d+$/.test(String(id)))addGroup(id,name.replace(/^\[|\]$/g,''),el,el.tagName==='OPTION'?40:30);
        }
        // Explicit labels on a group-management row can have the id on the row
        // and the name in a dedicated name field rather than in a navigation link.
        if (source === 'management') {
            scope.querySelectorAll('tr[data-group-id], tr[data-group_id], tr[data-group], [data-group-id][data-group-name], [data-group_id][data-group-name]').forEach(row => {
                const id = row.getAttribute('data-group-id') || row.getAttribute('data-group_id') || row.getAttribute('data-group');
                const label = row.getAttribute('data-group-name') || row.querySelector('[data-group-name], .group-name, .group_name, input[name="name"]')?.getAttribute('data-group-name') || row.querySelector('input[name="name"]')?.value || row.querySelector('.group-name, .group_name')?.textContent;
                if (label) addGroup(id, label, row, 45);
            });
        }
        for (const [id, candidate] of candidates) {
            const previousRank = groupNamePriorities.get(id) ?? -1;
            const previousName = found.get(id)?.name;
            const previousIsPlaceholder = !previousName || /^(?:Current group|Group\s+\d+)$/i.test(previousName);
            if (candidate.rank >= previousRank && (candidate.rank >= 25 || previousIsPlaceholder)) {
                found.set(id, {id, name:candidate.name});
                groupNamePriorities.set(id, candidate.rank);
            }
        }
        found.set('0', { id: '0', name: 'All villages' });

        const order=[...nativeOrder.entries()].sort((a,b)=>{
            const pos=a[1].compareDocumentPosition(b[1]);
            return pos & 4 ? -1 : pos & 2 ? 1 : 0;
        }).map(e=>e[0]);
        // A complete menu supersedes old discovery order; a partial menu does not.
        const oldOrder=villageGroups.map(g=>String(g.id));
        const preferred=order.length>=oldOrder.filter(id=>id!=='0').length ? order : oldOrder;
        const orderedIds=[...new Set(['0',...preferred,...order,...found.keys()])];
        villageGroups=orderedIds.filter(id=>found.has(id)).map(id=>found.get(id));

        if (doc && doc!==document) {
            const sample=[...groupNodes].filter(e=>e.matches('a, option, button, [data-group-id], [data-group_id], [data-group], [onclick]')).slice(0,12)
                .map(e=>e.outerHTML.slice(0,400)).join('\n');
            platformDiagnostics.groupDiscovery='Groups discovered: '+villageGroups.length+' (including All villages)'+
                (villageGroups.length<=2 ? '\nGroup menu sample:\n'+sample : '');
            updateDiagnostics();
        }
        return villageGroups;
    }

    async function discoverVillageGroups() {
        // Mobile shortcut menus can contain a handful of groups without being complete.
        // Always request the full group overview, even if several groups are already known.
        // The group overview also supplies current names after a rename on desktop.
        const initialCount = villageGroups.length;
        groupNamePriorities.clear();
        const sitter=Number(game_data?.player?.sitter||0)>0?'&t='+encodeURIComponent(game_data.player.id):'';
        let managementOk=false, fallbackError='';
        try {
            const html=await fetchText('game.php?screen=overview_villages&mode=groups&group=0&page=-1'+sitter,'Village group overview');
            const doc=new DOMParser().parseFromString(html,'text/html');
            mergeVillageGroupsFromDocument(doc, 'management');
            managementOk=true;
        } catch(e) {
            platformDiagnostics.groupDiscovery='Group lookup failed: '+String(e.message||e);
        }
        // Some mobile layouts still show only a shortcut menu on the groups page.
        // Merge a fresh All villages production menu as a fallback; never replace the
        // larger discovered list with a smaller shortcut menu or its stale names.
        if (compactUi() && (!managementOk || villageGroups.length <= Math.max(6, Math.min(20, initialCount)))) {
            try {
                const html=await fetchText(buildOverviewUrl('0'),'Complete village group menu fallback');
                mergeVillageGroupsFromDocument(new DOMParser().parseFromString(html,'text/html'), 'overview');
            } catch(e) {
                fallbackError=' | fallback failed: '+String(e.message||e);
            }
        }
        platformDiagnostics.groupDiscovery='Groups discovered: '+villageGroups.length+' (including All villages)' +
            (managementOk ? ' | refreshed group overview' : ' | group overview unavailable') + fallbackError;
        updateDiagnostics();
    }
    async function parseMobileProduction(doc, groupId) {
        const nodes = [...doc.querySelectorAll('.quickedit-vn[data-id]')];
        const found = new Map();
        const numeric = /^\d(?:[\d.,\s]*\d)?$/;
        const selectors = RESOURCE_KEYS.map(k => ['.res.m'+k,'.warn_90.m'+k,'.warn.m'+k,'.res.'+k,'.warn_90.'+k,'.warn.'+k].join(','));
        const whSelector = '.mheader.ressources';
        const marketSelector = 'a[href*="screen=market"]';
        function uniqueNumber(values) {
            const nums = [...new Set(values.map(cleanText).filter(t=>numeric.test(t)).map(parseNumber))];
            return nums.length === 1 ? nums[0] : null;
        }
        function marketId(link) {
            try { return new URL(link.getAttribute('href'),location.href).searchParams.get('village'); }
            catch (_) { return null; }
        }
        function readWarehouse(marker, scope) {
            const vals = [];
            for (const el of [marker, marker.nextElementSibling, marker.parentElement]) {
                if (el && scope.contains(el)) vals.push(el.textContent);
            }
            return uniqueNumber(vals);
        }
        function readMarket(links) {
            const pairs = [], singles = [];
            for (const link of links) {
                const text = cleanText(link.textContent);
                const parent = link.parentElement;
                const parentText = cleanText(parent?.textContent);
                const pair = [text,parentText].map(t=>t.match(/^(\d[\d.,\s]*?)\s*\/\s*(\d[\d.,\s]*?)$/)).find(Boolean);
                if (pair) pairs.push([parseNumber(pair[1]),parseNumber(pair[2])]);
                else if (numeric.test(text)) singles.push(parseNumber(text));
            }
            const uniquePairs = [...new Set(pairs.map(p=>p.join('/')))];
            if (uniquePairs.length === 1) {
                const [available,total] = uniquePairs[0].split('/').map(Number);
                if (available <= total && singles.every(n=>n===available)) return {available,total};
            }
            if (!uniquePairs.length && new Set(singles).size===1) return {available:singles[0],total:null};
            return null;
        }
        function report(message, details) {
            platformDiagnostics.production = 'Mobile parser failed: ' + message + '\n' + details.join('\n');
            updateDiagnostics();
            const p = document.querySelector('#twsr-platform-diagnostics');
            if(p){const d=p.closest('details');if(d){d.hidden=false;d.open=true;}}
            throw new Error('Mobile production: ' + message + '. See Platform diagnostics.');
        }
        async function marketFallback(id, coord) {
            const sitter = Number(game_data?.player?.sitter || 0)>0 ? '&t='+encodeURIComponent(game_data.player.id) : '';
            const url = '/game.php?village='+encodeURIComponent(id)+'&screen=market&mode=send'+sitter;
            const html = await fetchText(url,'Mobile market '+coord,true);
            const marketDoc = new DOMParser().parseFromString(html,'text/html');
            const scope = marketDoc.querySelector('#content_value, #contentContainer, #mobileContent') || marketDoc.body;
            const nodes = [...scope.querySelectorAll('#market_merchant_available_count, #market_merchant_total_count, #merchant_available_count, #merchant_total_count, #merchants_available, #merchants_total, [id*="merchant"], [class*="merchant"], [id*="trader"], [class*="trader"]')];
            const pairs = [];
            const avail = [], totals = [];
            const pairRe = /^(\d[\d.,\s]*?)\s*\/\s*(\d[\d.,\s]*?)$/;
            for (const el of nodes) {
                const marker = String(el.id || '')+' '+String(el.className || '');
                const t = cleanText(el.textContent);
                const p = t.match(pairRe);
                if (p && /merchant|trader/i.test(marker) && !/required|needed|used|transport|return/i.test(marker)) pairs.push([parseNumber(p[1]),parseNumber(p[2])]);
                if (!numeric.test(t)) continue;
                if (/(merchant|trader).*(available|free)|(available|free).*(merchant|trader)/i.test(marker)) avail.push(parseNumber(t));
                if (/(merchant|trader).*total|total.*(merchant|trader)/i.test(marker)) totals.push(parseNumber(t));
            }
            for (const el of scope.querySelectorAll('td, th, dt, label, span, div')) {
                const t = cleanText(el.textContent);
                if (!/^(?:available merchants|merchants available|merchants|available traders|traders)\s*:?\s*$/i.test(t)) continue;
                const next = cleanText(el.nextElementSibling?.textContent);
                const p = next.match(pairRe);
                if (p) pairs.push([parseNumber(p[1]),parseNumber(p[2])]);
                else if (numeric.test(next) && /available/i.test(t)) avail.push(parseNumber(next));
            }
            const uniquePairs = [...new Set(pairs.map(p=>p.join('/')))];
            const aa = [...new Set(avail)], tt = [...new Set(totals)];
            if (uniquePairs.length===1) {
                const [available,total]=uniquePairs[0].split('/').map(Number);
                if (available<=total && aa.every(n=>n===available) && tt.every(n=>n===total)) return {available,total};
            }
            if (!uniquePairs.length && aa.length===1 && tt.length<=1 && (!tt.length || aa[0]<=tt[0])) return {available:aa[0],total:tt[0]??null};
            report('market merchant count unavailable for '+coord,[
                'Market page fetched; no unambiguous available merchant count.',
                'Market markers: '+nodes.slice(0,12).map(e=>e.tagName+' '+e.id+' '+String(e.className)+' = '+cleanText(e.textContent).slice(0,100)).join(' ; '),
                'Market text: '+cleanText(scope.textContent).slice(0,1800)
            ]);
        }
        const allLinks = [...doc.querySelectorAll(marketSelector)];
        const marketJobs = [];
        const startedAt = Date.now();
        for (const node of nodes) {
            const id = String(node.dataset.id || '');
            const xy = parseCoord(node.textContent);
            if (!/^\d+$/.test(id) || !xy) report('invalid village ID or coordinate',[cleanText(node.textContent)]);
            if (found.has(id)) continue;
            const trace = [];
            let block = node.parentElement, parsed = null;
            while (block && block !== doc.body) {
                const others = [...block.querySelectorAll('.quickedit-vn[data-id]')];
                if (others.some(v=>String(v.dataset.id)!==id)) break;
                const resources = selectors.map(sel=>[...block.querySelectorAll(sel)]);
                const warehouses = [...block.querySelectorAll(whSelector)];
                const localLinks = [...block.querySelectorAll(marketSelector)].filter(l=>!marketId(l)||marketId(l)===id);
                const exactLinks = allLinks.filter(l=>marketId(l)===id);
                const links = [...new Set([...localLinks,...exactLinks])];
                const values = resources.map(r=>uniqueNumber(r.map(el=>el.textContent)));
                const warehouse = warehouses.length===1 ? readWarehouse(warehouses[0],block) : null;
                let merchants = readMarket(links);
                trace.push(block.tagName+' '+String(block.className||'').slice(0,100)+
                    ' | W/C/I counts='+resources.map(r=>r.length).join('/')+
                    ' values='+resources.map(r=>r.map(e=>cleanText(e.textContent)).join(',')).join('/')+
                    ' | WH='+warehouses.map(e=>cleanText(e.parentElement?.textContent)).join(' ; ')+
                    ' | market='+links.map(l=>cleanText(l.textContent)+' [parent: '+cleanText(l.parentElement?.textContent).slice(0,100)+']').join(' ; '));
                if (values.every(v=>v!==null) && warehouse>0 && values.every(v=>v<=warehouse)) {
                    // Production tiles may omit merchants entirely. Fetch only
                    // the relevant village's market, never invent a count.
                    const needsMarket = !merchants;
                    if (needsMarket) merchants = {available:null,total:null};
                    parsed = {id,name:cleanText(node.textContent),...xy,url:node.querySelector('a')?.href||'#',
                        wood:values[0],stone:values[1],iron:values[2],warehouse,
                        availableMerchants:merchants.available,totalMerchants:merchants.total,
                        sourceGroupId:groupId,rawMerchantText:needsMarket?'Market page fallback':links.map(l=>cleanText(l.textContent)).join(' | ')};
                    if(needsMarket) marketJobs.push(parsed);
                    break;
                }
                block=block.parentElement;
            }
            if (!parsed) report('cannot safely parse village '+xy.coord,[
                'Village nodes: '+nodes.length+' | global resource counts: '+selectors.map(sel=>doc.querySelectorAll(sel).length).join('/')+
                ' | warehouse markers: '+doc.querySelectorAll(whSelector).length+' | market links: '+allLinks.length,
                ...trace.slice(-6),
                'Village markup: '+node.outerHTML.slice(0,700),
                'Parent markup: '+String(node.parentElement?.outerHTML||'').slice(0,1800)
            ]);
            found.set(id,parsed);
        }
        if (!found.size || found.size!==new Set(nodes.map(v=>String(v.dataset.id))).size) report('missing or invalid village data',['Village nodes: '+nodes.length]);
        // Combined overview exposes available/total merchant pairs on village-specific market links.
        // Keep Production as the authoritative source of resources and warehouse capacity.
        let bulkMatched=0, bulkState='not needed', bulkMs=0;
        if(marketJobs.length){
            const bulkStart=Date.now();
            try{
                const url=buildOverviewUrl(groupId).replace(/([?&]mode=)prod(?=&|$)/,'$1combined');
                const html=await fetchText(url,'Combined overview (bulk merchants)');
                const combined=new DOMParser().parseFromString(html,'text/html');
                const byId=new Map(), conflicting=new Set();
                for(const node of combined.querySelectorAll('.quickedit-vn[data-id]')){
                    const id=String(node.dataset.id||''), xy=parseCoord(node.textContent);
                    if(!xy||!found.has(id)||found.get(id).coord!==xy.coord)continue;
                    let tile=node.parentElement;
                    while(tile&&tile!==combined.body){
                        if([...tile.querySelectorAll('.quickedit-vn[data-id]')].some(n=>String(n.dataset.id)!==id))break;
                        const links=[...tile.querySelectorAll(marketSelector)].filter(l=>marketId(l)===id);
                        const pairs=links.map(l=>cleanText(l.textContent).match(/^(\d[\d.,\s]*?)\s*\/\s*(\d[\d.,\s]*?)$/)).filter(Boolean)
                            .map(m=>[parseNumber(m[1]),parseNumber(m[2])]);
                        if(pairs.length){
                            const valid=pairs.every(([a,t])=>Number.isSafeInteger(a)&&Number.isSafeInteger(t)&&a>=0&&a<=t);
                            const keys=[...new Set(pairs.map(p=>p.join('/')))];
                            if(!valid||keys.length!==1){conflicting.add(id);break;}
                            const [available,total]=pairs[0];
                            const old=byId.get(id);
                            if(old&&(old.available!==available||old.total!==total))conflicting.add(id);
                            else byId.set(id,{available,total});
                            break;
                        }
                        tile=tile.parentElement;
                    }
                }
                for(let i=marketJobs.length-1;i>=0;i--){
                    const v=marketJobs[i], m=byId.get(v.id);
                    if(!m||conflicting.has(v.id))continue;
                    v.availableMerchants=m.available;v.totalMerchants=m.total;
                    v.rawMerchantText='Combined overview '+m.available+'/'+m.total;
                    marketJobs.splice(i,1);bulkMatched++;
                }
                bulkState='OK';
            }catch(e){bulkState='fallback: '+String(e.message||e);}
            bulkMs=Date.now()-bulkStart;
        }
        platformDiagnostics.marketPerformance='Combined overview: '+bulkMatched+' matched; '+marketJobs.length+' remaining market reads | '+bulkState+' | '+bulkMs+' ms';
        updateDiagnostics();
        let next=0, completed=0, failure=null;
        async function worker() {
            while(!failure && next<marketJobs.length) {
                const v=marketJobs[next++];
                try {
                    const m=await marketFallback(v.id,v.coord);
                    v.availableMerchants=m.available; v.totalMerchants=m.total;
                    completed++;
                    if(!failure) {
                        platformDiagnostics.production='Mobile: market reads '+completed+'/'+marketJobs.length;
                        setStatus('Loading merchants: '+completed+'/'+marketJobs.length+' villages...', 'warn');
                        updateDiagnostics();
                    }
                } catch(e) { if(!failure) failure=e; }
            }
        }
        await Promise.all(Array.from({length:Math.min(3,marketJobs.length)},()=>worker()));
        if(failure) throw failure;
        platformDiagnostics.marketPerformance='Combined overview: '+bulkMatched+' matched | '+bulkState+' | '+bulkMs+' ms\nMarket fallback: '+marketJobs.length+' individual reads\nMobile merchant loading: '+((Date.now()-startedAt)/1000).toFixed(2)+'s';
        updateDiagnostics();
        return [...found.values()];
    }

    function recordProductionDiagnostics(list, groupId, layout) {
        const sample = list.slice(0, 8).map(v =>
            v.coord + ' W=' + v.wood + ' C=' + v.stone + ' I=' + v.iron +
            ' WH=' + v.warehouse + ' M=' + v.availableMerchants + '/' + (v.totalMerchants ?? '?') +
            (v.rawMerchantText !== undefined ? ' [market text: ' + v.rawMerchantText + ']' : '')
        );
        platformDiagnostics.groups.set(String(groupId), [
            'Group ' + (groupId || '(default)') + ' [' + layout + ']: ' + list.length + ' villages',
            'Merchants > 0: ' + list.filter(v => v.availableMerchants > 0).length,
            'Total available merchants: ' + list.reduce((sum,v)=>sum+v.availableMerchants,0),
            ...sample
        ].join('\n'));
        updateDiagnostics();
    }
    function recordPlanningDiagnostics(list, target, cfg) {
        const counts = {target:0, noMerchants:0, distance:0, belowMinimum:0, eligibleDirect:0};
        const samples = [];
        for (const v of list) {
            let reason;
            const amount = totalResources(calculateDirectShipment(v,cfg));
            if (String(v.id) === String(target.id)) reason='target';
            else if (!(v.availableMerchants > 0)) reason='noMerchants';
            else if (!cfg.relayEnabled && cfg.maxDistance > 0 && distance(v,target)>cfg.maxDistance+1e-9) reason='distance';
            else if (amount < MIN_TRANSFER_TOTAL) reason='belowMinimum';
            else reason='eligibleDirect';
            counts[reason]++;
            if (samples.length < 8) samples.push(v.coord + ': ' + reason + ', direct=' + amount);
        }
        platformDiagnostics.planning.push([
            'Target ' + target.coord + ' | villages=' + list.length,
            'Keep WH=' + cfg.keepWhPct + '% | relays=' + cfg.relayEnabled + ' | packs=' + cfg.respacksOptimizer + ' | max distance=' + cfg.maxDistance,
            'Excluded: target=' + counts.target + ', no merchants=' + counts.noMerchants + ', distance=' + counts.distance + ', direct below minimum=' + counts.belowMinimum,
            'Eligible for direct: ' + counts.eligibleDirect,
            ...samples
        ].join('\n'));
        updateDiagnostics();
    }
    async function loadVillageData(groupId) {
        const selectedGroupId = groupId === undefined || groupId === null ? getCurrentGroupId() : String(groupId);
        const html = await fetchText(buildOverviewUrl(selectedGroupId), 'Production overview' + (selectedGroupId ? ' group ' + selectedGroupId : ''));
        const doc = new DOMParser().parseFromString(html, 'text/html');
        mergeVillageGroupsFromDocument(doc, 'overview');

        if (doc.querySelector('.mheader.ressources, .res.mwood, .warn_90.mwood, .warn.mwood')) {
            platformDiagnostics.production = 'Mobile HTML detected'; updateDiagnostics();
            const result = await parseMobileProduction(doc, selectedGroupId);
            platformDiagnostics.production = 'Mobile: ' + result.length + ' villages'; recordProductionDiagnostics(result, selectedGroupId, 'mobile');
            return result;
        }

        const villageNodes = [...doc.querySelectorAll('.quickedit-vn')];
        if (!villageNodes.length) throw new Error('No villages found in the production overview/group.');

        const parsed = [];

        for (const vn of villageNodes) {
            const row = vn.closest('tr');
            if (!row) continue;

            const coordMatch = vn.textContent.match(/\d+\|\d+/);
            if (!coordMatch) continue;

            const woodEl = row.querySelector('.res.wood, .warn_90.wood, .warn.wood');
            const stoneEl = row.querySelector('.res.stone, .warn_90.stone, .warn.stone');
            const ironEl = row.querySelector('.res.iron, .warn_90.iron, .warn.iron');
            if (!woodEl || !stoneEl || !ironEl) continue;

            const resourceCell = ironEl.closest('td');
            const warehouseCell = resourceCell?.nextElementSibling || null;
            let merchantCell = warehouseCell?.nextElementSibling || null;
            let merchantMatch = merchantCell?.textContent.match(/(\d[\d.,]*)\s*\/\s*(\d[\d.,]*)/);

            if (!merchantMatch) {
                const marketLink = row.querySelector('a[href*="screen=market"], a[href*="market"]');
                merchantCell = marketLink?.closest('td') || merchantCell;
                merchantMatch = merchantCell?.textContent.match(/(\d[\d.,]*)\s*\/\s*(\d[\d.,]*)/);
            }

            const xy = parseCoord(coordMatch[0]);
            const warehouse = parseNumber(warehouseCell?.textContent);
            if (!xy || !warehouse || !merchantMatch) continue;

            parsed.push({
                id: String(vn.dataset.id || ''),
                name: vn.textContent.trim(),
                coord: xy.coord,
                x: xy.x,
                y: xy.y,
                url: vn.querySelector('a')?.href || '#',
                wood: parseNumber(woodEl.textContent),
                stone: parseNumber(stoneEl.textContent),
                iron: parseNumber(ironEl.textContent),
                warehouse,
                availableMerchants: parseNumber(merchantMatch[1]),
                totalMerchants: parseNumber(merchantMatch[2]),
                sourceGroupId: selectedGroupId
            });
        }

        if (!parsed.length) throw new Error('Village rows were found, but resource/warehouse/merchant data could not be parsed.');
        platformDiagnostics.production = 'Desktop: ' + parsed.length + ' villages'; recordProductionDiagnostics(parsed, selectedGroupId, 'desktop');
        return parsed;
    }


    function cleanText(value) {
        return String(value || '')
            .replace(/\u00a0/g, ' ')
            .replace(/\r/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function emptyResourceSet() {
        return { wood: 0, stone: 0, iron: 0 };
    }

    function addResourceSet(target, source) {
        target.wood += Math.max(0, Number(source?.wood) || 0);
        target.stone += Math.max(0, Number(source?.stone) || 0);
        target.iron += Math.max(0, Number(source?.iron) || 0);
        return target;
    }

    function buildIncomingOverviewUrl() {
        const sitter = Number(game_data?.player?.sitter || 0) > 0;
        const sitterPart = sitter ? `t=${encodeURIComponent(game_data.player.id)}&` : '';
        return `game.php?${sitterPart}screen=overview_villages&mode=trader&type=inc&group=0&page=-1`;
    }

    function getIncomingTargetHeaderIndex(doc, explicitTable) {
        const table = explicitTable || doc.querySelector('#trades_table') || doc.querySelector('table.vis');
        if (!table) return -1;

        const headerRows = Array.from(table.querySelectorAll('thead tr, tr')).slice(0, 4);
        const targetPatterns = [
            /target/i, /destination/i, /recipient/i, /to village/i, /target village/i,
            /mottag/i, /mål/i, /ziel/i, /destin/i, /cible/i, /destino/i
        ];
        const originPatterns = [/origin/i, /source/i, /from/i, /ursprung/i, /från/i, /von/i, /origen/i];

        for (const row of headerRows) {
            const cells = Array.from(row.querySelectorAll('th, td'));
            for (let index = 0; index < cells.length; index++) {
                const cell = cells[index];
                const text = cleanText(cell.textContent);
                const hrefs = Array.from(cell.querySelectorAll('a[href]'))
                    .map(link => link.getAttribute('href') || '')
                    .join(' ');

                if (/order=target_village_name/i.test(hrefs)) return index;

                const isOrigin = originPatterns.some(pattern => pattern.test(text)) ||
                    /order=start_village_name/i.test(hrefs);
                const isTarget = targetPatterns.some(pattern => pattern.test(text));

                if (isTarget && !isOrigin) return index;
                if (/^village$/i.test(text) && !isOrigin) return index;
            }
        }

        return -1;
    }

    function getIncomingResourceKeyFromNode(node) {
        if (!node || node.nodeType !== 1) return '';

        const classText = typeof node.className === 'string'
            ? node.className
            : (node.className?.baseVal || '');

        const marker = cleanText([
            classText,
            node.getAttribute?.('src'),
            node.getAttribute?.('alt'),
            node.getAttribute?.('title'),
            node.getAttribute?.('data-title')
        ].filter(Boolean).join(' ')).toLowerCase();

        if (/(^|[\s_-])(wood|res-wood|resource-wood)([\s_-]|$)|holz|timber|lumber/.test(marker)) return 'wood';
        if (/(^|[\s_-])(stone|clay|res-stone|resource-stone|resource-clay)([\s_-]|$)|lehm|loam/.test(marker)) return 'stone';
        if (/(^|[\s_-])(iron|res-iron|resource-iron)([\s_-]|$)|eisen/.test(marker)) return 'iron';
        return '';
    }

    function getIncomingResourceMarkerKeys(cell) {
        const keys = [];

        function walk(node) {
            if (!node || node.nodeType !== 1) return;
            const key = getIncomingResourceKeyFromNode(node);
            if (key && keys[keys.length - 1] !== key) keys.push(key);
            Array.from(node.childNodes || []).forEach(walk);
        }

        walk(cell);
        return keys;
    }

    function extractIncomingNumericTokens(text) {
        return (cleanText(text).match(/\d[\d.,]*/g) || [])
            .map(token => parseNumber(token))
            .filter(value => value > 0);
    }

    function getLikelyIncomingResourceCell(row) {
        const cells = Array.from(row.children || []).filter(cell => !/^th$/i.test(cell.tagName || ''));
        if (!cells.length) return null;

        if (cells.length >= 8) return cells[cells.length - 1];

        const marked = cells.filter(cell =>
            getIncomingResourceMarkerKeys(cell).length &&
            extractIncomingNumericTokens(cell.textContent || '').length
        );
        if (marked.length) return marked[marked.length - 1];

        return null;
    }

    function parseIncomingResources(row) {
        const cell = getLikelyIncomingResourceCell(row);
        if (!cell) return emptyResourceSet();

        const values = extractIncomingNumericTokens(cell.textContent || '');
        const keys = getIncomingResourceMarkerKeys(cell);
        const resources = emptyResourceSet();

        if (!values.length) return resources;

        if (keys.length >= values.length) {
            values.forEach((value, index) => {
                const key = keys[index];
                if (key && resources[key] !== undefined) resources[key] += value;
            });
            return resources;
        }

        if (values.length === 3) {
            resources.wood = values[0];
            resources.stone = values[1];
            resources.iron = values[2];
            return resources;
        }

        if (values.length === 1 && keys.length === 1) {
            resources[keys[0]] = values[0];
        }

        return resources;
    }

    function detectIncomingTargetCoord(row, headerIndex) {
        const cells = Array.from(row.children || []);

        if (headerIndex >= 0 && cells[headerIndex]) {
            const match = cleanText(cells[headerIndex].textContent).match(/\d{1,3}\|\d{1,3}/);
            if (match) return match[0];
        }

        // Standard trader overview: target/village is normally the fifth visible cell.
        if (cells.length >= 9) {
            const standard = cleanText(cells[4].textContent).match(/\d{1,3}\|\d{1,3}/);
            if (standard) return standard[0];
        }

        const matches = cleanText(row.textContent).match(/\d{1,3}\|\d{1,3}/g) || [];
        return matches.length ? matches[matches.length - 1] : '';
    }

    async function loadExistingIncomingTransports() {
        const html = await fetchText(buildIncomingOverviewUrl(), 'Incoming market transports');
        const doc = new DOMParser().parseFromString(html, 'text/html');

        const mobile = !!doc.querySelector('#mobileHeader, .mheader, .res.mwood');
        platformDiagnostics.incoming = (mobile ? 'Mobile' : 'Desktop') + ' HTML detected'; updateDiagnostics();
        const scope = doc.querySelector('#content_value, #mobileContent, #contentContainer') || doc.body;
        function incomingFailure(reason) {
            const widgets = [...scope.querySelectorAll('.overview-container-item, table, .no_results, .empty, .info_box')];
            platformDiagnostics.incoming = 'Mobile incoming: '+reason+'\n'+
                'Tables: '+[...scope.querySelectorAll('table')].map(t=>t.id+' '+t.className+' ['+cleanText(t.querySelector('tr')?.textContent).slice(0,160)+']').slice(0,12).join('; ')+'\n'+
                'Content: '+cleanText(scope.textContent).slice(0,2500)+'\n'+
                'Widget markup: '+widgets.slice(0,3).map(w=>w.outerHTML.slice(0,1800)).join('\n');
            updateDiagnostics();
            const d=document.querySelector('#twsr-diagnostics');if(d){d.hidden=false;d.open=true;}
            throw new Error('Incoming overview: '+reason+'. See Platform diagnostics.');
        }
        // Mobile overview uses a separate summary table even when there are no transports.
        // Match the exact observed counter, not a generic zero or an empty table.
        const mobileCounters = mobile ? [...scope.querySelectorAll('td')].map(e=>cleanText(e.textContent))
            .map(t=>t.match(/^Your incoming merchants:\s*(\d[\d.,\s]*)$/i)).filter(Boolean)
            .map(m=>parseNumber(m[1])) : [];
        const counterValues = [...new Set(mobileCounters)];
        const mobileCounter = counterValues.length===1 ? counterValues[0] : null;
        if (mobile && counterValues.length>1) incomingFailure('conflicting incoming merchant counters');
        if (mobile && mobileCounter===0) {
            const otherRows = [...scope.querySelectorAll('tr, .overview-container-item')].filter(e=>
                /\d{1,3}\|\d{1,3}/.test(cleanText(e.textContent)) &&
                (getIncomingResourceMarkerKeys(e).length || /\b(?:arrival|arrives|transport|merchant)\b/i.test(cleanText(e.textContent))));
            if (otherRows.length) incomingFailure('zero incoming merchant counter conflicts with visible transport rows');
            platformDiagnostics.incoming='Mobile: 0 transports (Your incoming merchants: 0)';
            updateDiagnostics();
            return new Map();
        }
        let table = doc.querySelector('#trades_table');
        if (mobile && !table) {
            const candidates = [...scope.querySelectorAll('table')].filter(t=>{
                const head = [...t.querySelectorAll('th')].map(e=>cleanText(e.textContent)).join(' ');
                return getIncomingTargetHeaderIndex(doc,t)>=0 && /origin|source|sender|from/i.test(head) && /resources|wood|clay|iron/i.test(head) && /arrival|arrives/i.test(head);
            });
            if (candidates.length===1) table=candidates[0];
        }
        if (!table) {
            if (mobile) {
                // Only an explicit incoming-empty message establishes zero transports.
                const empty = /^(?:there (?:are|is) no (?:incoming )?(?:transports|trades|shipments)(?: (?:at the moment|currently))?|no incoming (?:transports|trades|shipments)(?: (?:found|available|at the moment|currently))?|no (?:transports|trades|shipments) (?:incoming|found))[\s.!]*$/i;
                const markers = [...scope.querySelectorAll('p,td,div,span,li')].filter(e=>empty.test(cleanText(e.textContent)));
                const tiles = [...scope.querySelectorAll('.overview-container-item')];
                const suspicious = tiles.some(t=>/\d{1,3}\|\d{1,3}/.test(t.textContent) && getIncomingResourceMarkerKeys(t).length);
                if (markers.length && !suspicious && !(mobileCounter>0)) {
                    platformDiagnostics.incoming='Mobile: 0 transports (explicit empty message: '+cleanText(markers[0].textContent)+')';
                    updateDiagnostics();
                    return new Map();
                }
                incomingFailure(mobileCounter>0 ? 'positive incoming merchant count ('+mobileCounter+'), transport layout unverified' : 'layout unverified');
            }
            if (!doc.querySelector('#content_value, #contentContainer')) throw new Error('Incoming overview layout unverified.');
            return new Map();
        }

        // Only ignore external shipments whose resource cell contains no disclosed amount.
        function isExternalHiddenTransport(row, resourceCell, targetCoord) {
            if (!targetCoord || !resourceCell) return false;
            const ownId=String(game_data?.player?.id ?? '');
            const senderIds=[...new Set([...row.querySelectorAll('a[href*="screen=info_player"]')].map(a=>{
                try{return new URL(a.getAttribute('href'),location.href).searchParams.get('id');}catch(_){return null;}
            }).filter(id=>id && /^\d+$/.test(id)))];
            if (!/^\d+$/.test(ownId)||senderIds.length!==1||senderIds[0]===ownId) return false;
            const value=cleanText(resourceCell.textContent);
            if (/\d/.test(value)) return false;
            return /^(?:[\s?*—–-]*|(?:unknown|hidden|not visible|not available|undisclosed|resources hidden|unknown resources|hidden resources)[\s.!?]*)$/i.test(value);
        }

        // Mobile merges Origin/Village and Merchants/Resources in cells separated by HR.
        function parseCombinedMobileRow(row, originIndex, resourceIndex) {
            const originCell = row.cells[originIndex], resourceCell = row.cells[resourceIndex];
            if (!originCell || !resourceCell) return null;
            function splitCell(cell) {
                const hr = [...cell.children].filter(el=>el.tagName==='HR');
                if (hr.length!==1) return null;
                const before=[], after=[]; let seen=false;
                for (const n of cell.childNodes) {
                    if (n===hr[0]) { seen=true; continue; }
                    (seen?after:before).push(n);
                }
                return {before,after};
            }
            const origin=splitCell(originCell), res=splitCell(resourceCell);
            if (!origin || !res) return null;
            const targetText=origin.after.map(n=>n.textContent).join(' ');
            const targetMatches=targetText.match(/\d{1,3}\|\d{1,3}/g)||[];
            const originMatches=origin.before.map(n=>n.textContent).join(' ').match(/\d{1,3}\|\d{1,3}/g)||[];
            if (targetMatches.length!==1 || originMatches.length!==1) return null;
            const merchantText=cleanText(res.before.map(n=>n.textContent).join(''));
            if (!/^\d[\d.,\s]*$/.test(merchantText)) return null;
            const merchants=parseNumber(merchantText);
            if (!Number.isSafeInteger(merchants)||merchants<=0) return null;
            const holder=doc.createElement('div');
            res.after.forEach(n=>holder.appendChild(n.cloneNode(true)));
            const amounts=emptyResourceSet(), seenKeys=new Set();
            const groups=[...holder.querySelectorAll('.nowrap')].filter(e=>!e.querySelector('.nowrap'));
            if (!groups.length) return null;
            for (const group of groups) {
                const icons=[...group.querySelectorAll('.icon')];
                if (icons.length!==1) return null;
                const key=getIncomingResourceKeyFromNode(icons[0]);
                const amountText=cleanText(group.textContent);
                if (!RESOURCE_KEYS.includes(key)||seenKeys.has(key)||!/^\d[\d.,\s]*$/.test(amountText)) return null;
                const amount=parseNumber(amountText);
                if (!Number.isSafeInteger(amount)||amount<0) return null;
                amounts[key]=amount; seenKeys.add(key);
            }
            // Reject unaccounted numeric text and amounts beyond merchant capacity.
            const remaining=holder.cloneNode(true);
            remaining.querySelectorAll('.nowrap').forEach(e=>e.remove());
            if (/\d/.test(remaining.textContent)||totalResources(amounts)<=0||totalResources(amounts)>merchants*MERCHANT_CAPACITY) return null;
            return {targetCoord:targetMatches[0],resources:amounts,merchants};
        }
        const mobileHeader=[...table.querySelectorAll('tr')].find(row=>row.querySelector('th')&&[...row.cells].some(c=>/origin\s*village/i.test(cleanText(c.textContent))));
        const originIndex=mobileHeader?[...mobileHeader.cells].findIndex(c=>/^\s*origin\s*village\s*$/i.test(cleanText(c.textContent))):-1;
        const resourceIndex=mobileHeader?[...mobileHeader.cells].findIndex(c=>/^\s*merchants\s*resources\s*$/i.test(cleanText(c.textContent))):-1;
        if (mobile && originIndex>=0 && resourceIndex>=0) {
            const incoming=new Map(); let parsed=0, count=0; const samples=[];
            for (const row of table.querySelectorAll('tr')) {
                if (row.querySelector('th')) continue;
                if (!row.cells.length) continue;
                const data=parseCombinedMobileRow(row,originIndex,resourceIndex);
                if (!data) incomingFailure('invalid combined mobile transport row: '+cleanText(row.textContent).slice(0,200));
                addResourceSet(incoming.has(data.targetCoord)?incoming.get(data.targetCoord):(incoming.set(data.targetCoord,emptyResourceSet()),incoming.get(data.targetCoord)),data.resources);
                parsed++; count+=data.merchants;
                if(samples.length<8) samples.push(data.targetCoord+' W='+data.resources.wood+' C='+data.resources.stone+' I='+data.resources.iron+' M='+data.merchants);
            }
            if (mobileCounter!==null && count!==mobileCounter) incomingFailure('parsed merchant sum '+count+' differs from reported '+mobileCounter);
            if (!parsed && mobileCounter!==0) incomingFailure('no combined mobile transports parsed');
            platformDiagnostics.incoming='Mobile: '+parsed+' transports, '+count+' merchants (combined columns)\n'+samples.join('\n');
            updateDiagnostics(); return incoming;
        }
        const headerIndex = getIncomingTargetHeaderIndex(doc,table);
        const rows = Array.from(table.querySelectorAll('tbody tr'));
        const incoming = new Map();
        let transportRows = 0;
        let parsedRows = 0;
        let suspiciousRows = 0;
        let hiddenExternalRows = 0;

        for (const row of rows) {
            if (row.querySelector('th')) continue;

            const rowText = cleanText(row.textContent);
            const coordMatches = rowText.match(/\d{1,3}\|\d{1,3}/g) || [];
            if (!coordMatches.length) continue;

            transportRows += 1;

            const resources = parseIncomingResources(row);
            const total = totalResources(resources);
            // In mobile layouts never infer the destination from the last coordinate.
            const targetCoord = mobile
                ? (headerIndex >= 0 ? cleanText(row.children[headerIndex]?.textContent).match(/\d{1,3}\|\d{1,3}/)?.[0] : null)
                : detectIncomingTargetCoord(row, headerIndex);

            if (!targetCoord || total <= 0) {
                if (!mobile && total <= 0 && isExternalHiddenTransport(row, getLikelyIncomingResourceCell(row), targetCoord)) {
                    hiddenExternalRows++;
                    continue;
                }
                suspiciousRows += 1;
                continue;
            }

            if (!incoming.has(targetCoord)) incoming.set(targetCoord, emptyResourceSet());
            addResourceSet(incoming.get(targetCoord), resources);
            parsedRows += 1;
        }

        if (mobile && mobileCounter>0 && parsedRows===0) incomingFailure('positive incoming merchant count ('+mobileCounter+') but no transport rows parsed');
        if (suspiciousRows > 0) {
            if (mobile) incomingFailure('could not safely parse '+suspiciousRows+' transport rows');
            throw new Error(
                'Incoming transports are visible but could not be parsed safely. ' +
                'Planning stopped to avoid overfilling a relay village.'
            );
        }

        platformDiagnostics.incoming = (mobile ? 'Mobile' : 'Desktop') + ': ' + parsedRows + ' transports' + (hiddenExternalRows ? ' | '+hiddenExternalRows+' external transports with hidden resources ignored' : ''); updateDiagnostics();
        return incoming;
    }

    function applyExistingIncomingToVillages(villageList, incomingMap) {
        (villageList || []).forEach(village => {
            const incoming = incomingMap.get(village.coord) || emptyResourceSet();
            village.incomingWood = Math.max(0, Number(incoming.wood) || 0);
            village.incomingStone = Math.max(0, Number(incoming.stone) || 0);
            village.incomingIron = Math.max(0, Number(incoming.iron) || 0);
        });
    }

    async function refreshExistingIncomingForVillages(villageList) {
        existingIncomingByCoord = await loadExistingIncomingTransports();
        applyExistingIncomingToVillages(villageList, existingIncomingByCoord);
        return existingIncomingByCoord;
    }

    function getVillageById(id) {
        const key = String(id);
        return villages.find(village => String(village.id) === key) || null;
    }

    function getTransferSourceGroupId(transfer) {
        if (transfer?.sourceGroupId !== undefined && transfer?.sourceGroupId !== null && String(transfer.sourceGroupId) !== '') {
            return String(transfer.sourceGroupId);
        }

        const village = getVillageById(transfer?.sourceId);
        if (village?.sourceGroupId !== undefined && village?.sourceGroupId !== null) {
            return String(village.sourceGroupId);
        }

        return getCurrentGroupId();
    }

    function patchStoredVillage(freshVillage) {
        if (!freshVillage) return;

        const key = String(freshVillage.id);
        const existing = getVillageById(key);
        if (existing) Object.assign(existing, freshVillage);

        multiMintVillageSets.forEach(set => {
            const item = (set || []).find(village => String(village.id) === key);
            if (item && item !== existing) Object.assign(item, freshVillage);
        });
    }

    async function refreshRequestVillages(group) {
        const sourceIds = Array.from(new Set(
            group.transfers.map(entry => String(entry.transfer.sourceId))
        ));

        const groupIds = new Set();
        group.transfers.forEach(entry => {
            groupIds.add(getTransferSourceGroupId(entry.transfer));
        });

        const targetVillage = getVillageById(group.targetId);
        if (targetVillage?.sourceGroupId !== undefined && targetVillage?.sourceGroupId !== null) {
            groupIds.add(String(targetVillage.sourceGroupId));
        }

        const freshById = new Map();

        for (const groupId of groupIds) {
            const loaded = await loadVillageData(groupId);
            loaded.forEach(village => {
                const key = String(village.id);
                if (sourceIds.includes(key) || key === String(group.targetId)) {
                    freshById.set(key, village);
                }
            });
        }

        const missing = sourceIds.filter(id => !freshById.has(id));
        if (missing.length) {
            throw new Error(
                'Could not refresh ' + missing.length + ' origin village(s) from production overview.'
            );
        }

        if (settings.relayEnabled || settings.respacksOptimizer) {
            existingIncomingByCoord = await loadExistingIncomingTransports();
            applyExistingIncomingToVillages(Array.from(freshById.values()), existingIncomingByCoord);
        }

        freshById.forEach(patchStoredVillage);

        if (settings.relayEnabled || settings.respacksOptimizer) {
            applyExistingIncomingToVillages(villages, existingIncomingByCoord);
        }

        return freshById;
    }

    function scaleTransferToAvailableBudget(transfer, budget, receiverState) {
        const original = {
            wood: Math.max(0, Number(transfer.wood) || 0),
            stone: Math.max(0, Number(transfer.stone) || 0),
            iron: Math.max(0, Number(transfer.iron) || 0)
        };
        const originalTotal = totalResources(original);
        if (originalTotal <= 0) return emptyResourceSet();

        let scale = 1;
        const merchantCarry = Math.max(0, Number(budget.merchants) || 0) * MERCHANT_CAPACITY;

        // The normal proportional floor() would turn e.g. 28:30:25 into
        // 27:29:24 on a partial retry. Preserve exact whole bundles instead.
        if (settings.respacksOptimizer && transfer.kind === 'direct') {
            const bundles = Math.max(0, Math.floor(Math.min(
                original.wood / 28, original.stone / 30, original.iron / 25,
                merchantCarry / 83,
                Math.max(0, Number(budget.wood) || 0) / 28,
                Math.max(0, Number(budget.stone) || 0) / 30,
                Math.max(0, Number(budget.iron) || 0) / 25
            )));
            const balanced = {wood: bundles * 28, stone: bundles * 30, iron: bundles * 25};
            return totalResources(balanced) >= MIN_TRANSFER_TOTAL ? balanced : emptyResourceSet();
        }

        scale = Math.min(scale, merchantCarry / originalTotal);

        for (const key of RESOURCE_KEYS) {
            if (original[key] <= 0) continue;
            scale = Math.min(scale, Math.max(0, Number(budget[key]) || 0) / original[key]);
        }

        if (settings.respacksOptimizer && transfer.kind === 'relay' && !receiverState) {
            return emptyResourceSet(); // Receiver's current pack-safe capacity is unknown.
        }
        if (receiverState && transfer.kind === 'relay') {
            const priority = Number(transfer.receiverPriority) || classifyReceiver(receiverState, settings);
            const need = settings.respacksOptimizer
                ? respackReceiverRoom(receiverState, settings)
                : receiverNeed(receiverState, priority, settings);

            for (const key of RESOURCE_KEYS) {
                if (original[key] <= 0) continue;
                scale = Math.min(scale, Math.max(0, Number(need[key]) || 0) / original[key]);
            }
        }

        scale = Math.max(0, Math.min(1, scale));

        const adjusted = {
            wood: Math.floor(original.wood * scale),
            stone: Math.floor(original.stone * scale),
            iron: Math.floor(original.iron * scale)
        };

        if (totalResources(adjusted) < MIN_TRANSFER_TOTAL) return emptyResourceSet();
        return adjusted;
    }

    function updateTransferAmounts(transfer, amount) {
        const total = totalResources(amount);
        transfer.wood = amount.wood;
        transfer.stone = amount.stone;
        transfer.iron = amount.iron;
        transfer.total = total;
        transfer.merchants = total > 0 ? Math.ceil(total / MERCHANT_CAPACITY) : 0;
        transfer.refreshedAfterFailure = true;
    }

    function reconcilePlanForRefreshedRequest(group, freshById) {
        const currentTransfers = new Set(group.transfers.map(entry => entry.transfer));
        const affectedSourceIds = Array.from(new Set(
            group.transfers.map(entry => String(entry.transfer.sourceId))
        ));

        const receiverStates = new Map();

        for (const sourceId of affectedSourceIds) {
            const fresh = freshById.get(sourceId);
            if (!fresh) continue;

            const keep = Math.floor(Math.max(0, Number(fresh.warehouse) || 0) * settings.keepWhPct / 100);
            const budget = {
                wood: Math.max(0, Number(fresh.wood) - keep),
                stone: Math.max(0, Number(fresh.stone) - keep),
                iron: Math.max(0, Number(fresh.iron) - keep),
                merchants: Math.max(0, Number(fresh.availableMerchants) || 0)
            };

            const unsent = plan
                .map((transfer, index) => ({ transfer, index }))
                .filter(item => !item.transfer.sent && String(item.transfer.sourceId) === sourceId)
                .sort((a, b) => {
                    const aCurrent = currentTransfers.has(a.transfer) ? 0 : 1;
                    const bCurrent = currentTransfers.has(b.transfer) ? 0 : 1;
                    if (aCurrent !== bCurrent) return aCurrent - bCurrent;
                    return a.index - b.index;
                });

            for (const item of unsent) {
                const transfer = item.transfer;
                let receiverState = null;

                if (currentTransfers.has(transfer) && transfer.kind === 'relay') {
                    const receiverKey = String(transfer.targetId);
                    if (!receiverStates.has(receiverKey)) {
                        const freshReceiver =
                            freshById.get(receiverKey) ||
                            getVillageById(receiverKey);

                        if (freshReceiver) {
                            receiverStates.set(receiverKey, cloneVillage(freshReceiver));
                        }
                    }
                    receiverState = receiverStates.get(receiverKey) || null;
                }

                const adjusted = scaleTransferToAvailableBudget(transfer, budget, receiverState);
                updateTransferAmounts(transfer, adjusted);

                const adjustedTotal = totalResources(adjusted);
                if (adjustedTotal <= 0) continue;

                for (const key of RESOURCE_KEYS) {
                    budget[key] = Math.max(0, budget[key] - adjusted[key]);
                }
                budget.merchants = Math.max(
                    0,
                    budget.merchants - Math.ceil(adjustedTotal / MERCHANT_CAPACITY)
                );

                if (receiverState && transfer.kind === 'relay') {
                    applyIncoming(receiverState, adjusted);
                }
            }
        }

        plan = plan.filter(transfer =>
            transfer.sent || totalResources(transfer) >= MIN_TRANSFER_TOTAL
        );
    }

    async function recoverFailedResourceRequest(group) {
        const freshById = await refreshRequestVillages(group);
        if(group.kinds.includes('relay') && !freshById.has(String(group.targetId))) throw new Error('Could not refresh relay receiver; recreate the plan.');
        if(group.transfers.some(e=>e.transfer.kind==='relay' && !e.transfer.respackOnlyReceiver) && !hasMarket(freshById.get(String(group.targetId)))) throw new Error('Relay Market no longer verified. Recreate the plan.');
        reconcilePlanForRefreshedRequest(group, freshById);
        renderPlan();

        const updatedGroup = groupTransfersByTarget(plan)
            .find(item => String(item.key) === String(group.key));

        return {
            originCount: new Set(group.transfers.map(entry => entry.transfer.sourceId)).size,
            updatedGroup
        };
    }

    function sanitizeSettings(raw) {
        raw = raw || {};
        const target = parseCoord(raw.targetCoord);
        const rawMappings = Array.isArray(raw.multiMintMappings) ? raw.multiMintMappings : [];
        const multiMintCount = clamp(
            Number(raw.multiMintCount) || rawMappings.length || DEFAULTS.multiMintCount,
            1,
            10
        );

        const multiMintMappings = [];
        for (let index = 0; index < multiMintCount; index++) {
            const mapping = rawMappings[index] || {};
            const parsedTarget = parseCoord(mapping.targetCoord);
            multiMintMappings.push({
                groupId: mapping.groupId !== undefined && mapping.groupId !== null ? String(mapping.groupId) : '',
                groupName: String(mapping.groupName || '').trim(),
                targetCoord: parsedTarget?.coord || String(mapping.targetCoord || '').trim()
            });
        }

        return {
            targetCoord: target?.coord || String(raw.targetCoord || '').trim(),
            directRadius: clamp(Number(raw.directRadius) || DEFAULTS.directRadius, 1, 100),
            keepWhPct: clamp(Number(raw.keepWhPct) || 0, 0, 99),
            triggerPct: clamp(Number(raw.triggerPct) || DEFAULTS.triggerPct, 1, 99),
            imbalanceGapPct: clamp(Number(raw.imbalanceGapPct) || DEFAULTS.imbalanceGapPct, 1, 99),
            safeCeilingPct: clamp(Number(raw.safeCeilingPct) || DEFAULTS.safeCeilingPct, 1, 99),
            respacksOptimizer: raw.respacksOptimizer === true,
            respackPct: clamp(Number(raw.respackPct) || DEFAULTS.respackPct, 1, 100),
            relayEnabled: raw.relayEnabled !== false,
            maxDistance: Math.max(0, Number(raw.maxDistance) || 0),
            multiMintEnabled: raw.multiMintEnabled === true,
            multiMintCount,
            multiMintMappings
        };
    }

    function getMultiMintMappingsFromUi() {
        const rows = Array.from(document.querySelectorAll('.twsr-multi-row'));
        return rows.map(row => {
            const groupSelect = row.querySelector('[data-twsr-multi-group]');
            const targetInput = row.querySelector('[data-twsr-multi-target]');
            const selectedOption = groupSelect?.selectedOptions?.[0];
            return {
                groupId: String(groupSelect?.value || ''),
                groupName: String(selectedOption?.dataset?.groupName || selectedOption?.textContent || '').trim(),
                targetCoord: String(targetInput?.value || '').trim()
            };
        });
    }

    function getSettingsFromUi() {
        return sanitizeSettings({
            targetCoord: document.querySelector('#strr-target')?.value,
            directRadius: document.querySelector('#strr-radius')?.value,
            keepWhPct: document.querySelector('#strr-keep')?.value,
            triggerPct: document.querySelector('#strr-trigger')?.value,
            imbalanceGapPct: document.querySelector('#strr-imbalance')?.value,
            safeCeilingPct: document.querySelector('#strr-safe')?.value,
            respacksOptimizer: Boolean(document.querySelector('#strr-respack-enabled')?.checked),
            respackPct: document.querySelector('#strr-respack-pct')?.value,
            relayEnabled: Boolean(document.querySelector('#strr-relay-enabled')?.checked),
            maxDistance: document.querySelector('#strr-max-distance')?.value,
            multiMintEnabled: Boolean(document.querySelector('#strr-multi-enabled')?.checked),
            multiMintCount: document.querySelector('#strr-multi-count')?.value,
            multiMintMappings: getMultiMintMappingsFromUi()
        });
    }

    function cloneVillage(v) {
        const wood = Number(v.wood) || 0;
        const stone = Number(v.stone) || 0;
        const iron = Number(v.iron) || 0;
        const incomingWood = Math.max(0, Number(v.incomingWood) || 0);
        const incomingStone = Math.max(0, Number(v.incomingStone) || 0);
        const incomingIron = Math.max(0, Number(v.incomingIron) || 0);

        return {
            ...v,
            wood,
            stone,
            iron,
            incomingWood,
            incomingStone,
            incomingIron,
            projected_wood: wood + incomingWood,
            projected_stone: stone + incomingStone,
            projected_iron: iron + incomingIron,
            warehouse: Number(v.warehouse),
            availableMerchants: Number(v.availableMerchants)
        };
    }

    async function resolveTarget(coord, sourceVillages = villages) {
        const parsed = parseCoord(coord);
        if (!parsed) throw new Error('Enter a valid target coordinate, for example 454|598.');

        const local = sourceVillages.find(v => v.coord === parsed.coord);
        if (local) {
            return {
                id: String(local.id),
                name: local.name,
                coord: local.coord,
                x: local.x,
                y: local.y
            };
        }

        const sitter = Number(game_data?.player?.sitter || 0) > 0;
        const sitterPart = sitter ? `t=${encodeURIComponent(game_data.player.id)}&` : '';
        const url = `game.php?${sitterPart}screen=api&ajax=target_selection&input=${encodeURIComponent(parsed.coord)}&type=coord`;
        const text = await fetchText(url, 'Target village lookup');
        let data;
        try {
            data = JSON.parse(text);
        } catch (_) {
            throw new Error('Target lookup returned an unexpected response.');
        }

        const village = data?.villages?.[0];
        if (!village) throw new Error(`No village found at ${parsed.coord}.`);

        return {
            id: String(village.id),
            name: village.name || parsed.coord,
            playerName: String(village.player_name || ''),
            coord: parsed.coord,
            x: Number(village.x ?? parsed.x),
            y: Number(village.y ?? parsed.y)
        };
    }

    // Exact direct-send logic: merchant capacity is first split according to
    // 28/30/25, then all three amounts are proportionally reduced whenever one
    // resource cannot support its share. This preserves the ratio on direct sends.
    function calculateDirectShipment(source, cfg) {
        if (cfg.respacksOptimizer) return calculateRespackMintShipment(source, cfg);
        const merchantCarry = Math.max(0, source.availableMerchants) * MERCHANT_CAPACITY;
        const leaveBehind = Math.floor(source.warehouse / 100 * cfg.keepWhPct);

        const local = {
            wood: Math.max(0, source.wood - leaveBehind),
            stone: Math.max(0, source.stone - leaveBehind),
            iron: Math.max(0, source.iron - leaveBehind)
        };

        let wood = merchantCarry * DIRECT_RATIO.wood;
        let stone = merchantCarry * DIRECT_RATIO.stone;
        let iron = merchantCarry * DIRECT_RATIO.iron;
        let scale = 1;

        if (wood > local.wood) {
            scale = wood > 0 ? local.wood / wood : 0;
            wood *= scale;
            stone *= scale;
            iron *= scale;
        }
        if (stone > local.stone) {
            scale = stone > 0 ? local.stone / stone : 0;
            wood *= scale;
            stone *= scale;
            iron *= scale;
        }
        if (iron > local.iron) {
            scale = iron > 0 ? local.iron / iron : 0;
            wood *= scale;
            stone *= scale;
            iron *= scale;
        }

        return {
            wood: Math.floor(Math.max(0, wood)),
            stone: Math.floor(Math.max(0, stone)),
            iron: Math.floor(Math.max(0, iron))
        };
    }

    // Mint villages must always receive exactly 28 wood : 30 clay : 25 iron.
    // Use whole 83-resource bundles so integer rounding never alters the ratio.
    // In respack mode the critical pass only sends enough balanced bundles to
    // cover the largest remaining pack-clearance deficit (if possible).
    // Relays may still move a single resource to relieve an overfilled village.
    function calculateRespackMintShipment(source, cfg, criticalOnly = false) {
        const available = respackAvailable(source, cfg);
        const merchantCarry = Math.max(0, source.availableMerchants) * MERCHANT_CAPACITY;
        const possibleBundles = Math.max(0, Math.floor(Math.min(
            merchantCarry / 83,
            available.wood / 28,
            available.stone / 30,
            available.iron / 25
        )));
        if (possibleBundles <= 0) return emptyResourceSet();

        let bundles = possibleBundles;
        if (criticalOnly) {
            const needed = Math.max(
                Math.ceil(respackExcess(source, cfg, 'wood') / 28),
                Math.ceil(respackExcess(source, cfg, 'stone') / 30),
                Math.ceil(respackExcess(source, cfg, 'iron') / 25)
            );
            bundles = Math.min(possibleBundles, needed);
        }
        return { wood: 28 * bundles, stone: 30 * bundles, iron: 25 * bundles };
    }

    function isExactMintRatio(amount) {
        const bundles = Number(amount.wood) / 28;
        return Number.isInteger(bundles) && bundles >= 0 &&
            Number(amount.stone) === bundles * 30 &&
            Number(amount.iron) === bundles * 25;
    }

    function fillAfter(source, amount) {
        const wh = Math.max(1, Number(source.warehouse) || 1);
        return Math.max(...RESOURCE_KEYS.map(key => {
            const after = Math.max(0, projectedValue(source, key) - (Number(amount[key]) || 0));
            return after / wh;
        }));
    }

    function classifyReceiver(village, cfg) {
        const threshold = cfg.triggerPct / 100;
        const safeCeiling = cfg.safeCeilingPct / 100;
        const gap = cfg.imbalanceGapPct / 100;
        const fill = maxProjectedFill(village);
        const hasMerchants = village.availableMerchants > 0;
        const isImbalanced = projectedImbalance(village) >= gap;

        if (fill < threshold && hasMerchants) return 5;
        if (fill < threshold) return 6;
        if (isImbalanced && hasMerchants) return 7;
        if (isImbalanced) return 8;
        if (fill < safeCeiling && hasMerchants) return 9;
        if (fill < safeCeiling) return 10;
        return 99;
    }

    function receiverPriorityLabel(priority) {
        const labels = {
            5: '<70% + merchants',
            6: '<70%',
            7: 'Imbalanced + merchants',
            8: 'Imbalanced',
            9: 'Safe room + merchants',
            10: 'Safe room'
        };
        return labels[priority] || 'Unavailable';
    }

    function receiverNeed(village, priority, cfg) {
        const threshold = cfg.triggerPct / 100;
        const safeCeiling = cfg.safeCeilingPct / 100;
        const wh = village.warehouse;
        const fill = maxProjectedFill(village);
        let ceiling;

        if (priority === 5 || priority === 6) {
            ceiling = threshold;
        } else if (priority === 7 || priority === 8) {
            ceiling = Math.min(safeCeiling, Math.max(threshold, fill));
        } else {
            ceiling = safeCeiling;
        }

        const need = {
            wood: Math.max(0, Math.floor(wh * ceiling - projectedValue(village, 'wood'))),
            stone: Math.max(0, Math.floor(wh * ceiling - projectedValue(village, 'stone'))),
            iron: Math.max(0, Math.floor(wh * ceiling - projectedValue(village, 'iron')))
        };
        if (!cfg.respacksOptimizer) return need;
        // Keep the original P5-P10 priority; enforce pack-safe receiver capacity.
        const protectedRoom = respackReceiverRoom(village, cfg);
        for (const key of RESOURCE_KEYS) need[key] = Math.min(need[key], protectedRoom[key]);
        return need;
    }

    function relayAvailable(source, cfg) {
        const keep = Math.floor(source.warehouse / 100 * cfg.keepWhPct);
        return {
            wood: Math.max(0, source.wood - keep),
            stone: Math.max(0, source.stone - keep),
            iron: Math.max(0, source.iron - keep)
        };
    }

    function usefulRelayAmount(source, target, priority, cfg, criticalOnly = false) {
        const available = relayAvailable(source, cfg);
        const need = receiverNeed(target, priority, cfg);
        const carry = source.availableMerchants * MERCHANT_CAPACITY;
        if (carry <= 0) return 0;

        let useful = 0;
        for (const key of RESOURCE_KEYS) {
            useful += Math.min(available[key], need[key],
                criticalOnly ? respackExcess(source, cfg, key) : Infinity);
        }
        return Math.min(carry, useful);
    }

    function allocateRelayShipment(source, target, priority, cfg, criticalOnly = false) {
        let carry = source.availableMerchants * MERCHANT_CAPACITY;
        const available = relayAvailable(source, cfg);
        const need = receiverNeed(target, priority, cfg);
        const amount = { wood: 0, stone: 0, iron: 0 };

        // Prioritize the source's fullest/most urgent resource first.
        // Receiver need still acts as a hard ceiling, so we relieve overflow risk
        // without overfilling the relay village.
        const order = [...RESOURCE_KEYS].sort((a, b) => {
            if (cfg.respacksOptimizer) {
                const urgency = respackExcess(source, cfg, b) - respackExcess(source, cfg, a);
                if (urgency !== 0) return urgency;
            }
            const sourceWh = Math.max(1, source.warehouse);
            const ar = Math.max(0, source[a]) / sourceWh;
            const br = Math.max(0, source[b]) / sourceWh;

            if (Math.abs(ar - br) > 0.000001) return br - ar;

            // If source fullness is equal, prefer the resource for which the
            // receiver has the largest safe deficit.
            if (need[a] !== need[b]) return need[b] - need[a];

            return RESOURCE_KEYS.indexOf(a) - RESOURCE_KEYS.indexOf(b);
        });

        for (const key of order) {
            if (carry <= 0) break;
            const send = Math.floor(Math.min(carry, available[key], need[key],
                criticalOnly ? respackExcess(source, cfg, key) : Infinity));
            if (send <= 0) continue;
            amount[key] = send;
            carry -= send;
        }

        return amount;
    }

    function applyOutgoing(source, amount) {
        const total = totalResources(amount);
        for (const key of RESOURCE_KEYS) {
            const sent = amount[key] || 0;
            source[key] -= sent;
            source[`projected_${key}`] = projectedValue(source, key) - sent;
        }
        const merchants = Math.ceil(total / MERCHANT_CAPACITY);
        source.availableMerchants = Math.max(0, source.availableMerchants - merchants);
        return merchants;
    }

    function applyIncoming(target, amount) {
        for (const key of RESOURCE_KEYS) {
            target[`projected_${key}`] = projectedValue(target, key) + (amount[key] || 0);
        }
    }

    function hasMarket(village) {
        return Number.isFinite(village?.totalMerchants) && village.totalMerchants > 0;
    }

    function hasNoMarket(village) {
        return village?.totalMerchants === 0;
    }

    async function resolveMintTarget(coord, sourceVillages, lookupCache) {
        const target = await resolveTarget(coord, sourceVillages);
        let local = sourceVillages.find(v => String(v.id) === String(target.id)) ||
            getVillageById(target.id);
        if (!hasMarket(local) && !hasNoMarket(local)) {
            if (!lookupCache.all) lookupCache.all = await loadVillageData('0');
            local = lookupCache.all.find(v => String(v.id) === String(target.id));
        }
        if (!local || (!hasMarket(local) && !hasNoMarket(local))) {
            throw new Error('Cannot verify own mint village Market at ' + target.coord + '. Check the target coordinate.');
        }
        return {...target, totalMerchants:local.totalMerchants};
    }

    function findRelayCandidate(source, state, finalTarget, allowedPriorities, cfg, criticalOnly = false) {
        const sourceToTarget = distance(source, finalTarget);
        const hopRadius = cfg.directRadius;

        const candidates = state
            .filter(candidate => String(candidate.id) !== String(source.id) && String(candidate.id) !== String(finalTarget.id))
            .filter(candidate => hasMarket(candidate) || (criticalOnly && cfg.respacksOptimizer && hasNoMarket(candidate)))
            .map(candidate => {
                const hopDistance = distance(source, candidate);
                const candidateToTarget = distance(candidate, finalTarget);
                const priority = classifyReceiver(candidate, cfg);
                const useful = allowedPriorities.includes(priority)
                    ? usefulRelayAmount(source, candidate, priority, cfg, criticalOnly)
                    : 0;
                return { candidate, hopDistance, candidateToTarget, priority, useful };
            })
            .filter(item =>
                allowedPriorities.includes(item.priority) &&
                item.hopDistance <= hopRadius + 1e-9 &&
                item.candidateToTarget + 1e-9 < sourceToTarget &&
                item.useful >= MIN_TRANSFER_TOTAL
            )
            .sort((a, b) => {
                if (criticalOnly && hasMarket(a.candidate) !== hasMarket(b.candidate)) return hasMarket(a.candidate) ? -1 : 1;
                if (a.priority !== b.priority) return a.priority - b.priority;
                // "Closer to target at all times": among the same receiver tier,
                // first maximize progress toward the final target.
                if (Math.abs(a.candidateToTarget - b.candidateToTarget) > 0.000001) {
                    return a.candidateToTarget - b.candidateToTarget;
                }
                if (Math.abs(a.hopDistance - b.hopDistance) > 0.000001) {
                    return a.hopDistance - b.hopDistance;
                }
                return b.useful - a.useful;
            });

        return candidates[0] || null;
    }

    function addDirectTransfer(transfers, source, finalTarget, rule, note, cfg) {
        const amount = calculateDirectShipment(source, cfg);
        const total = totalResources(amount);
        if (total < MIN_TRANSFER_TOTAL) return false;

        const sourceBefore = maxProjectedFill(source);
        const merchants = applyOutgoing(source, amount);
        const sourceAfter = maxProjectedFill(source);

        transfers.push({
            kind: 'direct',
            action: hasNoMarket(finalTarget) ? 'send' : 'request',
            rule,
            note,
            receiverPriority: null,
            receiverLabel: 'Final target',
            sourceId: source.id,
            sourceName: source.name,
            sourceCoord: source.coord,
            sourceToTarget: distance(source, finalTarget),
            targetId: finalTarget.id,
            targetName: finalTarget.name,
            targetCoord: finalTarget.coord,
            targetToFinal: 0,
            legDistance: distance(source, finalTarget),
            wood: amount.wood,
            stone: amount.stone,
            iron: amount.iron,
            total,
            merchants,
            sourceBeforePct: sourceBefore,
            sourceAfterPct: sourceAfter,
            sent: false
        });
        return true;
    }

    function routeThroughRelays(transfers, source, state, finalTarget, rule, allowedPriorities, cfg, criticalOnly = false) {
        let relayedSomething = false;
        let safety = 0;

        while (source.availableMerchants > 0 && totalResources(relayAvailable(source, cfg)) >= MIN_TRANSFER_TOTAL && safety++ < 100) {
            const choice = findRelayCandidate(source, state, finalTarget, allowedPriorities, cfg, criticalOnly);
            if (!choice) break;

            const sourceBefore = maxProjectedFill(source);
            const receiverBefore = maxProjectedFill(choice.candidate);
            const amount = allocateRelayShipment(source, choice.candidate, choice.priority, cfg, criticalOnly);
            const total = totalResources(amount);
            if (total < MIN_TRANSFER_TOTAL) break;

            const merchants = applyOutgoing(source, amount);
            applyIncoming(choice.candidate, amount);

            transfers.push({
                kind: 'relay',
                action: hasNoMarket(choice.candidate) ? 'send' : 'request',
                respackOnlyReceiver: hasNoMarket(choice.candidate),
                rule,
                note: receiverPriorityLabel(choice.priority),
                receiverPriority: choice.priority,
                receiverLabel: receiverPriorityLabel(choice.priority),
                sourceId: source.id,
                sourceName: source.name,
                sourceCoord: source.coord,
                sourceToTarget: distance(source, finalTarget),
                targetId: choice.candidate.id,
                targetName: choice.candidate.name,
                targetCoord: choice.candidate.coord,
                targetToFinal: distance(choice.candidate, finalTarget),
                legDistance: choice.hopDistance,
                wood: amount.wood,
                stone: amount.stone,
                iron: amount.iron,
                total,
                merchants,
                sourceBeforePct: sourceBefore,
                sourceAfterPct: maxProjectedFill(source),
                receiverBeforePct: receiverBefore,
                receiverAfterPct: maxProjectedFill(choice.candidate),
                sent: false
            });

            relayedSomething = true;
        }

        return relayedSomething;
    }

    // Respacks Optimizer adds pack-safe constraints to the original P1-P10 routing.
    // A selected X% pack really adds X% per resource. Planning intentionally reserves
    // X + 2 percentage points of free warehouse capacity per resource, to allow a
    // little room for production before the pack is opened. The UI still shows X%.
    function bufferedRespackPct(cfg) {
        return Math.min(100, Math.max(0, Number(cfg.respackPct) || 0) + RESPACK_SAFETY_BUFFER_PP);
    }

    function respackResourceCap(village, cfg) {
        // Round the protected pack space upward to avoid off-by-one spills.
        return Math.max(0, village.warehouse - Math.ceil(village.warehouse * bufferedRespackPct(cfg) / 100));
    }

    function respackReceiverLimit(village, cfg) {
        return Math.min(
            respackResourceCap(village, cfg),
            Math.floor(village.warehouse * cfg.safeCeilingPct / 100)
        );
    }

    function respackAvailable(source, cfg) {
        const keep = Math.floor(source.warehouse * cfg.keepWhPct / 100);
        return {
            wood: Math.max(0, source.wood - keep),
            stone: Math.max(0, source.stone - keep),
            iron: Math.max(0, source.iron - keep)
        };
    }

    // Existing and already-planned incoming transports consume capacity immediately
    // in the projection. They never count as stock available for outbound requests.
    function respackReceiverRoom(receiver, cfg) {
        const ceiling = respackReceiverLimit(receiver, cfg);
        return Object.fromEntries(RESOURCE_KEYS.map(key => [
            key, Math.max(0, ceiling - projectedValue(receiver, key))
        ]));
    }

    function respackExcess(source, cfg, key) {
        return Math.max(0, projectedValue(source, key) - respackResourceCap(source, cfg));
    }

    // Respack limits supplement normal P1-P10 routing below.
    // Mint villages intentionally remain excluded from receiver pack limits.

    function buildPlan(sourceVillages, finalTarget, cfg) {
        recordPlanningDiagnostics(sourceVillages, finalTarget, cfg);
        const state = sourceVillages.map(cloneVillage);
        const transfers = [];
        const threshold = cfg.triggerPct / 100;

        // Work from farthest to nearest so relay destinations closer to the target
        // are evaluated before their own outgoing send is planned.
        const sources = [...state]
            .filter(v => String(v.id) !== String(finalTarget.id) && v.availableMerchants > 0)
            .sort((a, b) => distance(b, finalTarget) - distance(a, finalTarget));

        // Direct-only mode: relay/radius logic is completely bypassed.
        // Every eligible village in the source group requests the maximum possible
        // direct shipment while preserving the exact 28/30/25 mint ratio.
        // Max distance is measured independently inside each source group.
        if (cfg.relayEnabled === false) {
            const maxDistance = Math.max(0, Number(cfg.maxDistance) || 0);

            for (const source of sources) {
                const distToTarget = distance(source, finalTarget);
                if (maxDistance > 0 && distToTarget > maxDistance + 1e-9) continue;

                addDirectTransfer(
                    transfers,
                    source,
                    finalTarget,
                    'DIRECT_ONLY',
                    maxDistance > 0
                        ? 'Relays disabled: direct only within ' + maxDistance + ' fields'
                        : 'Relays disabled: unlimited direct distance inside source group',
                    cfg
                );
            }

            transfers.sort((a, b) => {
                if (Math.abs(a.sourceToTarget - b.sourceToTarget) > 0.000001) {
                    return b.sourceToTarget - a.sourceToTarget;
                }
                return a.legDistance - b.legDistance;
            });

            return transfers;
        }

        for (const source of sources) {
            if (source.availableMerchants <= 0) continue;

            const distToTarget = distance(source, finalTarget);
            const beforeFill = maxProjectedFill(source);
            const hypotheticalDirect = calculateDirectShipment(source, cfg);
            const hypotheticalTotal = totalResources(hypotheticalDirect);
            if (hypotheticalTotal <= 0 && totalResources(relayAvailable(source, cfg)) <= 0) continue;

            const afterDirectFill = fillAfter(source, hypotheticalDirect);

            // Inside chosen field radius: always directly to final target.
            if (distToTarget <= cfg.directRadius + 1e-9) {
                addDirectTransfer(transfers, source, finalTarget, 'DIRECT', `Within ${cfg.directRadius} fields`, cfg);
                continue;
            }

            // Outside the direct radius, prefer a useful closer relay first.
            // The <50% side rule is now a DIRECT fallback rather than an override,
            // so distant villages do not bypass an available short relay route.
            if (afterDirectFill < SIDE_DIRECT_FLOOR) {
                const relayed = routeThroughRelays(
                    transfers,
                    source,
                    state,
                    finalTarget,
                    'SIDE',
                    [5, 6, 7, 8, 9, 10],
                    cfg
                );

                if (!relayed || source.availableMerchants > 0) {
                    addDirectTransfer(
                        transfers,
                        source,
                        finalTarget,
                        relayed ? 'SIDE' : 'DIRECT',
                        relayed
                            ? 'No more useful closer relay room -> direct remainder'
                            : 'Side rule fallback: no useful closer relay -> direct',
                        cfg
                    );
                }
                continue;
            }

            // P1/P2: outside direct radius, up to 18 fields, source currently > threshold.
            if (beforeFill > threshold && distToTarget <= MID_BAND_MAX + 1e-9) {
                if (afterDirectFill < threshold) {
                    addDirectTransfer(transfers, source, finalTarget, 'P1', `After direct: ${pct(afterDirectFill)} (<${cfg.triggerPct}%)`, cfg);
                } else {
                    const relayed = routeThroughRelays(transfers, source, state, finalTarget, 'P2', [5, 6], cfg);
                    if (!relayed || source.availableMerchants > 0) {
                        addDirectTransfer(transfers, source, finalTarget, 'P2', relayed ? 'No more P5/P6 room -> direct remainder' : 'No P5/P6 relay -> direct', cfg);
                    }
                }
                continue;
            }

            // P3/P4: 18-24 field band, source currently > threshold.
            if (beforeFill > threshold && distToTarget > MID_BAND_MAX && distToTarget <= FAR_BAND_MAX + 1e-9) {
                if (afterDirectFill >= SIDE_DIRECT_FLOOR && afterDirectFill < threshold) {
                    const relayed = routeThroughRelays(transfers, source, state, finalTarget, 'P3', [5, 6], cfg);
                    if (!relayed || source.availableMerchants > 0) {
                        addDirectTransfer(transfers, source, finalTarget, 'P3', relayed ? 'No more P5/P6 room -> direct remainder' : 'No P5/P6 relay -> direct', cfg);
                    }
                } else if (afterDirectFill >= threshold) {
                    const relayed = routeThroughRelays(transfers, source, state, finalTarget, 'P4', [5, 6], cfg);
                    if (!relayed || source.availableMerchants > 0) {
                        addDirectTransfer(transfers, source, finalTarget, 'P4', relayed ? 'No more P5/P6 room -> direct remainder' : 'No P5/P6 relay -> direct', cfg);
                    }
                } else {
                    addDirectTransfer(transfers, source, finalTarget, 'DIRECT', 'Side rule fallback', cfg);
                }
                continue;
            }

            // All other outside-radius origins use the full receiver ladder P5-P10.
            const relayed = routeThroughRelays(transfers, source, state, finalTarget, 'ROUTE', [5, 6, 7, 8, 9, 10], cfg);
            if (!relayed || source.availableMerchants > 0) {
                addDirectTransfer(transfers, source, finalTarget, relayed ? 'ROUTE' : 'DIRECT', relayed ? 'No more closer receiver room -> direct remainder' : 'No useful closer receiver -> direct', cfg);
            }
        }

        // Extra safety-only pass AFTER normal routing: forward just the resources
        // at risk when a pack is popped. Keep original P5-P10 receiver ranking.
        if (cfg.respacksOptimizer && cfg.relayEnabled) {
            for (const source of sources) {
                if (source.availableMerchants <= 0) continue;
                if (!RESOURCE_KEYS.some(key => respackExcess(source, cfg, key) > 0)) continue;
                routeThroughRelays(
                    transfers, source, state, finalTarget,
                    'RESPACK_SAFETY', [5, 6, 7, 8, 9, 10], cfg, true
                );
            }
        }

        // Display relays first so the user can move far resources inward before
        // using/refreshing closer villages. Within each type, farthest sources first.
        transfers.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'relay' ? -1 : 1;
            if (Math.abs(a.sourceToTarget - b.sourceToTarget) > 0.000001) return b.sourceToTarget - a.sourceToTarget;
            return a.legDistance - b.legDistance;
        });

        return transfers;
    }

    function getStyles() {
        return `
            #${SCRIPT_ID} {
                position: fixed;
                top: 72px;
                right: 28px;
                width: 1040px;
                max-width: 96vw;
                max-height: 88vh;
                z-index: 999999;
                border: 1px solid #8f6a2f;
                border-radius: 10px;
                background: #f7ead0;
                box-shadow: 0 16px 40px rgba(0,0,0,0.38);
                color: #2e2112;
                font-family: Verdana, Arial, sans-serif;
                font-size: 12px;
                overflow: hidden;
            }
            #${SCRIPT_ID} * { box-sizing: border-box; }
            #${SCRIPT_ID} .twsr-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 11px 13px;
                background: linear-gradient(180deg, #d8b776, #bd8f43);
                border-bottom: 1px solid #8f6a2f;
                cursor: move;
            }
            #${SCRIPT_ID} .twsr-title {
                display: flex;
                flex-direction: column;
                gap: 2px;
                font-weight: bold;
                font-size: 15px;
            }
            #${SCRIPT_ID} .twsr-subtitle {
                font-size: 11px;
                font-weight: normal;
                opacity: 0.82;
            }
            #${SCRIPT_ID} .twsr-close {
                width: 24px;
                height: 24px;
                border: 1px solid #7d510f;
                background: #fff4d5;
                color: #2f1b00;
                border-radius: 5px;
                cursor: pointer;
                font-weight: bold;
            }
            #${SCRIPT_ID} .twsr-body {
                padding: 12px;
                max-height: calc(88vh - 48px);
                overflow-y: auto;
            }
            #${SCRIPT_ID} .twsr-panel,
            #${SCRIPT_ID} .twsr-summary-panel {
                background: #fff7e5;
                border: 1px solid #d0ad6a;
                border-radius: 8px;
                padding: 10px;
                margin-bottom: 10px;
            }
            #${SCRIPT_ID} .twsr-settings-head {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                cursor: pointer;
                user-select: none;
            }
            #${SCRIPT_ID} .twsr-settings-head strong {
                font-size: 12px;
            }
            #${SCRIPT_ID} .twsr-settings-toggle {
                width: 24px;
                height: 22px;
                padding: 0;
                line-height: 18px;
                font-weight: bold;
            }
            #${SCRIPT_ID} .twsr-settings-content {
                margin-top: 9px;
            }
            #${SCRIPT_ID} .twsr-panel.twsr-collapsed {
                padding-top: 7px;
                padding-bottom: 7px;
            }
            #${SCRIPT_ID} .twsr-panel.twsr-collapsed .twsr-settings-content {
                display: none;
            }
            #${SCRIPT_ID} .twsr-mint-cards {
                display: grid;
                grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
                gap: 8px;
                margin-top: 8px;
            }
            #${SCRIPT_ID} .twsr-mint-card {
                padding: 9px;
                border: 1px solid #c8a765;
                border-radius: 8px;
                background: #fffaf0;
                box-shadow: 0 1px 0 rgba(0,0,0,0.08);
                min-width: 0;
            }
            #${SCRIPT_ID} .twsr-mint-card-head {
                display: flex;
                align-items: flex-start;
                justify-content: space-between;
                gap: 8px;
                padding-bottom: 7px;
                margin-bottom: 3px;
                border-bottom: 1px solid #ead8b3;
            }
            #${SCRIPT_ID} .twsr-mint-card-title {
                font-size: 13px;
                font-weight: bold;
                line-height: 1.2;
            }
            #${SCRIPT_ID} .twsr-mint-card-meta {
                font-size: 9px;
                opacity: 0.68;
                margin-top: 2px;
            }
            #${SCRIPT_ID} .twsr-mint-resource-row {
                padding: 7px 0;
                border-bottom: 1px solid #f0e1c2;
            }
            #${SCRIPT_ID} .twsr-mint-resource-row:last-child {
                border-bottom: 0;
                padding-bottom: 1px;
            }
            #${SCRIPT_ID} .twsr-mint-resource-top {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 8px;
                min-width: 0;
            }
            #${SCRIPT_ID} .twsr-mint-resource-main {
                display: flex;
                align-items: center;
                gap: 5px;
                min-width: 0;
            }
            #${SCRIPT_ID} .twsr-mint-resource-main img {
                width: 16px;
                height: 16px;
                flex: 0 0 auto;
            }
            #${SCRIPT_ID} .twsr-mint-resource-name {
                font-weight: bold;
                font-size: 11px;
            }
            #${SCRIPT_ID} .twsr-mint-resource-total {
                font-weight: bold;
                font-size: 12px;
                white-space: nowrap;
                flex: 0 0 auto;
            }
            #${SCRIPT_ID} .twsr-mint-resource-split {
                display: flex;
                justify-content: flex-end;
                gap: 5px;
                margin-top: 4px;
                font-size: 9px;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-mint-resource-split span {
                padding: 2px 5px;
                border: 1px solid #ead8b3;
                border-radius: 5px;
                background: rgba(255,255,255,0.55);
            }
            #${SCRIPT_ID} .twsr-mint-resource-split strong {
                font-size: 9px;
            }
            #${SCRIPT_ID} .twsr-rerun-card {
                display: flex;
                flex-direction: column;
                align-items: flex-start;
                gap: 4px;
                margin-top: 8px;
                padding: 8px 9px;
                border: 1px solid #c8a765;
                border-radius: 8px;
                background: #fffaf0;
            }
            #${SCRIPT_ID} .twsr-rerun-main {
                display: flex;
                align-items: flex-start;
                flex-wrap: wrap;
                gap: 8px;
            }
            #${SCRIPT_ID} .twsr-rerun-label {
                font-weight: bold;
                white-space: nowrap;
                padding-top: 4px;
            }
            #${SCRIPT_ID} .twsr-rerun-times {
                display: flex;
                flex-direction: column;
                align-items: flex-end;
                gap: 2px;
            }
            #${SCRIPT_ID} .twsr-rerun-server-time {
                font-size: 9px;
                opacity: 0.68;
                padding-right: 2px;
            }
            #${SCRIPT_ID} .twsr-rerun-checkpoints {
                display: flex;
                flex-wrap: wrap;
                gap: 5px;
            }
            #${SCRIPT_ID} .twsr-rerun-explainer {
                font-size: 9px;
                opacity: 0.72;
            }
            #${SCRIPT_ID} .twsr-rerun-pill {
                display: inline-flex;
                align-items: center;
                gap: 4px;
                padding: 4px 7px;
                border: 1px solid #d4bf8f;
                border-radius: 999px;
                background: #fff7e5;
                font-size: 11px;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-rerun-pill strong {
                font-size: 10px;
            }
            #${SCRIPT_ID} .twsr-finished {
                padding: 10px;
                border: 1px solid #9bc18e;
                border-radius: 8px;
                background: #dff0d8;
                margin-bottom: 10px;
            }
            #${SCRIPT_ID} .twsr-finished-title {
                font-size: 14px;
                font-weight: bold;
            }
            #${SCRIPT_ID} .twsr-grid {
                display: grid;
                grid-template-columns: repeat(3, minmax(0, 1fr));
                gap: 8px;
                align-items: end;
            }
            #${SCRIPT_ID} .twsr-label-row {
                display: flex;
                align-items: center;
                gap: 5px;
                margin-bottom: 4px;
            }
            #${SCRIPT_ID} .twsr-label {
                display: block;
                font-weight: bold;
                color: #3b2a18;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-hint {
                font-size: 10px;
                opacity: 0.72;
                margin-top: 3px;
                min-height: 13px;
            }
            #${SCRIPT_ID} .twsr-info-button {
                width: 16px;
                height: 16px;
                border: 1px solid #b99351;
                border-radius: 50%;
                background: #fffdf7;
                color: #6d4b18;
                cursor: pointer;
                font-size: 10px;
                line-height: 14px;
                padding: 0;
                font-weight: bold;
            }
            #${SCRIPT_ID} .twsr-input,
            #${SCRIPT_ID} .twsr-select {
                width: 100%;
                padding: 6px;
                border: 1px solid #b99351;
                border-radius: 5px;
                background: #fffdf7;
                color: #2f1b00;
                outline: none;
            }
            #${SCRIPT_ID} .twsr-input:focus,
            #${SCRIPT_ID} .twsr-select:focus {
                border-color: #7d510f;
                box-shadow: 0 0 0 2px rgba(125,81,15,0.16);
            }
            #${SCRIPT_ID} .twsr-mode-panel {
                margin-bottom: 10px;
                padding: 9px;
                border: 1px solid #d0ad6a;
                border-radius: 7px;
                background: #fffaf0;
            }
            #${SCRIPT_ID} .twsr-respack-options {
                margin: 7px 0 2px 22px;
                padding: 9px;
                border: 1px solid #d0ad6a;
                border-radius: 6px;
                background: #fff7e5;
            }
            #${SCRIPT_ID} .twsr-respack-options .twsr-input {
                max-width: 150px;
            }
            #${SCRIPT_ID} .twsr-respack-stats {
                padding: 8px 9px;
                margin: 8px 0;
                background: #fffaf0;
                border: 1px solid #c8a765;
                border-radius: 6px;
                font-size: 11px;
                line-height: 1.6;
            }
            #${SCRIPT_ID} .twsr-mode-row {
                display: flex;
                align-items: center;
                gap: 8px;
                flex-wrap: wrap;
            }
            #${SCRIPT_ID} .twsr-multi-config {
                margin-top: 9px;
                padding-top: 9px;
                border-top: 1px solid #ead8b3;
            }
            #${SCRIPT_ID} .twsr-multi-toolbar {
                display: grid;
                grid-template-columns: minmax(160px, 220px) 1fr;
                gap: 8px;
                align-items: end;
                margin-bottom: 8px;
            }
            #${SCRIPT_ID} .twsr-multi-row {
                display: grid;
                grid-template-columns: 52px minmax(180px, 1fr) minmax(150px, 190px);
                gap: 8px;
                align-items: end;
                padding: 7px 0;
                border-top: 1px solid #ead8b3;
            }
            #${SCRIPT_ID} .twsr-multi-row:first-child { border-top: 0; }
            #${SCRIPT_ID} .twsr-multi-index {
                font-weight: bold;
                padding-bottom: 7px;
            }
            #${SCRIPT_ID} .twsr-buttons {
                display: flex;
                flex-wrap: wrap;
                gap: 8px;
                margin-top: 10px;
            }
            #${SCRIPT_ID} .twsr-buttons .btn,
            #${SCRIPT_ID} .twsr-table .btn {
                cursor: pointer;
                border-radius: 5px;
            }
            #${SCRIPT_ID} .twsr-primary { font-weight: bold; }
            #${SCRIPT_ID} .twsr-scriptdata-note {
                margin-top: 8px;
                padding: 7px 8px;
                border: 1px solid #d0ad6a;
                border-radius: 6px;
                background: #fffaf0;
                font-size: 10px;
                line-height: 1.35;
                color: #4b3318;
            }
            #${SCRIPT_ID} .twsr-scriptdata-note code {
                font-family: monospace;
                font-size: 10px;
                background: rgba(255,255,255,0.75);
                border: 1px solid #ead8b3;
                border-radius: 3px;
                padding: 1px 3px;
            }
            #${SCRIPT_ID} .twsr-status {
                padding: 8px;
                margin: 9px 0;
                border: 1px solid #d0ad6a;
                background: #fff7e5;
                border-radius: 7px;
                line-height: 1.35;
            }
            #${SCRIPT_ID} .twsr-status-success { background: #dff0d8; border-color: #9bc18e; }
            #${SCRIPT_ID} .twsr-status-warn { background: #fff4d5; }
            #${SCRIPT_ID} .twsr-status-error { background: #f2dede; border-color: #c99a9a; }
            #${SCRIPT_ID} .twsr-section-title {
                margin-top: 12px;
                margin-bottom: 6px;
                font-weight: bold;
                font-size: 13px;
            }
            #${SCRIPT_ID} .twsr-table-wrap {
                max-height: 440px;
                overflow: auto;
                border: 1px solid #d0ad6a;
                border-radius: 8px;
                background: #fff7e5;
            }
            #${SCRIPT_ID} .twsr-table {
                border-collapse: separate;
                border-spacing: 0;
                width: 100%;
            }
            #${SCRIPT_ID} .twsr-table th {
                background: #d4ad69;
                border-bottom: 1px solid #b99351;
                border-right: 1px solid #b99351;
                padding: 7px 6px;
                text-align: center;
                position: sticky;
                top: 0;
                z-index: 1;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-table td {
                border-bottom: 1px solid #e1c999;
                border-right: 1px solid #ead8b3;
                padding: 7px 6px;
                text-align: center;
                background: #fffaf0;
                vertical-align: middle;
            }
            #${SCRIPT_ID} .twsr-table tr:nth-child(even) td { background: #f4e8cf; }
            #${SCRIPT_ID} .twsr-table tr.twsr-relay td { background: #fff3d8; }
            #${SCRIPT_ID} .twsr-table tr.twsr-direct td { background: #eef6e9; }
            #${SCRIPT_ID} .twsr-action-col {
                width: 112px;
                min-width: 112px;
                max-width: 112px;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-action-col .twsr-send-button {
                width: 96px;
                min-width: 96px;
                max-width: 96px;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-left { text-align: left !important; }
            #${SCRIPT_ID} .twsr-rule { font-weight: bold; white-space: nowrap; }
            #${SCRIPT_ID} .twsr-small { font-size: 10px; opacity: 0.76; line-height: 1.3; }
            #${SCRIPT_ID} .twsr-plan-count {
                display: inline-flex;
                align-items: baseline;
                gap: 5px;
                padding: 5px 8px;
                border: 1px solid #c8a765;
                border-radius: 6px;
                background: #fffaf0;
                margin-bottom: 2px;
            }
            #${SCRIPT_ID} .twsr-plan-count strong {
                font-size: 13px;
            }
            #${SCRIPT_ID} .twsr-request-resources {
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 9px;
                white-space: nowrap;
            }
            #${SCRIPT_ID} .twsr-request-resource {
                display: inline-flex;
                align-items: center;
                gap: 3px;
                font-weight: bold;
            }
            #${SCRIPT_ID} .twsr-request-resource img {
                width: 16px;
                height: 16px;
                display: block;
            }
            #${SCRIPT_ID} .twsr-empty {
                padding: 12px;
                background: #fff4d5;
                border: 1px solid #d0ad6a;
                border-radius: 8px;
                line-height: 1.45;
            }
            #${SCRIPT_ID} .twsr-footer {
                display: flex;
                justify-content: flex-end;
                align-items: center;
                margin-top: 10px;
                padding-top: 8px;
                border-top: 1px solid #d0ad6a;
                font-size: 11px;
                opacity: 0.78;
            }
            .twsr-info-overlay {
                position: fixed;
                inset: 0;
                z-index: 1000000;
                background: rgba(0,0,0,0.22);
                display: flex;
                align-items: center;
                justify-content: center;
                padding: 16px;
                font-family: Verdana, Arial, sans-serif;
                font-size: 12px;
            }
            .twsr-info-dialog {
                width: min(480px, 94vw);
                background: #fff7e5;
                border: 1px solid #8f6a2f;
                border-radius: 8px;
                box-shadow: 0 12px 35px rgba(0,0,0,0.35);
                color: #2e2112;
                overflow: hidden;
            }
            .twsr-info-head {
                display: flex;
                justify-content: space-between;
                align-items: center;
                padding: 9px 10px;
                background: linear-gradient(180deg, #d8b776, #bd8f43);
                border-bottom: 1px solid #8f6a2f;
                font-weight: bold;
            }
            .twsr-info-content { padding: 11px; line-height: 1.45; white-space: pre-line; }
            .twsr-info-close {
                width: 24px;
                height: 24px;
                border: 1px solid #7d510f;
                background: #fff4d5;
                color: #2f1b00;
                border-radius: 5px;
                cursor: pointer;
                font-weight: bold;
            }
            #${SCRIPT_ID}.twsr-compact { top: 8px; left: 5px; right: 5px; width: auto; max-width: none; max-height: calc(100vh - 100px); max-height: calc(100dvh - 100px - env(safe-area-inset-bottom, 0px)); }
            #${SCRIPT_ID}.twsr-compact .twsr-body { max-height: calc(100vh - 155px); max-height: calc(100dvh - 155px - env(safe-area-inset-bottom, 0px)); overscroll-behavior: contain; }
            #${SCRIPT_ID}.twsr-compact .twsr-header { cursor: default; }
            #${SCRIPT_ID}.twsr-compact .twsr-grid,
            #${SCRIPT_ID}.twsr-compact .twsr-mint-cards { grid-template-columns: 1fr; }
            #${SCRIPT_ID}.twsr-compact button { min-height: 40px; }
            #${SCRIPT_ID}.twsr-compact input, #${SCRIPT_ID}.twsr-compact select { font-size: 16px; max-width:100%; }
            #${SCRIPT_ID}.twsr-compact .twsr-multi-toolbar,
            #${SCRIPT_ID}.twsr-compact .twsr-multi-row { grid-template-columns: minmax(0, 1fr); align-items: start; gap: 8px; }
            #${SCRIPT_ID}.twsr-compact .twsr-multi-row > div,
            #${SCRIPT_ID}.twsr-compact .twsr-multi-toolbar > div { min-width: 0; max-width: 100%; }
            #${SCRIPT_ID}.twsr-compact .twsr-multi-index { padding-bottom: 0; }
            #${SCRIPT_ID}.twsr-compact .twsr-input,
            #${SCRIPT_ID}.twsr-compact .twsr-select { box-sizing: border-box !important; min-width: 0 !important; max-width: 100% !important; width: 100%; }
            #${SCRIPT_ID}.twsr-compact select { height: auto !important; min-height: 44px !important; line-height: 1.4 !important; padding: 8px 26px 8px 8px !important; }
            #${SCRIPT_ID}.twsr-compact [data-twsr-multi-target] { width: 100%; max-width: 180px !important; min-height: 40px; }
            #${SCRIPT_ID}.twsr-compact #strr-multi-count { max-width: 120px !important; }
            #${SCRIPT_ID} [hidden] { display:none !important; }
            #${SCRIPT_ID} .twsr-mode-switch { display:grid; grid-template-columns:1fr 1fr; gap:5px; margin-bottom:10px; }
            #${SCRIPT_ID} .twsr-mode-switch button { min-width:0; white-space:normal; padding:8px 4px; }
            #${SCRIPT_ID} .twsr-mode-switch button[aria-pressed="true"] { background:#79501e; color:white; box-shadow:inset 0 0 0 1px #59360f; }
            #${SCRIPT_ID} .twsr-ext-summary {margin:8px 0; font-variant-numeric:tabular-nums;}
            #${SCRIPT_ID} .twsr-ext-recipient {display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:20px;height:20px;}
            #${SCRIPT_ID} .twsr-ext-summary-label {line-height:18px;height:18px;}
            #${SCRIPT_ID} #ext-counts {line-height:20px;height:20px;white-space:nowrap;}
            #${SCRIPT_ID} #ext-status {box-sizing:border-box;height:44px;line-height:20px;overflow:auto;overflow-wrap:anywhere;}
            #${SCRIPT_ID} .twsr-ext-totals {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;align-items:center;height:26px;line-height:20px;font-variant-numeric:tabular-nums;}
            #${SCRIPT_ID} .twsr-ext-totals b {font-size:clamp(10px,2.7vw,13px);letter-spacing:-.25px;}
            #${SCRIPT_ID} .twsr-body {overflow-anchor:none;}
            #${SCRIPT_ID} .twsr-ext-totals > span {display:flex;align-items:center;gap:3px;white-space:nowrap;min-width:0;overflow:auto;scrollbar-width:none;}
            #${SCRIPT_ID} .twsr-ext-totals img {flex-shrink:0;}
            #${SCRIPT_ID} .twsr-ext-totals img {width:16px;height:16px;object-fit:contain;vertical-align:middle;}
            #${SCRIPT_ID} .twsr-ext-line { display:grid; grid-template-columns:26px minmax(0,1.1fr) minmax(0,.55fr) minmax(0,1fr) 90px; align-items:center; gap:4px; padding:5px 4px; font-size:12px; min-height:58px; box-sizing:border-box; }
            #${SCRIPT_ID} .twsr-ext-line > * { min-width:0; }
            #${SCRIPT_ID} .twsr-ext-line .twsr-ext-send { width:90px; min-width:90px; max-width:90px; height:48px; min-height:48px; box-sizing:border-box; font-size:13px; font-weight:bold; padding:4px 2px; white-space:nowrap; overflow:hidden; }
            #${SCRIPT_ID} .twsr-ext-line details[open] { grid-column:1/-1; grid-row:2; }
            #${SCRIPT_ID} .twsr-ext-line details[open] ~ strong:nth-child(2) {grid-column:2;grid-row:1;}
            #${SCRIPT_ID} .twsr-ext-line details[open] ~ span:nth-child(3) {grid-column:3;grid-row:1;}
            #${SCRIPT_ID} .twsr-ext-line details[open] ~ strong:nth-child(4) {grid-column:4;grid-row:1;}
            #${SCRIPT_ID} .twsr-ext-line details[open] ~ :last-child {grid-column:5;grid-row:1;}
            #${SCRIPT_ID} .twsr-ext-line .twsr-ext-state {font-size:10px;max-width:90px;overflow-wrap:anywhere;}
            #${SCRIPT_ID} .twsr-mobile-requests { border:1px solid #d0ad6a; border-radius:6px; overflow:hidden; }
            #${SCRIPT_ID} .twsr-mobile-request { border-bottom:1px solid #ead8b3; }
            #${SCRIPT_ID} .twsr-mobile-request:last-child { border-bottom:0; }
            #${SCRIPT_ID} .twsr-mobile-request-line { display:grid; grid-template-columns: minmax(24px,auto) minmax(0,1.1fr) minmax(0,.8fr) minmax(0,1fr) auto; align-items:center; gap:4px; padding:5px 4px; font-size:12px; position:relative; }
            #${SCRIPT_ID} .twsr-mobile-request-line > * { min-width:0; }
            #${SCRIPT_ID} .twsr-mobile-request-line > span { font-size:11px; }
            #${SCRIPT_ID} .twsr-mobile-request-line .twsr-send-button { min-height:36px; font-size:12px; padding:4px 6px; white-space:nowrap; width:auto; }
            #${SCRIPT_ID} .twsr-mobile-request-line details[open] { grid-column:1/-1; grid-row:2; }
            #${SCRIPT_ID} .twsr-mobile-request-line details[open] ~ strong:nth-child(2) { grid-column:2; grid-row:1; }
            #${SCRIPT_ID} .twsr-mobile-request-line details[open] ~ span { grid-column:3; grid-row:1; }
            #${SCRIPT_ID} .twsr-mobile-request-line details[open] ~ strong:nth-child(4) { grid-column:4; grid-row:1; }
            #${SCRIPT_ID} .twsr-mobile-request-line details[open] ~ button { grid-column:5; grid-row:1; }
            #${SCRIPT_ID} .twsr-mobile-request-details { font-size:12px; padding:6px; overflow-wrap:anywhere; }
            #${SCRIPT_ID}.twsr-compact .twsr-table-wrap { max-height:none; overflow:visible; }
            #${SCRIPT_ID}.twsr-compact .twsr-table, #${SCRIPT_ID}.twsr-compact #ext-output table { display:block; width:100%; }
            #${SCRIPT_ID}.twsr-compact .twsr-table thead, #${SCRIPT_ID}.twsr-compact #ext-output thead { display:none; }
            #${SCRIPT_ID}.twsr-compact .twsr-table tbody, #${SCRIPT_ID}.twsr-compact #ext-output tbody { display:block; }
            #${SCRIPT_ID}.twsr-compact .twsr-table tr, #${SCRIPT_ID}.twsr-compact #ext-output tr { display:grid; grid-template-columns:1fr 1fr; border:1px solid #d0ad6a; border-radius:8px; margin:8px 0; overflow:hidden; }
            #${SCRIPT_ID}.twsr-compact .twsr-table td, #${SCRIPT_ID}.twsr-compact #ext-output td { display:block; white-space:normal; overflow-wrap:anywhere; text-align:left; min-width:0; width:auto; padding:8px; }
            #${SCRIPT_ID}.twsr-compact td[data-label]::before { content:attr(data-label); display:block; font-size:10px; opacity:.75; }
            #${SCRIPT_ID}.twsr-compact .twsr-table td:last-child, #${SCRIPT_ID}.twsr-compact #ext-output td:last-child { grid-column:1/-1; }
            #${SCRIPT_ID}.twsr-compact .twsr-action-col button, #${SCRIPT_ID}.twsr-compact #ext-output button { width:100%; }
            @media (max-width: 980px) {
                #${SCRIPT_ID} { top: 50px; left: 5px; right: 5px; width: auto; }
                #${SCRIPT_ID} .twsr-grid { grid-template-columns: 1fr 1fr; }
            }
            @media (max-width: 560px) {
                #${SCRIPT_ID} .twsr-grid { grid-template-columns: 1fr; }
                #${SCRIPT_ID} .twsr-mint-cards { grid-template-columns: 1fr; }
                #${SCRIPT_ID} .twsr-rerun-card { align-items: flex-start; flex-direction: column; }
                #${SCRIPT_ID} .twsr-rerun-checkpoints { justify-content: flex-start; }
            }
        `;
    }

    function setStatus(message, type) {
        const status = document.querySelector('#twsr-status');
        if (!status) return;
        status.textContent = message || '';
        status.className = 'twsr-status';
        if (type) status.classList.add('twsr-status-' + type);
        if(type==='error'){const d=document.querySelector('#twsr-diagnostics');if(d){d.hidden=false;d.open=true;}}
    }

    function makeDraggable(box, handle) {
        if (compactUi()) return;
        let dragging = false;
        let offsetX = 0;
        let offsetY = 0;

        handle.addEventListener('mousedown', function (event) {
            if (event.target.closest('.twsr-close')) return;
            dragging = true;
            const rect = box.getBoundingClientRect();
            offsetX = event.clientX - rect.left;
            offsetY = event.clientY - rect.top;
            box.style.left = rect.left + 'px';
            box.style.top = rect.top + 'px';
            box.style.right = 'auto';
            document.body.style.userSelect = 'none';
        });

        document.addEventListener('mousemove', function (event) {
            if (!dragging) return;
            box.style.left = (event.clientX - offsetX) + 'px';
            box.style.top = (event.clientY - offsetY) + 'px';
        });

        document.addEventListener('mouseup', function () {
            dragging = false;
            document.body.style.userSelect = '';
        });
    }

    function showInfoDialog(title, body) {
        document.querySelector('.twsr-info-overlay')?.remove();

        const overlay = document.createElement('div');
        overlay.className = 'twsr-info-overlay';
        overlay.innerHTML = `
            <div class="twsr-info-dialog">
                <div class="twsr-info-head">
                    <div>${escapeHtml(title)}</div>
                    <button type="button" class="twsr-info-close">x</button>
                </div>
                <div class="twsr-info-content">${escapeHtml(body)}</div>
            </div>
        `;

        overlay.querySelector('.twsr-info-close').addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', event => {
            if (event.target === overlay) overlay.remove();
        });
        document.body.appendChild(overlay);
    }

    function closeDialog() {
        document.getElementById(SCRIPT_ID)?.remove();
        document.getElementById(STYLE_ID)?.remove();
        document.querySelector('.twsr-info-overlay')?.remove();
        window.removeEventListener('keydown', handleEnterKeyDown, true);
        window.removeEventListener('keyup', handleEnterKeyUp, true);
        window.removeEventListener('blur', handleWindowBlur);
        window.twacticsSmartResourceSenderLoaded = false;
        delete window.twacticsSmartResourceSender;
    }

    function handleEnterKeyDown(event) {
        const isEnter = event.key === 'Enter' || event.which === 13;
        if (!isEnter) return;

        if (event.repeat || enterKeyHeld) {
            event.preventDefault();
            return;
        }

        const active = document.activeElement;
        if (!active || !active.matches?.('.twsr-send-button, [data-ext-send]') || !active.closest('#'+SCRIPT_ID)) return;
        if (active.disabled || sendLocked || active.closest('[hidden]')) return;

        enterKeyHeld = true;
        event.preventDefault();
        active.click();
    }

    function handleEnterKeyUp(event) {
        if (event.key === 'Enter' || event.which === 13) enterKeyHeld = false;
    }

    function handleWindowBlur() {
        enterKeyHeld = false;
    }

    function installEnterHandler() {
        window.removeEventListener('keydown', handleEnterKeyDown, true);
        window.removeEventListener('keyup', handleEnterKeyUp, true);
        window.removeEventListener('blur', handleWindowBlur);
        window.addEventListener('keydown', handleEnterKeyDown, true);
        window.addEventListener('keyup', handleEnterKeyUp, true);
        window.addEventListener('blur', handleWindowBlur);
    }

    function fieldHtml(id, label, value, hint, infoKey, type = 'number', attrs = '') {
        return `
            <div data-twsr-field="${escapeHtml(id)}">
                <div class="twsr-label-row">
                    <label class="twsr-label" for="${id}">${escapeHtml(label)}</label>
                    <button type="button" class="twsr-info-button" data-twsr-info="${escapeHtml(infoKey)}">?</button>
                </div>
                <input class="twsr-input" id="${id}" type="${type}" value="${escapeHtml(value)}" ${attrs}>
                <div class="twsr-hint">${escapeHtml(hint)}</div>
            </div>
        `;
    }

    function getGroupName(groupId, fallbackName = '') {
        const group = villageGroups.find(item => String(item.id) === String(groupId));
        const name = group?.name;
        if (name && !/^(?:Current group|Group\s+\d+)$/i.test(name)) return name;
        return fallbackName || name || (String(groupId) === '0' ? 'All villages' : 'Group ' + groupId);
    }

    function groupOptionsHtml(selectedId, selectedName) {
        const selectedKey = String(selectedId || '');
        const options = villageGroups.slice();

        if (selectedKey && !options.some(group => String(group.id) === selectedKey)) {
            options.push({
                id: selectedKey,
                name: selectedName || ('Group ' + selectedKey)
            });
        }

        let html = '<option value="">Select village group...</option>';
        options.forEach(group => {
            const id = String(group.id);
            const name = getGroupName(id, id === selectedKey ? (selectedName || group.name) : group.name);
            html += '<option value="' + escapeHtml(id) + '" data-group-name="' + escapeHtml(name) + '"' +
                (id === selectedKey ? ' selected' : '') + '>' +
                escapeHtml(name) + ' (#' + escapeHtml(id) + ')</option>';
        });
        return html;
    }

    function renderMultiMintRows(mappings, count) {
        const container = document.querySelector('#strr-multi-rows');
        if (!container) return;

        const normalizedCount = clamp(Number(count) || DEFAULTS.multiMintCount, 1, 10);
        const currentMappings = Array.isArray(mappings) ? mappings : getMultiMintMappingsFromUi();
        let html = '';

        for (let index = 0; index < normalizedCount; index++) {
            const mapping = currentMappings[index] || {};
            html += `
                <div class="twsr-multi-row" data-multi-index="${index}">
                    <div class="twsr-multi-index">#${index + 1}</div>
                    <div>
                        <label class="twsr-label">Source group</label>
                        <select class="twsr-select" data-twsr-multi-group>
                            ${groupOptionsHtml(mapping.groupId, mapping.groupName)}
                        </select>
                        <div class="twsr-hint">Villages in this group send toward the selected mint village</div>
                    </div>
                    <div>
                        <label class="twsr-label">Mint village</label>
                        <input class="twsr-input" data-twsr-multi-target type="text"
                            value="${escapeHtml(mapping.targetCoord || '')}" placeholder="454|598">
                        <div class="twsr-hint">Final mint destination for this group</div>
                    </div>
                </div>
            `;
        }

        container.innerHTML = html;
    }

    function updateMultiMintUi() {
        const enabled = Boolean(document.querySelector('#strr-multi-enabled')?.checked);
        const config = document.querySelector('#strr-multi-config');
        const singleTarget = document.querySelector('[data-twsr-field="strr-target"]');
        if (config) config.style.display = enabled ? 'block' : 'none';
        if (singleTarget) singleTarget.style.display = enabled ? 'none' : '';
    }

    function updateRelayUi() {
        const enabled = Boolean(document.querySelector('#strr-relay-enabled')?.checked);
        const relayOnlyIds = ['strr-radius', 'strr-safe'];

        relayOnlyIds.forEach(id => {
            const field = document.querySelector('[data-twsr-field="' + id + '"]');
            if (field) field.style.display = enabled ? '' : 'none';
        });

        const maxDistanceField = document.querySelector('[data-twsr-field="strr-max-distance"]');
        if (maxDistanceField) maxDistanceField.style.display = enabled ? 'none' : '';
        updateRespackUi();
    }

    function updateRespackUi() {
        const enabled = Boolean(document.querySelector('#strr-respack-enabled')?.checked);
        const options = document.querySelector('#strr-respack-options');
        if (options) options.style.display = enabled ? 'block' : 'none';
        // In optimizer mode, overflow / receiver cap supersede regular
        // WH threshold and imbalance-based relay ranking.
        const relay = Boolean(document.querySelector('#strr-relay-enabled')?.checked);
        ['strr-trigger', 'strr-imbalance'].forEach(id => {
            const field = document.querySelector('[data-twsr-field="' + id + '"]');
            if (field) field.style.display = relay && !enabled ? '' : 'none';
        });
    }

    function refreshMultiMintGroupOptions() {
        const rows = Array.from(document.querySelectorAll('.twsr-multi-row'));
        rows.forEach(row => {
            const select = row.querySelector('[data-twsr-multi-group]');
            if (!select) return;
            const current = String(select.value || '');
            const currentText = select.selectedOptions?.[0]?.dataset?.groupName || select.selectedOptions?.[0]?.textContent || '';
            select.innerHTML = groupOptionsHtml(current, currentText);
            select.value = current;
        });
        const ext=document.querySelector('#ext-group');
        if(ext && !ext.disabled){const current=ext.value||getCurrentGroupId()||'0';ext.innerHTML=groupOptionsHtml(current,ext.selectedOptions?.[0]?.dataset?.groupName);ext.value=current;}
    }

    function getPlanningSettingsSignature(cfg) {
        const normalized = sanitizeSettings(cfg);
        // Group labels are mutable display data. Renaming must not invalidate routing by id.
        normalized.multiMintMappings = normalized.multiMintMappings.map(({groupName, ...mapping}) => mapping);
        return JSON.stringify(normalized);
    }

    function invalidatePlan(message = 'Settings changed. Create a new plan before requesting resources.') {
        plan = [];
        planRequestTotal = 0;
        completedRequestKeys.clear();
        planSettingsSignature = null;
        const output = document.querySelector('#strr-output');
        if (output) output.innerHTML = '<div class="twsr-empty">' + escapeHtml(message) + '</div>';
        setStatus(message, 'warn');
    }

    function persistUiSettings() {
        try {
            settings = getSettingsFromUi();
            saveSettings(settings);
            if (planSettingsSignature &&
                getPlanningSettingsSignature(settings) !== planSettingsSignature) {
                if (sendLocked) planDirtyDuringSend = true;
                else invalidatePlan();
            }
        } catch (error) {
        }
    }

    function setSettingsCollapsed(collapsed) {
        const panel = document.querySelector('#strr-settings-panel');
        const toggle = document.querySelector('#strr-settings-toggle');
        if (!panel || !toggle) return;

        panel.classList.toggle('twsr-collapsed', Boolean(collapsed));
        toggle.textContent = collapsed ? '+' : '−';
        toggle.setAttribute('aria-label', collapsed ? 'Expand settings' : 'Collapse settings');
    }

    function toggleSettingsCollapsed() {
        const panel = document.querySelector('#strr-settings-panel');
        if (!panel) return;
        setSettingsCollapsed(!panel.classList.contains('twsr-collapsed'));
    }

    function installExternalSender(box) {
        const panel = box.querySelector('#strr-external');
        const $ = selector => panel.querySelector(selector);
        const output = $('#ext-output');
        const status = $('#ext-status');
        let rows = [], target = null, busy = false, config = null;
        let recipientVerifiedAt = 0, recipientInvalid = false;
        const RECIPIENT_TTL_MS = 30000;
        const key = getWorldKey('twacticsExternalSenderSettings');
        const fields = ['ext-target','ext-group','ext-keep','ext-distance'];
        function groups(selectedId) {
            const select = $('#ext-group');
            const old = String(selectedId || select.value || getCurrentGroupId() || '0');
            select.innerHTML = groupOptionsHtml(old, select.value === old ? select.selectedOptions?.[0]?.dataset?.groupName : '');
            select.value = old;
        }
        groups();
        try {
            const saved = JSON.parse(localStorage.getItem(key) || '{}');
            if (saved['ext-group'] != null) groups(saved['ext-group']);
            fields.filter(id => id !== 'ext-group').forEach(id => { if (saved[id] != null) $('#' + id).value = saved[id]; });
        } catch (_) {}
        function lock(value) {
            busy = value;
            panel.querySelectorAll('input,select,button').forEach(el => el.disabled = value || (recipientInvalid && el.hasAttribute('data-ext-send')));
            box.querySelectorAll('[data-twsr-mode]').forEach(el=>el.disabled=value);
            box.querySelector('#strr-settings-panel').inert = value;
            box.querySelector('#strr-output').inert = value;
        }
        function focusExternalSend(preferred) {
            if (compactUi() || busy || recipientInvalid || panel.hidden) return;
            const next = preferred?.isConnected && !preferred.disabled
                ? preferred
                : output.querySelector('[data-ext-send]:not(:disabled)');
            if (next) next.focus({preventScroll:true});
        }
        function externalProgressText() {
            const confirmed = rows.filter(r=>r.state==='sent').length;
            const ready = rows.filter(r=>r.state==='ready').length;
            const other = rows.length-confirmed-ready;
            return 'Transfers to complete ('+confirmed+'/'+rows.length+')' +
                (other ? ' · '+other+' skipped or unconfirmed' : '');
        }
        function updateExternalSummary() {
            const totals=rows.filter(r=>r.state==='sent').reduce((a,r)=>addResourceSet(a,r.amount),emptyResourceSet());
            const confirmed=rows.filter(r=>r.state==='sent').length;
            for(const k of RESOURCE_KEYS){const el=$('[data-ext-total="'+k+'"]');if(el)el.textContent=fmt(totals[k]);}
            const counts=$('#ext-counts');if(counts)counts.textContent=externalProgressText();
            if(rows.length && confirmed===rows.length && !$('#ext-complete')){
                const done=document.createElement('p');done.id='ext-complete';done.textContent='All planned sends confirmed.';output.appendChild(done);
            }
        }
        function render() {
            if(!target) return;
            const totals = rows.filter(r => r.state === 'sent').reduce((a,r) => addResourceSet(a,r.amount), emptyResourceSet());
            const pending = rows.map((r,i)=>({r,i})).filter(({r})=>r.state!=='sent');
            let html = `<div class="twsr-ext-summary"><strong class="twsr-ext-recipient">${escapeHtml(target.playerName)} — ${escapeHtml(target.name)} (${escapeHtml(target.coord)})</strong><div class="twsr-ext-summary-label">Confirmed sent:</div><div class="twsr-ext-totals"><span title="Wood"><img src="/graphic/holz.png" alt="Wood"> <b data-ext-total="wood">${fmt(totals.wood)}</b></span> <span title="Clay"><img src="/graphic/lehm.png" alt="Clay"> <b data-ext-total="stone">${fmt(totals.stone)}</b></span> <span title="Iron"><img src="/graphic/eisen.png" alt="Iron"> <b data-ext-total="iron">${fmt(totals.iron)}</b></span></div><div id="ext-counts" aria-live="polite">${externalProgressText()}</div></div>`;
            if (!pending.length) { output.innerHTML=html+'<p>All planned sends confirmed.</p>';return; }
            if (compactUi()) {
                html += '<div class="twsr-mobile-requests">';
                pending.forEach(({r,i})=>{
                    const action=r.state==='ready'?`<button type="button" class="btn btn-confirm-yes twsr-ext-send" data-ext-send="${i}">Send</button>`:`<span class="twsr-ext-state">${escapeHtml(r.state)}</span>`;
                    html += `<div class="twsr-mobile-request"><div class="twsr-ext-line"><details><summary aria-label="Send details">${i+1}</summary><div class="twsr-mobile-request-details">Wood ${fmt(r.amount.wood)} · Clay ${fmt(r.amount.stone)} · Iron ${fmt(r.amount.iron)} · ${r.dist.toFixed(1)} fields</div></details><strong>${escapeHtml(r.source.coord)}</strong><span>${r.dist.toFixed(1)}</span><strong>${fmt(totalResources(r.amount))}</strong>${action}</div></div>`;
                });
                output.innerHTML=html+'</div>';
            } else {
                output.innerHTML=html+`<table class="vis" style="width:100%"><thead><tr><th>Source</th><th>Distance</th><th>Wood</th><th>Clay</th><th>Iron</th><th>Action</th></tr></thead><tbody>${pending.map(({r,i})=>`<tr><td>${escapeHtml(r.source.coord)}</td><td>${r.dist.toFixed(1)}</td><td>${fmt(r.amount.wood)}</td><td>${fmt(r.amount.stone)}</td><td>${fmt(r.amount.iron)}</td><td>${r.state==='ready'?`<button type="button" class="btn" data-ext-send="${i}">Send</button>`:escapeHtml(r.state)}</td></tr>`).join('')}</tbody></table>`;
            }
        }
        fields.forEach(id => $('#' + id).addEventListener('change', () => {
            rows = []; target = null; recipientVerifiedAt=0; recipientInvalid=false; output.innerHTML = ''; status.textContent = 'Create a new external plan.';
            try { localStorage.setItem(key, JSON.stringify(Object.fromEntries(fields.map(id => [id, $('#' + id).value])))); } catch (_) {}
        }));
        $('#ext-build').addEventListener('click', async () => {
            if (busy || sendLocked || box.querySelector('#strr-build').disabled || box.querySelector('#strr-refresh').disabled) return;
            lock(true); rows = []; target = null; recipientVerifiedAt=0; recipientInvalid=false; output.innerHTML = '';
            try {
                const coord = $('#ext-target').value.trim();
                if (!/^\d{1,3}\|\d{1,3}$/.test(coord)) throw new Error('Enter a valid target coordinate.');
                config = {group: $('#ext-group').value, keepWhPct: clamp(Number($('#ext-keep').value)||0,0,99), maxDistance: Math.max(0,Number($('#ext-distance').value)||0), respacksOptimizer:false};
                status.textContent = 'Loading source villages and recipient...';
                const sources = await loadVillageData(config.group);
                target = await resolveTarget(coord, []);
                if (!target.playerName || target.playerName === game_data.player.name || sources.some(v => v.id === target.id)) throw new Error('Choose a village owned by another player.');
                recipientVerifiedAt=performance.now();
                rows = sources.filter(v => v.id && v.id !== target.id).map(source => ({source, dist:distance(source,target), amount:calculateDirectShipment(source,config), state:'ready'})).filter(r => totalResources(r.amount)>=MIN_TRANSFER_TOTAL && (!config.maxDistance || r.dist<=config.maxDistance)).sort((a,b)=>a.dist-b.dist);
                render(); status.textContent = `${rows.length} individual sends planned. Recipient warehouse capacity is unknown.`;
            } catch(e) { status.textContent = e.message || String(e); } finally {
                lock(false);
                groups();
                focusExternalSend();
            }
        });
        async function refreshExternalSource(row) {
            const id=String(row.source.id);
            const sitter=Number(game_data?.player?.sitter||0)>0?'&t='+encodeURIComponent(game_data.player.id):'';
            const html=await fetchText('/game.php?village='+encodeURIComponent(id)+'&screen=market&mode=send'+sitter,'Refresh external source '+row.source.coord);
            const doc=new DOMParser().parseFromString(html,'text/html');
            // Verify current village from the page's embedded game data without executing it.
            let village=null;
            for(const script of doc.querySelectorAll('script:not([src])')){
                const text=script.textContent||'';
                const match=text.match(/(?:TribalWars\.updateGameData\s*\(|(?:var\s+)?game_data\s*=\s*)(\{[\s\S]*?\})\s*[);]/);
                if(!match)continue;
                try{const data=JSON.parse(match[1]);if(data.village){village=data.village;break;}}catch(_){}
            }
            const available=doc.querySelector('#market_merchant_available_count');
            const total=doc.querySelector('#market_merchant_total_count');
            const number=t=>/^\d[\d.,\s]*$/.test(cleanText(t))?parseNumber(t):null;
            const a=number(available?.textContent), t=number(total?.textContent);
            if(village && String(village.id)===id && a!==null && t!==null && a<=t &&
                [village.wood,village.stone,village.iron,village.storage_max].every(n=>Number.isFinite(Number(n))&&n!==null&&n!==''&&Number(n)>=0) && Number(village.storage_max)>0){
                return {...row.source,wood:Number(village.wood),stone:Number(village.stone),iron:Number(village.iron),warehouse:Number(village.storage_max),availableMerchants:a,totalMerchants:t};
            }
            // If the single-page format cannot be verified, retain the proven bulk parser.
            const fresh=(await loadVillageData(config.group)).find(v=>String(v.id)===id);
            if(!fresh)throw new Error('Source village no longer available.');
            return fresh;
        }
        function adjustExternalRow(row,fresh) {
            const available=calculateDirectShipment(fresh,config);
            const scale=Math.min(1,...RESOURCE_KEYS.filter(k=>row.amount[k]>0).map(k=>available[k]/row.amount[k]));
            const adjusted=Object.fromEntries(RESOURCE_KEYS.map(k=>[k,Math.floor(row.amount[k]*scale)]));
            if(totalResources(adjusted)<MIN_TRANSFER_TOTAL){row.state='Skipped: insufficient resources';status.textContent='Not enough resources remaining in '+row.source.coord+'.';return false;}
            const changed=RESOURCE_KEYS.some(k=>adjusted[k]!==row.amount[k]);
            row.amount=adjusted;row.source=fresh;
            if(changed)status.textContent='Resources changed. Review adjusted amounts and click Send again.';
            return !changed;
        }
        output.addEventListener('click', async e => {
            const button = e.target.closest('[data-ext-send]');
            if (!button || busy || sendLocked || box.querySelector('#strr-build').disabled || box.querySelector('#strr-refresh').disabled) return;
            const row = rows[Number(button.dataset.extSend)];
            if (!row || row.state !== 'ready' || recipientInvalid) return;
            const started=performance.now();let lookupMs=0,postMs=0,refreshMs=0,lookupCached=true;
            const scrollBody=box.querySelector(".twsr-body");
            const clickedY=button.getBoundingClientRect().top;
            const nextButton=Array.from(output.querySelectorAll("[data-ext-send]")).find(b=>Number(b.dataset.extSend)>Number(button.dataset.extSend));
            lock(true);
            try {
                if (!recipientVerifiedAt || performance.now()-recipientVerifiedAt>=RECIPIENT_TTL_MS) {
                    lookupCached=false;button.textContent='Checking...';const t=performance.now();
                    const recipient=await resolveTarget(target.coord,[]);lookupMs=performance.now()-t;
                    if(recipient.id!==target.id||recipient.playerName!==target.playerName){recipientInvalid=true;recipientVerifiedAt=0;throw new Error('Recipient changed. Recreate the plan.');}
                    recipientVerifiedAt=performance.now();
                }
                // A positive reserve requires live stock validation: the server
                // only enforces available resources, not the user's reserve.
                if(config.keepWhPct>0){button.textContent='Checking...';const t=performance.now();const fresh=await refreshExternalSource(row);refreshMs+=performance.now()-t;if(!adjustExternalRow(row,fresh))return;}
                if(performance.now()-recipientVerifiedAt>=RECIPIENT_TTL_MS){lookupCached=false;button.textContent='Checking...';const t=performance.now();const recipient=await resolveTarget(target.coord,[]);lookupMs+=performance.now()-t;if(recipient.id!==target.id||recipient.playerName!==target.playerName){recipientInvalid=true;recipientVerifiedAt=0;throw new Error('Recipient changed. Recreate the plan.');}recipientVerifiedAt=performance.now();}
                row.state='Unconfirmed — check market before retrying';
                villages = [];
                multiMintVillageSets = new Map();
                invalidatePlan('External send attempted. Refresh village data before creating an own-village plan.');
                button.textContent='Sending...';
                let response;
                try {
                    const t=performance.now();
                    try{response = await postMarketRequest(row.source.id,{target_id:target.id,...row.amount},'map_send');}finally{postMs=performance.now()-t;}
                } catch(e) {
                    // Only a resource rejection permits another manual attempt.
                    // Ambiguous network failures remain unconfirmed.
                    if(isResourceAvailabilityError(e) && (responseHasError(e)||responseHasError(e?.responseJSON))) {
                        button.textContent='Refreshing...';
                        status.textContent='Resource rejection. Refreshing '+row.source.coord+'...';
                        const t=performance.now();const fresh=await refreshExternalSource(row);refreshMs+=performance.now()-t;
                        row.state='ready';
                        const unchanged=adjustExternalRow(row,fresh);
                        if(unchanged)status.textContent='Resource data refreshed. Review the request and click Send again.';
                        return;
                    }
                    throw e;
                }
                if (!response || !(response.message || response.success)) throw new Error('No explicit success response. Check outgoing transports.');
                row.state='sent'; status.textContent='Transfer confirmed. '+rows.filter(r=>r.state==='ready').length+' sends remaining.';
            } catch(e) { status.textContent=String(getResponseMessage(e,e.message || 'Send failed. Check outgoing transports before retrying.')); } finally {
                const uiStart=performance.now();
                if(row.state==='sent'){
                    button.closest('.twsr-mobile-request, tr')?.remove();
                    updateExternalSummary();
                    if(nextButton && nextButton.isConnected && scrollBody){
                        const delta=nextButton.getBoundingClientRect().top-clickedY;
                        scrollBody.scrollTop+=delta;
                    }
                }else{render();}
                lock(false);
                // Only advance keyboard focus on a confirmed send. Failed or adjusted
                // requests remain for explicit review and a new manual action.
                if (row.state === 'sent') focusExternalSend(nextButton);
                platformDiagnostics.externalPerformance='Last external send: recipient '+(lookupCached?'cached':Math.round(lookupMs)+' ms')+' | refresh '+Math.round(refreshMs)+' ms | POST (incl. limiter) '+Math.round(postMs)+' ms | UI '+Math.round(performance.now()-uiStart)+' ms | total '+Math.round(performance.now()-started)+' ms';
                updateDiagnostics();
            }
        });
    }

    function renderShell() {
        mergeVillageGroupsFromDocument(document);
        document.getElementById(SCRIPT_ID)?.remove();
        document.getElementById(STYLE_ID)?.remove();

        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = getStyles();
        document.head.appendChild(style);

        const box = document.createElement('div');
        box.id = SCRIPT_ID;
        if (compactUi()) box.classList.add('twsr-compact');

        const infoText = {
            target: 'The mint village you ultimately want the resources to reach. Villages close enough will request resources directly into this village. Villages farther away can first move resources into relay villages that are closer to the mint. In normal single-target mode this field automatically starts as the village you are currently viewing.',
            radius: 'Used only when relays are enabled. It sets both the direct range and maximum relay-step distance. A village inside this distance requests directly to the mint; a farther village may use a shorter relay step toward the mint.',
            maxDistance: 'Used only when relays are disabled. Maximum direct distance from each origin village to its assigned mint village. Set 0 for unlimited distance. In Multiple mint villages mode this is applied separately inside each selected source group. In single-target mode it applies only to villages in the Tribal Wars group you are currently viewing.',
            keep: 'Protects this percentage of warehouse capacity for EACH resource in every origin. Example: with a 400,000 warehouse and Keep WH% = 10, the script keeps at least 40,000 wood, 40,000 clay and 40,000 iron in the origin before planning requests.',
            trigger: 'Controls when a village is treated as highly filled. WH% is based on the single fullest resource, not the average of all three. Example: with a 400,000 warehouse and threshold 70%, a village reaches the threshold as soon as wood, clay OR iron reaches 280,000.',
            imbalance: 'Controls when a potential relay village is considered resource-imbalanced. The script compares its fullest and emptiest resource as percentages of warehouse capacity. Example: 80% wood and 60% iron is a 20 percentage-point gap.',
            safe: 'Maximum projected fill allowed for any single resource in a relay receiver. Respacks Optimizer also reserves free space for the selected resource pack. Existing incoming transports are included.'
        };

        box.innerHTML = `
            <div class="twsr-header">
                <div class="twsr-title">
                    <span>${escapeHtml(SCRIPT_NAME + ' ' + SCRIPT_VERSION)}</span>
                    <span class="twsr-subtitle">Smart direct and relay routing for mint resources</span>
                </div>
                <button type="button" class="twsr-close">x</button>
            </div>
            <div class="twsr-body">
                <div class="twsr-mode-switch" role="group" aria-label="Resource sender mode"><button type="button" class="btn" data-twsr-mode="self" aria-pressed="true">Self Mint</button><button type="button" class="btn" data-twsr-mode="external" aria-pressed="false">Send to other player</button></div>
                <div id="strr-settings-panel" class="twsr-panel">
                    <div id="strr-settings-head" class="twsr-settings-head">
                        <strong>Settings</strong>
                        <button id="strr-settings-toggle" type="button" class="btn twsr-settings-toggle" aria-label="Collapse settings">−</button>
                    </div>
                    <div id="strr-settings-content" class="twsr-settings-content">
                    <div class="twsr-mode-panel">
                        <div class="twsr-mode-row">
                            <label>
                                <input id="strr-multi-enabled" type="checkbox" ${settings.multiMintEnabled ? 'checked' : ''}>
                                <strong>Multiple mint villages</strong>
                            </label>
                            <span class="twsr-small">Assign one Tribal Wars village group to each mint village. The setup is saved automatically per world.</span>
                        </div>
                        <div class="twsr-mode-row" style="margin-top:7px;">
                            <label>
                                <input id="strr-relay-enabled" type="checkbox" ${settings.relayEnabled ? 'checked' : ''}>
                                <strong>Enable relays</strong>
                            </label>
                            <span class="twsr-small">Off = direct only. Max distance controls the range; 0 = unlimited.</span>
                        </div>
                        <div class="twsr-mode-row" style="margin-top:7px;">
                            <label>
                                <input id="strr-respack-enabled" type="checkbox" ${settings.respacksOptimizer ? 'checked' : ''}>
                                <strong>Respacks Optimizer</strong>
                            </label>
                            <span class="twsr-small">Add pack-safe limits and overflow protection to normal routing.</span>
                        </div>
                        <div id="strr-respack-options" class="twsr-respack-options">
                            <label class="twsr-label" for="strr-respack-pct">Respack size (%)</label>
                            <input id="strr-respack-pct" class="twsr-input" type="number" min="1" max="100" step="1"
                                value="${escapeHtml(settings.respackPct)}">
                            <div class="twsr-hint">A ${escapeHtml(settings.respackPct)}% pack adds that percentage of each village's warehouse capacity to each resource. The optimizer plans transfers to leave room for the next pack.</div>
                            <div class="twsr-small">Uses original P1-P10 direct/relay priorities with pack-safe receiver limits. Overfilled resources move first and mint-bound sends keep exact 28:30:25 ratio. WH threshold and imbalance gap still apply. Incoming transports count toward pack safety.</div>
                        </div>
                        <div id="strr-multi-config" class="twsr-multi-config">
                            <div class="twsr-multi-toolbar">
                                <div>
                                    <label class="twsr-label" for="strr-multi-count">Number of mint villages</label>
                                    <input id="strr-multi-count" class="twsr-input" type="number" min="1" max="10" step="1"
                                        value="${escapeHtml(settings.multiMintCount)}">
                                    <div class="twsr-hint">1-10 mappings</div>
                                </div>
                                <div class="twsr-small">
                                    If selected groups overlap, a village is only used by the first mapping that contains it. This prevents the same village from being planned twice.
                                </div>
                            </div>
                            <div id="strr-multi-rows"></div>
                        </div>
                    </div>

                    <div class="twsr-grid">
                        ${fieldHtml('strr-target', 'Target village', settings.targetCoord, 'XXX|YYY', 'target', 'text', 'placeholder="454|598"')}
                        ${fieldHtml('strr-radius', 'Direct / relay radius', settings.directRadius, 'fields', 'radius', 'number', 'min="1" max="100" step="1"')}
                        ${fieldHtml('strr-max-distance', 'Max distance', settings.maxDistance, '0 = unlimited', 'maxDistance', 'number', 'min="0" step="1"')}
                        ${fieldHtml('strr-keep', 'Keep WH% behind', settings.keepWhPct, '% per resource', 'keep', 'number', 'min="0" max="99" step="1"')}
                        ${fieldHtml('strr-trigger', 'WH threshold', settings.triggerPct, '% fullest resource', 'trigger', 'number', 'min="1" max="99" step="1"')}
                        ${fieldHtml('strr-imbalance', 'Imbalance gap', settings.imbalanceGapPct, 'percentage points', 'imbalance', 'number', 'min="1" max="99" step="1"')}
                        ${fieldHtml('strr-safe', 'Safe receiver ceiling', settings.safeCeilingPct, '% fullest resource', 'safe', 'number', 'min="1" max="99" step="1"')}
                    </div>

                    <div class="twsr-buttons">
                        <button id="strr-build" type="button" class="btn twsr-primary">Create plan</button>
                        <button id="strr-refresh" type="button" class="btn">Refresh village data</button>
                    </div>

                    <div class="twsr-scriptdata-note">
                        <strong>User data:</strong> Supports <code>TribalWars.scriptData</code>. Settings are also saved locally per world. The expected JSON format is documented at the top of the script.
                    </div>
                    </div>
                </div>

                <div id="strr-external" class="twsr-panel" hidden>
                    <strong>Send to other player</strong>
                    <p>Separate direct-send plan. Mint ratio 28:30:25. Own-village settings are unchanged.</p>
                    <div class="twsr-grid">
                        <label>Target village <input id="ext-target" class="twsr-input" placeholder="XXX|YYY"></label>
                        <label>Source group <select id="ext-group" class="twsr-input"></select></label>
                        <label>Keep WH% behind <input id="ext-keep" class="twsr-input" type="number" min="0" max="99" value="0"></label>
                        <label>Max distance (0 = unlimited) <input id="ext-distance" class="twsr-input" type="number" min="0" value="0"></label>
                    </div>
                    <p><button id="ext-build" type="button" class="btn">Create external plan</button></p>
                    <div id="ext-status" aria-live="polite"></div><div id="ext-output"></div>
                </div>
                <details id="twsr-diagnostics" class="twsr-panel" hidden><summary>Platform diagnostics (read-only)</summary><button type="button" class="btn" id="twsr-copy-diagnostics">Copy diagnostics + status</button><span id="twsr-copy-result" role="status" style="margin-left:8px"></span><pre id="twsr-platform-diagnostics" style="white-space:pre-wrap;overflow-wrap:anywhere"></pre></details>
                <div id="twsr-status" class="twsr-status">Loading village data...</div>
                <div id="strr-output"></div>
                <div class="twsr-footer">Created by Twactics (zidrox) · <button type="button" id="twsr-toggle-diagnostics" style="border:0;background:transparent;color:inherit;text-decoration:underline;font:inherit;cursor:pointer;padding:0">Diagnostics</button></div>
            </div>
        `;

        document.body.appendChild(box);
        const modeButtons=[...box.querySelectorAll('[data-twsr-mode]')];
        modeButtons.forEach(button=>button.addEventListener('click',()=>{
            if(sendLocked || box.querySelector('#strr-build').disabled || box.querySelector('#strr-refresh').disabled || modeButtons.some(b=>b.disabled))return;
            const external=button.dataset.twsrMode==='external';
            box.querySelector('#strr-settings-panel').hidden=external;
            box.querySelector('#strr-output').hidden=external;
            box.querySelector('#twsr-status').hidden=external;
            box.querySelector('#strr-external').hidden=!external;
            modeButtons.forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
            if (!compactUi()) {
                const first = external
                    ? box.querySelector('#ext-output [data-ext-send]:not(:disabled)')
                    : box.querySelector('#strr-output .twsr-send-button:not(:disabled)');
                if (first) first.focus({preventScroll:true});
            }
        }));
        box.querySelector('#twsr-toggle-diagnostics').addEventListener('click',()=>{const d=box.querySelector('#twsr-diagnostics');d.hidden=!d.hidden;d.open=!d.hidden;if(!d.hidden)d.scrollIntoView({block:'nearest'});});
        box.querySelector('#twsr-copy-diagnostics').addEventListener('click', async () => {
            const value=(box.querySelector('#twsr-platform-diagnostics')?.textContent||'')+'\n\nStatus / error:\n'+(box.querySelector('#strr-external').hidden ? (box.querySelector('#twsr-status')?.textContent||'') : (box.querySelector('#ext-status')?.textContent||''));
            const feedback=box.querySelector('#twsr-copy-result');
            try {
                if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
                await navigator.clipboard.writeText(value);
                feedback.textContent='Copied';
            } catch (_) {
                const area=document.createElement('textarea');
                area.value=value; area.setAttribute('readonly',''); area.style.cssText='position:fixed;left:8px;top:8px;width:1px;height:1px;opacity:0;';
                box.appendChild(area); area.focus(); area.select(); area.setSelectionRange(0,value.length);
                let ok=false; try { ok=document.execCommand('copy'); } catch (_) {}
                if(ok){area.remove(); feedback.textContent='Copied';}
                else {area.style.cssText='width:100%;height:160px;font-size:16px;'; box.querySelector('#twsr-platform-diagnostics').after(area);area.focus();area.select();feedback.textContent='Select and copy manually';}
            }
        });
        updateDiagnostics();
        box.querySelector('.twsr-close').addEventListener('click', closeDialog);
        box.querySelector('#strr-settings-head').addEventListener('click', event => {
            event.preventDefault();
            toggleSettingsCollapsed();
        });
        box.querySelector('#strr-build').addEventListener('click', generateFromUi);
        box.querySelector('#strr-refresh').addEventListener('click', () => refreshData(true));

        renderMultiMintRows(settings.multiMintMappings, settings.multiMintCount);
        updateMultiMintUi();
        updateRelayUi();
        updateRespackUi();

        box.querySelector('#strr-relay-enabled').addEventListener('change', () => {
            updateRelayUi();
            persistUiSettings();
        });

        box.querySelector('#strr-respack-enabled').addEventListener('change', () => {
            updateRespackUi();
            persistUiSettings();
        });
        box.querySelector('#strr-respack-pct').addEventListener('change', () => {
            persistUiSettings();
            const hint = box.querySelector('#strr-respack-options .twsr-hint');
            if (hint) hint.textContent = 'A ' + settings.respackPct + '% pack adds ' +
                settings.respackPct + '% of warehouse capacity to every resource. ' +
                'The optimizer plans transfers to leave room for the next pack.';
        });

        box.querySelector('#strr-multi-enabled').addEventListener('change', () => {
            updateMultiMintUi();
            persistUiSettings();
        });

        box.querySelector('#strr-multi-count').addEventListener('change', event => {
            const existing = getMultiMintMappingsFromUi();
            const count = clamp(Number(event.target.value) || DEFAULTS.multiMintCount, 1, 10);
            event.target.value = String(count);
            renderMultiMintRows(existing, count);
            persistUiSettings();
        });

        box.querySelector('#strr-multi-rows').addEventListener('change', persistUiSettings);
        box.querySelector('#strr-multi-rows').addEventListener('input', persistUiSettings);
        box.querySelectorAll('[data-twsr-info]').forEach(button => {
            button.addEventListener('click', () => {
                const key = button.dataset.twsrInfo;
                const label = button.parentElement?.querySelector('.twsr-label')?.textContent || 'Information';
                showInfoDialog(label, infoText[key] || '');
            });
        });
        box.addEventListener('click', async event => {
            const button = event.target.closest('[data-strr-request-target]');
            if (!button) return;
            await executeTargetRequest(button.dataset.strrRequestTarget, button);
        });

        ['#strr-target', '#strr-radius', '#strr-max-distance', '#strr-keep', '#strr-trigger', '#strr-imbalance', '#strr-safe', '#strr-relay-enabled'].forEach(selector => {
            const input = box.querySelector(selector);
            if (!input) return;
            input.addEventListener('change', persistUiSettings);
        });

        makeDraggable(box, box.querySelector('.twsr-header'));
        installEnterHandler();
        installExternalSender(box);

        window.twacticsSmartResourceSender = {
            close: closeDialog,
            refresh: () => refreshData(true),
            createPlan: generateFromUi,
            getPlan: () => plan.slice(),
            getRequestGroups: () => groupTransfersByTarget(plan),
            getVillages: () => villages.slice(),
            getVillageGroups: () => villageGroups.slice(),
            getMultiMintTargets: () => multiMintTargets.slice()
        };
    }

    function validateMultiMintMappings(cfg) {
        const mappings = (cfg.multiMintMappings || []).slice(0, cfg.multiMintCount);
        if (!mappings.length) throw new Error('Add at least one multi-mint mapping.');

        const seenGroups = new Set();

        mappings.forEach((mapping, index) => {
            if (!mapping.groupId) {
                throw new Error('Select a source group for mint #' + (index + 1) + '.');
            }
            if (!parseCoord(mapping.targetCoord)) {
                throw new Error('Enter a valid mint coordinate for mint #' + (index + 1) + '.');
            }
            if (seenGroups.has(String(mapping.groupId))) {
                throw new Error('The same source group is selected more than once. Each group can only map to one mint village.');
            }
            seenGroups.add(String(mapping.groupId));
        });

        return mappings;
    }

    async function loadMultiMintVillageSets(cfg, showProgress = true) {
        const mappings = validateMultiMintMappings(cfg);
        const sets = new Map();
        const allVillages = [];
        const seenVillageIds = new Set();
        const overlapSkips = [];

        for (let index = 0; index < mappings.length; index++) {
            const mapping = mappings[index];
            if (showProgress) {
                setStatus(
                    'Loading group ' + (index + 1) + '/' + mappings.length + ': ' +
                    (getGroupName(mapping.groupId, mapping.groupName)) + '...',
                    'warn'
                );
            }

            const loaded = await loadVillageData(mapping.groupId);
            const assigned = [];

            loaded.forEach(village => {
                const key = String(village.id || village.coord);
                if (seenVillageIds.has(key)) {
                    overlapSkips.push({
                        villageId: village.id,
                        coord: village.coord,
                        skippedGroupId: mapping.groupId,
                        skippedGroupName: getGroupName(mapping.groupId, mapping.groupName),
                        reason: 'Village already assigned to an earlier multi-mint mapping'
                    });
                    return;
                }

                seenVillageIds.add(key);
                village.sourceGroupId = String(mapping.groupId);
                village.sourceGroupName = getGroupName(mapping.groupId, mapping.groupName);
                assigned.push(village);
                allVillages.push(village);
            });

            sets.set(String(mapping.groupId), assigned);
        }

        multiMintVillageSets = sets;
        multiMintOverlapSkips = overlapSkips;
        villages = allVillages;
        refreshMultiMintGroupOptions();

        return sets;
    }

    async function generateMultiMintPlan(cfg) {
        const mappings = validateMultiMintMappings(cfg);
        const sets = await loadMultiMintVillageSets(cfg, true);

        if (cfg.relayEnabled || cfg.respacksOptimizer) {
            setStatus('Loading existing incoming transports for safe planning...', 'warn');
            await refreshExistingIncomingForVillages(villages);
        }

        const combinedPlan = [];
        const targets = [];
        const marketLookupCache = {};

        for (let index = 0; index < mappings.length; index++) {
            const mapping = mappings[index];
            const groupVillages = sets.get(String(mapping.groupId)) || [];

            if (!groupVillages.length) {
                continue;
            }

            setStatus(
                'Planning mint ' + (index + 1) + '/' + mappings.length + ': ' +
                (getGroupName(mapping.groupId, mapping.groupName)) + ' -> ' + mapping.targetCoord + '...',
                'warn'
            );

            const target = await resolveMintTarget(mapping.targetCoord, groupVillages, marketLookupCache);
            const groupPlan = buildPlan(groupVillages, target, cfg);

            groupPlan.forEach(transfer => {
                transfer.multiMintIndex = index;
                transfer.sourceGroupId = String(mapping.groupId);
                transfer.sourceGroupName = getGroupName(mapping.groupId, mapping.groupName);
                transfer.finalTargetId = target.id;
                transfer.finalTargetCoord = target.coord;
                transfer.finalTargetName = target.name;
            });

            targets.push({
                index,
                groupId: String(mapping.groupId),
                groupName: getGroupName(mapping.groupId, mapping.groupName),
                target,
                villageCount: groupVillages.length,
                transferCount: groupPlan.length
            });

            combinedPlan.push(...groupPlan);
        }

        combinedPlan.sort((a, b) => {
            if (a.kind !== b.kind) return a.kind === 'relay' ? -1 : 1;
            if ((a.multiMintIndex || 0) !== (b.multiMintIndex || 0)) return (a.multiMintIndex || 0) - (b.multiMintIndex || 0);
            if (Math.abs(a.sourceToTarget - b.sourceToTarget) > 0.000001) return b.sourceToTarget - a.sourceToTarget;
            return a.legDistance - b.legDistance;
        });

        resolvedTarget = null;
        multiMintTargets = targets;
        plan = combinedPlan;
    }

    async function generateFromUi() {
        const output = document.querySelector('#strr-output');
        const buildButton = document.querySelector('#strr-build');
        if (sendLocked) {
            setStatus('Wait for the current request to finish before creating a new plan.', 'warn');
            return;
        }

        try {
            if (buildButton) buildButton.disabled = true;
            settings = getSettingsFromUi();
            settings = saveSettings(settings);
            platformDiagnostics.planning = [];
            const buildingSignature = getPlanningSettingsSignature(settings);
            planSettingsSignature = null;
            plan = [];
            planRequestTotal = 0;
            completedRequestKeys.clear();
            if (output) output.innerHTML = '';

            if (settings.multiMintEnabled) {
                setStatus('Loading configured groups and creating multi-mint routing plan...', 'warn');
                await generateMultiMintPlan(settings);
            } else {
                multiMintTargets = [];
                multiMintVillageSets = new Map();
                multiMintOverlapSkips = [];
                if (compactUi()) {
                    setStatus('Refreshing mobile production data...', 'warn');
                    villages = await loadVillageData();
                }

                if (settings.relayEnabled || settings.respacksOptimizer) {
                    setStatus('Loading existing incoming transports for safe planning...', 'warn');
                    await refreshExistingIncomingForVillages(villages);
                }

                setStatus('Resolving target village and creating routing plan...', 'warn');
                resolvedTarget = await resolveMintTarget(settings.targetCoord, villages, {});
                plan = buildPlan(villages, resolvedTarget, settings);
            }

            if (getPlanningSettingsSignature(getSettingsFromUi()) !== buildingSignature) {
                plan = [];
                throw new Error('Settings changed during planning. Create a new plan.');
            }
            planSettingsSignature = buildingSignature;
            planRequestTotal = groupTransfersByTarget(plan).length;
            planCreatedAtServerMs = getServerNowMs();
            if (settings.relayEnabled && plan.some(item => item.kind === 'relay')) {
                await ensureWorldSpeed();
            }

            setSettingsCollapsed(true);
            renderPlan();

            const targetCount = settings.multiMintEnabled ? multiMintTargets.length : 1;
            const requestCount = groupTransfersByTarget(plan).length;
            setStatus(
                'Plan ready: ' + requestCount + ' request(s) from ' +
                new Set(plan.map(item => item.sourceId)).size + ' origin village(s) toward ' +
                targetCount + ' mint target(s)' +
                (settings.relayEnabled
                    ? (settings.respacksOptimizer ? ' · Respacks ' + settings.respackPct + '% optimizer.' : '.')
                    : ' · direct only · max distance ' + (settings.maxDistance > 0 ? settings.maxDistance + ' fields.' : 'unlimited.')),
                'success'
            );
        } catch (error) {
            planSettingsSignature = null;
            plan = [];
            planRequestTotal = 0;
            completedRequestKeys.clear();
            setStatus(error && error.message ? error.message : String(error), 'error');
            if (output) output.innerHTML = '';
        } finally {
            if (buildButton) buildButton.disabled = false;
        }
    }

    function emptyResourceSummary() {
        return { wood: 0, stone: 0, iron: 0 };
    }

    function addTransferToResourceSummary(summary, transfer) {
        summary.wood += Math.max(0, Number(transfer.wood) || 0);
        summary.stone += Math.max(0, Number(transfer.stone) || 0);
        summary.iron += Math.max(0, Number(transfer.iron) || 0);
        return summary;
    }

    function getMintTargetDefinitions() {
        if (settings.multiMintEnabled) {
            return multiMintTargets.map(item => ({
                id: item.target.id,
                coord: item.target.coord,
                name: item.target.name,
                groupId: item.groupId,
                groupName: item.groupName
            }));
        }

        if (!resolvedTarget) return [];
        return [{
            id: resolvedTarget.id,
            coord: resolvedTarget.coord,
            name: resolvedTarget.name,
            groupId: '',
            groupName: ''
        }];
    }

    function transferBelongsToMint(transfer, target) {
        if (!settings.multiMintEnabled) return true;

        if (transfer.finalTargetId !== undefined && transfer.finalTargetId !== null) {
            return String(transfer.finalTargetId) === String(target.id);
        }

        return String(transfer.finalTargetCoord || '') === String(target.coord);
    }

    function buildMintResourceSplit(target, sentOnly = false) {
        const direct = emptyResourceSummary();
        const relay = emptyResourceSummary();

        plan.forEach(transfer => {
            if (sentOnly && !transfer.sent) return;
            if (!transferBelongsToMint(transfer, target) || transfer.respackOnlyReceiver) return;
            addTransferToResourceSummary(transfer.kind === 'relay' ? relay : direct, transfer);
        });

        return { direct, relay };
    }

    function mintResourceRowHtml(key, label, image, split) {
        const direct = Math.max(0, Number(split.direct[key]) || 0);
        const relay = Math.max(0, Number(split.relay[key]) || 0);
        const total = direct + relay;
        const directPct = total > 0 ? Math.round((direct / total) * 100) : 0;
        const relayPct = total > 0 ? 100 - directPct : 0;

        return `
            <div class="twsr-mint-resource-row">
                <div class="twsr-mint-resource-top">
                    <div class="twsr-mint-resource-main">
                        <img src="${image}" alt="${escapeHtml(label)}">
                        <span class="twsr-mint-resource-name">${escapeHtml(label)}</span>
                    </div>
                    <span class="twsr-mint-resource-total">${fmt(total)}</span>
                </div>
                <div class="twsr-mint-resource-split">
                    <span title="Share requested directly to the mint">Direct <strong>${directPct}%</strong></span>
                    <span title="Share staged through relay villages first">Relay <strong>${relayPct}%</strong></span>
                </div>
            </div>
        `;
    }

    function mintVillageCardsHtml(sentOnly = false) {
        const targets = getMintTargetDefinitions();

        return '<div class="twsr-mint-cards">' +
            targets.map((target, index) => {
                const split = buildMintResourceSplit(target, sentOnly);
                const meta = target.groupName
                    ? escapeHtml(target.groupName)
                    : escapeHtml(target.name || 'Mint village');

                return `
                    <div class="twsr-mint-card">
                        <div class="twsr-mint-card-head">
                            <div>
                                <div class="twsr-mint-card-title">${escapeHtml(target.coord)}</div>
                                <div class="twsr-mint-card-meta">${meta}</div>
                            </div>
                            ${targets.length > 1 ? '<div class="twsr-small">#' + (index + 1) + '</div>' : ''}
                        </div>
                        ${mintResourceRowHtml('wood', 'Wood', '/graphic/holz.png', split)}
                        ${mintResourceRowHtml('stone', 'Clay', '/graphic/lehm.png', split)}
                        ${mintResourceRowHtml('iron', 'Iron', '/graphic/eisen.png', split)}
                    </div>
                `;
            }).join('') +
        '</div>';
    }

    function getRelayArrivalCheckpoints(sentOnly = false) {
        const relays = plan.filter(transfer =>
            transfer.kind === 'relay' && !transfer.respackOnlyReceiver &&
            (!sentOnly || transfer.sent)
        );

        if (!relays.length) return [];

        const fallbackBase = planCreatedAtServerMs || getServerNowMs();
        const arrivals = relays.map(transfer => {
            const base = Number(transfer.sentAtServerMs) || fallbackBase;
            return Number(transfer.estimatedArrivalAtServerMs) || (base + estimateRelayTravelMs(transfer));
        }).sort((a, b) => a - b);

        return [
            { pct: 33, index: Math.max(0, Math.ceil(arrivals.length * 0.33) - 1) },
            { pct: 66, index: Math.max(0, Math.ceil(arrivals.length * 0.66) - 1) },
            { pct: 100, index: arrivals.length - 1 }
        ].map(item => ({
            pct: item.pct,
            arrival: arrivals[item.index]
        }));
    }

    function rerunScheduleHtml(sentOnly = false) {
        if (settings.relayEnabled === false) {
            return `
                <div class="twsr-rerun-card">
                    <div class="twsr-rerun-label">Direct-only mode</div>
                    <div class="twsr-small">No relay rerun needed · max distance ${settings.maxDistance > 0 ? settings.maxDistance + ' fields' : 'unlimited'}</div>
                </div>
            `;
        }

        const checkpoints = getRelayArrivalCheckpoints(sentOnly);

        if (!checkpoints.length) {
            return `
                <div class="twsr-rerun-card">
                    <div class="twsr-rerun-label">Run script again</div>
                    <div class="twsr-small">No relay step needed</div>
                </div>
            `;
        }

        return `
            <div class="twsr-rerun-card">
                <div class="twsr-rerun-main">
                    <div class="twsr-rerun-label">Run script again at:</div>
                    <div class="twsr-rerun-times">
                        <div class="twsr-rerun-checkpoints">
                            ${checkpoints.map(item =>
                                '<span class="twsr-rerun-pill" title="Estimated relay arrival based on world speed">' +
                                    '<strong>' + item.pct + '%</strong>' +
                                    '<span>~' + escapeHtml(formatServerClock(item.arrival)) + '</span>' +
                                '</span>'
                            ).join('')}
                        </div>
                        <div class="twsr-rerun-server-time">Server time</div>
                    </div>
                </div>
                <div class="twsr-rerun-explainer">33% / 66% / 100% = share of relay transports estimated to have arrived.</div>
            </div>
        `;
    }

    function getRespackReadinessStats() {
        if (!settings.respacksOptimizer) return null;
        const targetCoords = new Set(getMintTargetDefinitions().map(target => target.coord));
        const before = new Map();
        const after = new Map();
        villages.forEach(village => {
            // Mint targets collect resources on purpose, and are not treated as pack-ready sources.
            if (targetCoords.has(village.coord)) return;
            const state = cloneVillage(village);
            before.set(String(village.id), state);
            after.set(String(village.id), cloneVillage(village));
        });

        plan.forEach(transfer => {
            const source = after.get(String(transfer.sourceId));
            if (source) {
                for (const key of RESOURCE_KEYS) {
                    source[`projected_${key}`] = Math.max(0,
                        projectedValue(source, key) - Math.max(0, Number(transfer[key]) || 0));
                }
            }
            if (transfer.kind === 'relay') {
                const receiver = after.get(String(transfer.targetId));
                if (receiver) applyIncoming(receiver, transfer);
            }
        });

        function summarize(states) {
            let ready = 0;
            let readyForTwo = 0;
            let waste = 0;
            for (const village of states.values()) {
                // Waste reflects the real selected pack, not the internal reserve.
                const packAddition = Math.ceil(village.warehouse * settings.respackPct / 100);
                const protectedAddition = Math.ceil(village.warehouse * bufferedRespackPct(settings) / 100);
                let localWaste = 0;
                for (const key of RESOURCE_KEYS) {
                    localWaste += Math.max(0, projectedValue(village, key) + packAddition - village.warehouse);
                }
                waste += localWaste;
                // Readiness reflects the extra planning margin, including for two packs.
                if (RESOURCE_KEYS.every(key =>
                    projectedValue(village, key) + protectedAddition <= village.warehouse)) ready++;
                if (RESOURCE_KEYS.every(key =>
                    projectedValue(village, key) + 2 * protectedAddition <= village.warehouse)) {
                    readyForTwo++;
                }
            }
            return { ready, readyForTwo, waste };
        }
        return {
            count: before.size,
            before: summarize(before),
            after: summarize(after)
        };
    }

    function respackStatsHtml() {
        const stats = getRespackReadinessStats();
        if (!stats) return '';
        return `<div class="twsr-respack-stats">
            <strong>Respacks Optimizer · ${settings.respackPct}% pack</strong><br>
            <strong>Projected villages ready for 1 pack:</strong> ${stats.before.ready} → ${stats.after.ready} / ${stats.count}<br>
            <strong>Ready for 2 consecutive packs:</strong> ${stats.before.readyForTwo} → ${stats.after.readyForTwo} / ${stats.count}<br>
            <strong>Projected resources lost if popped:</strong> ${fmt(stats.before.waste)} → ${fmt(stats.after.waste)}<br>
            <span class="twsr-small">Relay receivers keep free space for the selected pack. Figures exclude mint targets and assume every planned request completes and transports arrive; production, later trades and merchant return times are not forecast. Refresh before popping.</span>
        </div>`;
    }

    function requestProgressText() {
        const completed = completedRequestKeys.size;
        const remaining = groupTransfersByTarget(plan).length;
        const skipped = Math.max(0, planRequestTotal - completed - remaining);
        return 'Transfers to complete (' + completed + '/' + planRequestTotal + ')' +
            (skipped ? ' · ' + skipped + ' skipped' : '');
    }

    function requestProgressHtml() {
        return '<div class="twsr-section-title" data-twsr-request-progress aria-live="polite">' +
            escapeHtml(requestProgressText()) + '</div>';
    }

    function updateRequestProgress() {
        const label = document.querySelector('#strr-output [data-twsr-request-progress]');
        if (label) label.textContent = requestProgressText();
    }

    function renderFinishedSummary() {
        const output = document.querySelector('#strr-output');
        if (!output) return;

        output.innerHTML = `
            <div class="twsr-finished">
                <div class="twsr-finished-title">Finished sending</div>
                ${requestProgressHtml()}
            </div>
            <div class="twsr-summary-panel">
                ${respackStatsHtml()}
                ${mintVillageCardsHtml(true)}
                ${rerunScheduleHtml(true)}
            </div>
        `;

        const skipped = Math.max(0, planRequestTotal - completedRequestKeys.size);
        setStatus(skipped ? 'Finished sending. '+skipped+' request(s) were skipped after resource refresh.' : 'Finished sending. All requests in this plan are complete.', skipped ? 'warn' : 'success');
        if (window.UI?.SuccessMessage) {
            UI.SuccessMessage('Finished sending.');
        }
    }

    function groupTransfersByTarget(transfers) {
        const groups = new Map();

        (transfers || []).forEach((transfer, transferIndex) => {
            if (!transfer || transfer.sent) return;

            const action = transfer.action === 'send' ? 'send' : 'request';
            const key = action === 'send' ? 'send-' + transfer.targetId + '-' + transfer.sourceId : String(transfer.targetId);
            if (!groups.has(key)) {
                groups.set(key, {
                    key, action, sourceId: action === 'send' ? transfer.sourceId : null,
                    targetId: transfer.targetId,
                    targetCoord: transfer.targetCoord,
                    targetName: transfer.targetName,
                    transfers: [],
                    wood: 0,
                    stone: 0,
                    iron: 0,
                    total: 0,
                    merchants: 0,
                    maxLegDistance: 0,
                    kinds: new Set(),
                    rules: new Set()
                });
            }

            const group = groups.get(key);
            group.transfers.push({ transfer, transferIndex });
            group.wood += transfer.wood || 0;
            group.stone += transfer.stone || 0;
            group.iron += transfer.iron || 0;
            group.total += transfer.total || 0;
            group.merchants += transfer.merchants || 0;
            group.maxLegDistance = Math.max(group.maxLegDistance, transfer.legDistance || 0);
            group.kinds.add(transfer.kind || 'direct');
            group.rules.add(transfer.rule || '');
        });

        return Array.from(groups.values()).map((group, index) => ({
            ...group,
            index,
            kinds: Array.from(group.kinds),
            rules: Array.from(group.rules).filter(Boolean)
        }));
    }

    function buildCallDataForRequestGroup(group) {
        const data = {};

        group.transfers.forEach(entry => {
            const transfer = entry.transfer;
            const sourceId = transfer.sourceId;

            const woodKey = 'resource[' + sourceId + '][wood]';
            const stoneKey = 'resource[' + sourceId + '][stone]';
            const ironKey = 'resource[' + sourceId + '][iron]';

            data[woodKey] = (data[woodKey] || 0) + Math.max(0, Math.round(transfer.wood || 0));
            data[stoneKey] = (data[stoneKey] || 0) + Math.max(0, Math.round(transfer.stone || 0));
            data[ironKey] = (data[ironKey] || 0) + Math.max(0, Math.round(transfer.iron || 0));
        });

        return data;
    }

    function getRequestGroupTypeLabel(group) {
        if (!group || !group.kinds || !group.kinds.length) return '';
        if (group.transfers.every(e=>e.transfer.respackOnlyReceiver)) return 'Respack';
        if (group.kinds.length === 1) {
            return group.kinds[0] === 'relay' ? 'Relay' : 'Direct';
        }
        return 'Direct + relay';
    }

    function requestResourcesHtml(resources) {
        return `
            <div class="twsr-request-resources">
                <span class="twsr-request-resource" title="Wood">
                    <img src="/graphic/holz.png" alt="Wood">
                    <span>${fmt(resources.wood)}</span>
                </span>
                <span class="twsr-request-resource" title="Clay">
                    <img src="/graphic/lehm.png" alt="Clay">
                    <span>${fmt(resources.stone)}</span>
                </span>
                <span class="twsr-request-resource" title="Iron">
                    <img src="/graphic/eisen.png" alt="Iron">
                    <span>${fmt(resources.iron)}</span>
                </span>
            </div>
        `;
    }

    function labelCompactRows(output) {
        if (!compactUi() || !output) return;
        output.querySelectorAll('table').forEach(table => {
            const labels = [...table.querySelectorAll('thead th')].map(th=>cleanText(th.textContent));
            table.querySelectorAll('tbody tr').forEach(row => [...row.cells].forEach((cell,i) => {
                if (labels[i]) cell.dataset.label = labels[i];
            }));
        });
    }

    function renderPlan() {
        const output = document.querySelector('#strr-output');
        if (!output) return;
        if (!resolvedTarget && !multiMintTargets.length) return;

        const direct = plan.filter(item => item.kind === 'direct');
        const relay = plan.filter(item => item.kind === 'relay');
        const uniqueSources = new Set(plan.map(item => item.sourceId)).size;
        const requestGroups = groupTransfersByTarget(plan);

        let html = `
            <div class="twsr-summary-panel">
                <div class="twsr-plan-count">
                    <strong>${requestGroups.length} ${requestGroups.some(g=>g.action==='send')?'transfers':'requests'}</strong>
                    <span class="twsr-small">in this plan &middot; ${uniqueSources} origins</span>
                </div>
                ${respackStatsHtml()}
                ${mintVillageCardsHtml(false)}
                ${rerunScheduleHtml(false)}
            </div>
        `;

        if (!plan.length) {
            output.innerHTML = html + requestProgressHtml() + '<div class="twsr-empty">No requestable resources were found with the current settings and merchant availability.</div>' + '<details open class="twsr-panel"><summary>Why is the plan empty?</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">' + escapeHtml([...platformDiagnostics.groups.values(), ...platformDiagnostics.planning].join('\n\n')) + '</pre></details>';
            return;
        }

        if (compactUi()) {
            html += requestProgressHtml() + '<div class="twsr-mobile-requests">';
            requestGroups.forEach((g,i)=>{
                const details=g.transfers.map(e=>{const t=e.transfer;return `<div>${escapeHtml(t.sourceCoord)} · ${fmt(t.wood)}/${fmt(t.stone)}/${fmt(t.iron)} · ${t.legDistance.toFixed(1)} fields</div>`;}).join('');
                html += `<div id="strr-group-row-${escapeHtml(String(g.key))}" class="twsr-mobile-request"><div class="twsr-mobile-request-line"><details><summary aria-label="Request details">${i+1}</summary><div class="twsr-mobile-request-details"><strong>${escapeHtml(g.targetName||g.targetCoord)}</strong><div>Wood ${fmt(g.wood)} · Clay ${fmt(g.stone)} · Iron ${fmt(g.iron)}</div><div>${g.merchants} merchants · ${g.maxLegDistance.toFixed(1)} fields</div>${details}</div></details><strong>${escapeHtml(g.targetCoord)}</strong><span>${escapeHtml(getRequestGroupTypeLabel(g))}</span><strong>${fmt(g.total)}</strong><button class="btn btn-confirm-yes twsr-send-button" data-strr-request-target="${escapeHtml(String(g.key))}">${g.action === "send" ? "Send" : "Request"}</button></div></div>`;
            });
            output.innerHTML=html+'</div>';return;
        }
        html += `
            ${requestProgressHtml()}
            <div class="twsr-table-wrap">
                <table class="twsr-table">
                    <thead>
                        <tr>
                            <th>#</th>
                            <th>Route</th>
                            <th>Destination</th>
                            <th>Origins</th>
                            <th>Distance</th>
                            <th>Resources</th>
                            <th>Total</th>
                            <th>Merch.</th>
                            <th class="twsr-action-col">Action</th>
                        </tr>
                    </thead>
                    <tbody>
        `;

        requestGroups.forEach((group, groupIndex) => {
            const originDetails = group.transfers.map(entry => {
                const transfer = entry.transfer;
                const routeLabel = transfer.respackOnlyReceiver ? 'Respack relief (no Market)' : transfer.kind === 'relay'
                    ? 'Relay toward mint'
                    : 'Direct';

                return '<div class="twsr-origin-line">' +
                    '<strong>' + escapeHtml(transfer.sourceCoord) + '</strong> ' +
                    '<span class="twsr-small">' + escapeHtml(transfer.sourceName) +
                    (transfer.sourceGroupName ? ' · ' + escapeHtml(transfer.sourceGroupName) : '') +
                    '</span><br>' +
                    '<span class="twsr-small">' +
                    escapeHtml(routeLabel) + ' &middot; ' +
                    fmt(transfer.wood) + '/' + fmt(transfer.stone) + '/' + fmt(transfer.iron) +
                    ' &middot; ' + transfer.legDistance.toFixed(1) + ' fields' +
                    '</span></div>';
            }).join('');

            html += `
                <tr id="strr-group-row-${escapeHtml(String(group.key))}" class="${group.kinds.includes('relay') ? 'twsr-relay' : 'twsr-direct'}">
                    <td>${groupIndex + 1}</td>
                    <td><strong>${escapeHtml(getRequestGroupTypeLabel(group))}</strong></td>
                    <td class="twsr-left">
                        <strong>${escapeHtml(group.targetCoord)}</strong>
                        <div class="twsr-small">${escapeHtml(group.targetName || (resolvedTarget && group.targetCoord === resolvedTarget.coord ? 'Final target' : 'Relay target'))}</div>
                    </td>
                    <td class="twsr-left">
                        <details>
                            <summary>${group.transfers.length} origin(s)</summary>
                            <div class="twsr-origin-list">${originDetails}</div>
                        </details>
                    </td>
                    <td>${group.maxLegDistance.toFixed(1)}</td>
                    <td>${requestResourcesHtml(group)}</td>
                    <td><strong>${fmt(group.total)}</strong></td>
                    <td>${group.merchants}</td>
                    <td class="twsr-action-col"><button class="btn btn-confirm-yes twsr-send-button" data-strr-request-target="${escapeHtml(String(group.key))}">${group.action === "send" ? "Send" : "Request"}</button></td>
                </tr>
            `;
        });

        html += '</tbody></table></div>';
        output.innerHTML = html;
        labelCompactRows(output);

        const firstButton = output.querySelector('.twsr-send-button:not(:disabled)');
        if (firstButton && !compactUi()) firstButton.focus();
    }

    async function executeTargetRequest(targetId, button) {
        const requestGroups = groupTransfersByTarget(plan);
        const group = requestGroups.find(item => String(item.key) === String(targetId));

        if (!group || !group.transfers.length) {
            renderPlan();
            return;
        }

        if (sendLocked) {
            return;
        }
        if (!planSettingsSignature ||
            getPlanningSettingsSignature(getSettingsFromUi()) !== planSettingsSignature) {
            invalidatePlan();
            return;
        }

        if (settings.respacksOptimizer) {
            const isMint = getMintTargetDefinitions().some(item => String(item.id) === String(group.targetId));
            if (isMint && (!isExactMintRatio(group) ||
                group.transfers.some(entry => !isExactMintRatio(entry.transfer)))) {
                const message = 'Blocked unsafe mint request: destination must receive wood/clay/iron in the exact 28:30:25 ratio. Recreate the plan.';
                setStatus(message, 'error');
                if (window.UI?.ErrorMessage) UI.ErrorMessage(message);
                return;
            }
        }

        sendLocked = true;
        const fields = Array.from(document.querySelectorAll(
            '#strr-settings-panel input, #strr-settings-panel select'
        ));
        const disabledBefore = fields.map(node => node.disabled);
        fields.forEach(node => { node.disabled = true; });
        document.querySelectorAll('.twsr-send-button').forEach(node => { node.disabled = true; });
        const oldText = button.textContent;
        button.textContent = group.action === 'send' ? 'Sending...' : 'Requesting...';

        setStatus(
            'Requesting ' + group.transfers.length + ' origin(s) into ' + group.targetCoord + '...',
            'warn'
        );

        const payload = group.action === 'send' ? {target_id:group.targetId,wood:group.wood,stone:group.stone,iron:group.iron} : buildCallDataForRequestGroup(group);
        let requestSucceeded = false;
        let requestRemovedByRecovery = false;

        try {
            const response = await postMarketRequest(group.action === 'send' ? group.sourceId : group.targetId, payload, group.action === 'send' ? 'map_send' : 'call');
            if(group.action === 'send' && (!response || !(response.message || response.success))) throw new Error('Send not confirmed. Check outgoing transports before retrying.');

            const sentAtServerMs = getServerNowMs();
            group.transfers.forEach(entry => {
                entry.transfer.sent = true;
                entry.transfer.sentAtServerMs = sentAtServerMs;
                if (entry.transfer.kind === 'relay') {
                    entry.transfer.estimatedArrivalAtServerMs =
                        sentAtServerMs + estimateRelayTravelMs(entry.transfer);
                }
            });

            const row = document.getElementById('strr-group-row-' + String(group.key));
            if (row) row.remove();

            const message = getResponseMessage(
                response,
                'Resources requested from ' + group.transfers.length + ' origin(s).'
            );


            requestSucceeded = true;
            completedRequestKeys.add(String(group.key));
            updateRequestProgress();
            setStatus(message, 'success');
            if (window.UI?.SuccessMessage) UI.SuccessMessage(message);
        } catch (error) {
            if (isResourceAvailabilityError(error) && (group.action !== 'send' || responseHasError(error) || responseHasError(error?.responseJSON))) {
                button.textContent = 'Refreshing...';
                setStatus('Not enough resources, refreshing resource data...', 'warn');

                try {
                    const recovery = await recoverFailedResourceRequest(group);

                    if (recovery.updatedGroup && recovery.updatedGroup.transfers.length) {
                        setStatus(
                            'Resource data refreshed for ' + recovery.originCount +
                            ' origin(s). The request was updated; continue with the plan.',
                            'success'
                        );
                    } else {
                        requestRemovedByRecovery = true;
                        setStatus(
                            'Resource data refreshed. This request no longer has enough requestable resources and was removed; continue with the next request.',
                            'warn'
                        );
                    }
                } catch (refreshError) {
                    button.textContent = oldText;
                    planSettingsSignature = null;
                    setStatus(
                        'Request failed and the affected villages could not be refreshed automatically. ' +
                        'Use Refresh village data before retrying.',
                        'error'
                    );

                    if (window.UI?.ErrorMessage) {
                        UI.ErrorMessage(
                            refreshError?.message ||
                            getResponseMessage(error, 'Could not refresh resource data.')
                        );
                    }
                }
            } else {
                button.textContent = oldText;
                if(group.action === 'send') planSettingsSignature = null;
                setStatus(
                    (group.action === 'send' ? 'Send failed or unconfirmed; check outgoing transports. Target ' : 'Request failed for ') + group.targetCoord + '. Refresh village data before retrying.',
                    'error'
                );

                if (window.UI?.ErrorMessage) {
                    UI.ErrorMessage(getResponseMessage(error, 'Could not request resources.'));
                }
            }
        } finally {
            sendLocked = false;
            fields.forEach((node, index) => { node.disabled = disabledBefore[index]; });
            document.querySelectorAll('.twsr-send-button').forEach(node => { node.disabled = false; });
            if (planDirtyDuringSend) {
                planDirtyDuringSend = false;
                invalidatePlan();
            } else {
                updateRequestProgress();
                const next = document.querySelector('.twsr-send-button:not(:disabled)');
                const pending = plan.some(item => !item.sent);
                if (next) { if (!compactUi()) next.focus(); }
                else if (pending) renderPlan();
                else if ((requestSucceeded || requestRemovedByRecovery) && planSettingsSignature) renderFinishedSummary();
                else {
                    renderPlan();
                    setStatus('Last request was not completed. Refresh village data and recreate the plan.', 'warn');
                }
            }
        }
    }

    async function refreshData(showMessage = false) {
        // Refresh is also a recovery path for any stale UI lock.
        sendLocked = false;
        document.querySelectorAll('.twsr-send-button').forEach(node => { node.disabled = false; });

        if (planSettingsSignature) invalidatePlan('Refreshing village data. Recreate the plan.');
        const build = document.querySelector('#strr-build');
        const refresh = document.querySelector('#strr-refresh');
        if (build) build.disabled = true;
        if (refresh) refresh.disabled = true;

        try {
            await discoverVillageGroups();
            refreshMultiMintGroupOptions();
            settings = getSettingsFromUi();
            settings = saveSettings(settings);

            if (compactUi() && (!showMessage || settings.multiMintEnabled || settings.targetCoord)) {
                if (showMessage) {
                    await generateFromUi();
                } else {
                    setStatus('Ready. Create a plan to load fresh village data.', 'success');
                }
                return;
            }
            if (settings.multiMintEnabled) {
                setStatus('Refreshing all configured multi-mint source groups...', 'warn');
                await loadMultiMintVillageSets(settings, true);
                setStatus(
                    'Loaded ' + villages.length + ' unique village(s) across ' +
                    settings.multiMintCount + ' configured mint group(s).',
                    'success'
                );
            } else {
                setStatus('Loading production data for the currently selected village group...', 'warn');
                villages = await loadVillageData();
                refreshMultiMintGroupOptions();
                setStatus('Loaded ' + villages.length + ' village(s). Enter the final target and create a plan.', 'success');
            }

            if (showMessage && window.UI?.SuccessMessage) {
                UI.SuccessMessage('Loaded ' + villages.length + ' villages.');
            }

            if (showMessage) {
                if (settings.multiMintEnabled || settings.targetCoord) {
                    await generateFromUi();
                }
            }
        } catch (error) {
            setStatus(error && error.message ? error.message : String(error), 'error');
            const output = document.querySelector('#strr-output');
            if (output) output.innerHTML = '';
        } finally {
            if (build) build.disabled = false;
            if (refresh) refresh.disabled = false;
        }
    }

    try {
        document.getElementById(SCRIPT_ID)?.remove();
        document.getElementById(STYLE_ID)?.remove();
        document.querySelector('.twsr-info-overlay')?.remove();

        window.twacticsSmartResourceSenderLoaded = false;

        renderShell();

        window.twacticsSmartResourceSenderLoaded = true;

        await refreshData(false);

        const createPlanButton = document.querySelector('#strr-build');
        if (createPlanButton && !createPlanButton.disabled && !compactUi()) createPlanButton.focus();

    } catch (error) {
        window.twacticsSmartResourceSenderLoaded = false;


        const message =
            SCRIPT_NAME +
            ' failed to start: ' +
            (error?.message || String(error));

        if (window.UI?.ErrorMessage) {
            UI.ErrorMessage(message);
        } else {
            alert(message);
        }
    }
})();