import { editManual } from './library-ops.js';
/**
 * memory-manager.js —— BB-Memory v9.4.5 记忆管理器
 *
 * 全屏覆盖弹窗，统一管理长期记忆、实时记忆、存档、时间线与归档。
 */

import {
    getNpcProfiles, addNpcProfile, updateNpcProfile, removeNpcProfile,
    getItems, addItem, updateItem, removeItem,
    getMilestones as getTimeline, addMilestone as addTimelineEntry, updateMilestone as updateTimelineEntry, removeMilestone as removeTimelineEntry,
    getTimeline as getTimelineThreads, upsertTimeline as upsertTimelineThread, removeTimeline as removeTimelineThread,
    getMemories, addMemory, updateMemory, removeMemory,
    getRealtimeMemories, addRealtimeMemory, updateRealtimeMemory,
    clearAllData, deleteByExchange, getMemoryStats, getSettings, updateSettings,
    exportMemories, updateFactContent, addHiddenNote, removeHiddenNote,
    isArchived, archiveEntry, restoreEntry,
} from './memory-store.js';
import {
    getCharacterId, listSlots, saveToSlot, loadFromSlot, createEmptySlot, deleteSlot, exportSlot, getRemoteSlotIndex,
    getCloudVectorSlot, pushSlotVectorsToCloud, pullCloudVectors, getSlotOwnerChatId,
} from './memory-slots.js';
import { realtimeFloorLabel, getScheduleDays, scheduleDayKey } from './realtime-schedule.js';
import { initializeUserStorage } from './user-storage.js';
import {
    MEMORY_TYPES, TRUTH_STATUS, HIDDEN_NOTE_TYPES, TIMELINE_STATUS, ITEM_STATUS,
    REALTIME_KINDS, REALTIME_SETTLE_STATES,
} from './memory-types.js';
import { NPC_TIERS, ITEM_TIERS, normalizeNpcTier, normalizeItemTier } from './entity-tiers.js';
import { attachEntryEmbedding } from './auto-generator.js';
import { markExchangeExtracted, hideExchange, unmarkExchangeProcessed, getExtractionFloorStatus } from './message-state.js';
import { fuzzyMemory, archiveMemory, restoreMemory } from './memory-maintainer.js';
import { mountInTopLayer, removeTopLayerElement } from './ui-top-layer.js';
import { compareEntriesByEventTime } from './event-time.js';
import { formatTimelineSummaryTime } from './timeline-display.js';

// ═══ 全局状态 ═══
let activeFilter = 'all';

// ST 主题、抽屉和第三方扩展可能使用百万级 z-index。编辑表单是管理器的
// 当前交互面，必须稳定处于最上层，否则会看得见却被下方管理器截获点击。
const MANAGER_FORM_OVERLAY_Z = 2147483000;
const MANAGER_FORM_POPUP_Z = 2147483001;

function closeManagerFormOverlays() {
    document.querySelectorAll('.bb-manager-form-overlay, .bb-form-overlay, .bb-thread-form-overlay')
        .forEach(element => { if (!element.classList.contains('bb-organization-overlay')) removeTopLayerElement(element); });
}

function applyManagerFormLayer(formOverlay) {
    if (!formOverlay) return;
    formOverlay.classList.add('bb-manager-form-overlay');
    formOverlay.style.setProperty('position', 'fixed', 'important');
    formOverlay.style.setProperty('inset', '0', 'important');
    formOverlay.style.setProperty('z-index', String(MANAGER_FORM_OVERLAY_Z), 'important');
    formOverlay.style.setProperty('pointer-events', 'auto', 'important');
    formOverlay.style.setProperty('isolation', 'isolate', 'important');
    const popup = formOverlay.querySelector('.bb-mem-form-popup');
    if (popup) {
        popup.style.setProperty('position', 'relative');
        popup.style.setProperty('z-index', String(MANAGER_FORM_POPUP_Z), 'important');
    }
}

export function createManagerFormOverlay(extraClass = '') {
    closeManagerFormOverlays();
    const formOverlay = document.createElement('div');
    formOverlay.className = ['bb-form-overlay', 'bb-manager-form-overlay', extraClass].filter(Boolean).join(' ');
    applyManagerFormLayer(formOverlay);
    mountInTopLayer(formOverlay);
    return formOverlay;
}

function normalizeConfirmResult(result) {
    if (result === true) return true;
    if (result === false || result === null || result === undefined) return false;
    if (typeof result === 'string') {
        const v = result.toLowerCase();
        if (['ok', 'yes', 'true', 'confirm', 'confirmed', 'affirmative'].includes(v)) return true;
        if (['cancel', 'cancelled', 'canceled', 'no', 'false', 'negative'].includes(v)) return false;
    }
    return !!result;
}

async function confirmManagerAction(title, message) {
    let ctx = null;
    try { ctx = SillyTavern.getContext(); } catch { /* ignore */ }

    if (typeof ctx?.Popup?.show?.confirm === 'function') {
        try {
            return normalizeConfirmResult(await ctx.Popup.show.confirm(title, message));
        } catch { /* fall through */ }
    }

    if (typeof ctx?.callPopup === 'function') {
        try {
            return normalizeConfirmResult(await ctx.callPopup(`[BB-Memory] ${title}\n${message}`, 'confirm'));
        } catch { /* fall through */ }
    }

    if (typeof confirm === 'function') {
        return confirm(`${title}\n${message}`);
    }
    return false;
}

// ═══ 入口 ═══

export async function openMemoryManager(chatId) {
    await initializeUserStorage({ verify:true });
    activeFilter = 'all';
    const existing = document.querySelector('.bb-mem-overlay');
    if (existing) existing.remove();

    // v8.7.1 加载地图数据
    let mapLocations = [];
    try {
        const { getLocations } = await import('./map-store.js');
        mapLocations = await getLocations(chatId);
    } catch { /* ignore */ }

    const [npc, items, timeline, memories, threads] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId), getTimelineThreads(chatId),
    ]);

    const overlay = document.createElement('div');
    overlay.className = 'bb-mem-overlay';
    overlay.innerHTML = buildManagerHTML(npc, items, timeline, memories, mapLocations, chatId, threads);
    document.body.appendChild(overlay);

    bindManagerEvents(overlay, chatId);
    overlay.querySelector('[data-action="organization"]').onclick = async () => {
        try { const { openMemoryOrganization } = await import('./memory-organization.js'); openMemoryOrganization(chatId, { onChange: async () => {
            if (!overlay.isConnected || String(SillyTavern.getContext().chatId) !== String(chatId)) return;
            await renderThreadPanel(overlay, chatId);
            await rerenderManagerList(overlay, chatId);
        } }); }
        catch (error) { showToast(error.message, 'error'); }
    };
    updateCurrentSlotBar(overlay, chatId);
}

// ═══ HTML 构建 ═══

function buildManagerHTML(npc, items, timeline, memories, mapLocations, chatId, threads = []) {
    const allEntries = [
        ...npc.map(e => ({ ...e, _pillar: 'npc' })),
        ...items.map(e => ({ ...e, _pillar: 'item' })),
        ...timeline.map(e => ({ ...e, _pillar: 'milestone', _timelineName: milestoneTimelineName(e, threads) })),
        ...memories.map(e => ({ ...e, _pillar: 'mem' })),
        ...(mapLocations || []).map(e => ({ ...e, _pillar: 'map', title: e.name, content: e.description, name: e.name })),
    ];

    const listHTML = allEntries.length
        ? allEntries.map(e => buildEntryItemHTML(e)).join('')
        : '<div class="bb-mem-empty">暂无记忆，点击上方按钮添加第一条记忆吧</div>';

    // v8.7.1 地图地点 datalist（供 location 字段下拉建议）
    const locNames = [...new Set((mapLocations || []).map(l => l.name).filter(Boolean))];
    const locDatalist = `<datalist id="bb-location-datalist">${locNames.map(n => `<option value="${escapeAttr(n)}">`).join('')}</datalist>`;

    return `
    <div class="bb-mem-popup">
    ${locDatalist}
        <div class="bb-mem-popup-header">
            <h3><i class="fa-solid fa-brain"></i> BB-Memory 记忆管理</h3>
            <span class="bb-mem-close" title="关闭">&times;</span>
        </div>

        <div class="bb-mgr-tabs">
            <button class="bb-mgr-tab active" data-tab="memories">
                <i class="fa-solid fa-list"></i> 记忆
            </button>
            <button class="bb-mgr-tab" data-tab="slots">
                <i class="fa-solid fa-floppy-disk"></i> 存档
            </button>
            <button class="bb-mgr-tab" data-tab="threads">
                <i class="fa-solid fa-timeline"></i> 时间线
            </button>
            <button class="bb-mgr-tab" data-tab="realtime">
                <i class="fa-solid fa-bolt"></i> 实时
            </button>
            <button class="menu_button" data-action="organization"><i class="fa-solid fa-broom"></i> 记忆整理</button>
            <button class="bb-mgr-tab" data-tab="dashboard">
                <i class="fa-solid fa-gauge-high"></i> 仪表盘
            </button>
            <button class="bb-mgr-tab" data-tab="categories">
                <i class="fa-solid fa-tags"></i> 分类
            </button>
            <button class="bb-mgr-tab" data-tab="warehouse">
                <i class="fa-solid fa-box-archive"></i> 归档仓库
            </button>
        </div>

        <!-- 记忆标签页 -->
        <div class="bb-mgr-panel" data-panel="memories">
            <div class="bb-current-slot-bar">
                <span><i class="fa-solid fa-floppy-disk"></i> 存档: <strong id="bb_current_slot_name">default</strong></span>
                <span>记忆: <strong id="bb_current_slot_count">0</strong> 条</span>
            </div>

            <div class="bb-mobile-controls-toggle">
                <button class="menu_button" id="bb_mgr_controls_toggle" type="button" aria-expanded="true" title="折叠或展开搜索和筛选">
                    <i class="fa-solid fa-chevron-up"></i> <span>折叠操作</span>
                </button>
            </div>

            <div class="bb-mem-controls" id="bb_mgr_controls">
            <div class="bb-mem-toolbar">
                <input type="text" class="bb-mem-search bb-input" placeholder="搜索..." id="bb_mgr_search" />
                <select id="bb_mgr_sort" class="bb-input" style="width:auto;min-width:120px;">
                    <option value="importance_desc">重要性 ↓</option>
                    <option value="importance_asc">重要性 ↑</option>
                    <option value="created_desc" selected>创建时间 ↓</option>
                    <option value="created_asc">创建时间 ↑</option>
                    <option value="updated_desc">修改时间 ↓</option>
                    <option value="updated_asc">修改时间 ↑</option>
                    <option value="floor_desc">楼层 ↓</option>
                    <option value="floor_asc">楼层 ↑</option>
                    <option value="event_time_asc">事件时间 ↑</option>
                    <option value="event_time_desc">事件时间 ↓</option>
                </select>
                <button class="menu_button bb-mem-toolbar-btn" id="bb_mgr_add">
                    <i class="fa-solid fa-plus"></i> 添加
                </button>
            </div>

            <div class="bb-mem-importance-filters">
                <label>记忆等级 <select id="bb_mgr_tier" class="bb-input"><option value="all">全部等级</option><option value="transient">瞬时 / 模糊</option><option value="stable">稳定</option><option value="core">核心</option><option value="eternal">永恒</option></select></label>
                <label>重要性至少 <input id="bb_mgr_importance" class="bb-input" type="number" min="0" max="100" value="0" step="1" /> %</label>
                <small>百分比筛选仅适用于记忆条目；等级可与类型、搜索叠加。</small>
            </div>
            <div class="bb-mem-type-filters" style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                <button class="menu_button bb-mem-type-filter active" data-type="all">
                    <i class="fa-solid fa-layer-group"></i> 全部
                </button>
                <button class="menu_button bb-mem-type-filter" data-type="mem">
                    <i class="fa-solid fa-brain"></i> 记忆
                </button>
                <button class="menu_button bb-mem-type-filter" data-type="npc">
                    <i class="fa-solid fa-user"></i> NPC
                </button>
                <button class="menu_button bb-mem-type-filter" data-type="item">
                    <i class="fa-solid fa-box"></i> 物品
                </button>
                <button class="menu_button bb-mem-type-filter" data-type="milestone">
                    <i class="fa-solid fa-clock"></i> 里程碑
                </button>
                <button class="menu_button bb-mem-type-filter" data-type="map">
                    <i class="fa-solid fa-map"></i> 地图
                </button>
                <span style="flex:1;"></span>
                <span class="bb-batch-count" id="bb_batch_count_label" style="display:none;font-size:0.8em;opacity:0.7;">已选 <strong id="bb_batch_count">0</strong> 条</span>
                <div id="bb_batch_menu" class="bb-batch-dropdown" style="position:relative;display:inline-block;">
                    <button class="menu_button" id="bb_batch_toggle" disabled>
                        <i class="fa-solid fa-list-check"></i> 批量编辑 ▾
                    </button>
                    <div class="bb-batch-dropdown-content" style="display:none;position:absolute;right:0;top:100%;z-index:10;background:var(--SmartThemeChatTintColor,#1e1e2e);border:1px solid var(--SmartThemeBorderColor,#444);border-radius:8px;padding:4px;min-width:140px;box-shadow:0 4px 12px rgba(0,0,0,0.3);">
                        <button class="menu_button" id="bb_batch_select_all" style="display:block;width:100%;text-align:left;margin:1px 0;">全选</button>
                        <button class="menu_button" id="bb_batch_deselect_all" style="display:block;width:100%;text-align:left;margin:1px 0;">取消全选</button>
                        <hr style="margin:2px 0;border-color:var(--SmartThemeBorderColor,#444);" />
                        <button class="menu_button" id="bb_batch_delete" style="display:block;width:100%;text-align:left;color:#f44336;margin:1px 0;" disabled>
                            <i class="fa-solid fa-trash"></i> 删除选中
                        </button>
                        <button class="menu_button" id="bb_batch_archive" style="display:block;width:100%;text-align:left;margin:1px 0;" disabled>
                            <i class="fa-solid fa-box-archive"></i> 归档选中
                        </button>
                        <button class="menu_button" id="bb_batch_fuzzy" style="display:block;width:100%;text-align:left;margin:1px 0;" disabled>
                            <i class="fa-solid fa-cloud"></i> 模糊化选中
                        </button>
                        <button class="menu_button" id="bb_batch_timeline" style="display:block;width:100%;text-align:left;margin:1px 0;" disabled>
                            <i class="fa-solid fa-timeline"></i> 设置里程碑时间线
                        </button>
                    </div>
                </div>
            </div>

            </div>

            <div class="bb-mem-stats">
                <strong>${memories.length}</strong> 条记忆 · NPC ${npc.length} / 物品 ${items.length} / 里程碑 ${timeline.length}
            </div>

            <div class="bb-mem-list" id="bb_mgr_list">${listHTML}</div>

            <div class="bb-mem-footer">
                <button class="menu_button" id="bb_mgr_export" title="导出记忆到JSON文件">
                    <i class="fa-solid fa-download"></i> 导出
                </button>
                <button class="menu_button" id="bb_mgr_handbook">故事手册</button>
                <button class="menu_button" id="bb_mgr_stories">故事线与审核</button>
                <button class="menu_button" id="bb_mgr_safety">人工核验</button>
                <button class="menu_button" id="bb_mgr_import" title="从JSON文件导入">
                    <i class="fa-solid fa-upload"></i> 导入
                </button>
                <button class="menu_button menu_button_danger" id="bb_mgr_clear" title="清空全部数据">
                    <i class="fa-solid fa-trash"></i> 清空
                </button>
            </div>
        </div>

        <!-- 存档标签页 -->
        <div class="bb-mgr-panel" data-panel="slots" style="display:none;">
            <div class="bb-slots-panel" id="bb_mgr_slots">
                <div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>
            </div>
        </div>

        <!-- 时间线标签页 -->
        <div class="bb-mgr-panel" data-panel="threads" style="display:none;">
            <div id="bb_thread_panel_content">
                <div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>
            </div>
        </div>

        <!-- v9.3.3 实时记忆标签页 -->
        <div class="bb-mgr-panel" data-panel="realtime" style="display:none;">
            <div id="bb_realtime_panel_content" class="bb-realtime-panel">
                <div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>
            </div>
        </div>


        <!-- 仪表盘标签页 -->
        <div class="bb-mgr-panel" data-panel="dashboard" style="display:none;">
            <div id="bb_dashboard_content">
                <div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>
            </div>
        </div>
        <!-- v8.6.5 分类标签页 -->
        <div class="bb-mgr-panel" data-panel="categories" style="display:none;">
            <div id="bb_categories_content">
                <div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>
            </div>
        </div>
        <!-- v7.5.0 归档仓库标签页 -->
        <div class="bb-mgr-panel" data-panel="warehouse" style="display:none;">
            <div id="bb_warehouse_content">
                <div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>
            </div>
        </div>
    </div>`;
}

// ═══ 条目渲染 ═══

// ═══ 批量编辑模式 ═══
let batchMode = false;

const ETERNAL_INJECTION_PRIORITIES = Object.freeze({
    always: '始终全文',
    summary: '命中全文，未命中摘要',
    matched: '仅命中全文',
});

function buildEternalPriorityField() {
    return `<div class="bb-f-eternal-priority-field" style="margin-bottom:0.6em;">
        <label style="font-size:0.85em;">永恒记忆注入优先级</label>
        <select class="bb-input bb-f-eternalInjectionPriority" style="width:100%;margin-bottom:0.35em;">
            ${Object.entries(ETERNAL_INJECTION_PRIORITIES).map(([value, label]) => `<option value="${value}" ${value === 'matched' ? 'selected' : ''}>${label}</option>`).join('')}
        </select>
        <small class="bb-mem-hint">仅在设置的“永恒记忆注入方式”选择“逐条优先级”时生效；日常记忆仍沿用全文阈值。</small>
    </div>`;
}

function bindEternalPriorityVisibility(formOverlay) {
    const field = formOverlay.querySelector('.bb-f-eternal-priority-field');
    const tier = formOverlay.querySelector('.bb-f-memoryTier');
    if (!field || !tier) return;
    const refresh = () => { field.hidden = tier.value !== 'eternal'; };
    tier.addEventListener('change', refresh);
    refresh();
}

function buildEntryItemHTML(e) {
    const pillar = normalizeManagerPillar(e._pillar);
    const pillarConfig = {
        npc:      { icon: 'fa-user',        label: 'NPC',   color: '#ba68c8' },
        item:     { icon: 'fa-box',          label: '物品',  color: '#4fc3f7' },
        milestone:{ icon: 'fa-clock',        label: '里程碑', color: '#ffb74d' },
        timeline: { icon: 'fa-clock',        label: '里程碑', color: '#ffb74d' },
        mem:      { icon: 'fa-brain',        label: '记忆',  color: '#81c784' },
        map:      { icon: 'fa-map',          label: '地图',  color: '#4fc3f7' },
    }[pillar] || { icon: 'fa-circle', label: pillar, color: '#888' };

    const title = e.title || e.name || (e.content || e.description || e.event || '').slice(0, 40) || '(无标题)';
    // 模糊记忆默认显示 summary，其他显示 content
    const isFuzzy = pillar === 'mem' && e.memoryTier === 'transient';
    const desc = isFuzzy
        ? (e.summary || (e.content || e.description || e.event || '').slice(0, 50)).trim()
        : (e.content || e.description || e.event || '').trim();

    // 状态标签
    let statusBadges = '';
    if (pillar === 'npc') {
        const tier = NPC_TIERS[e.npcTier];
        if (tier) statusBadges += `<span class="bb-item-badge" style="background:${pillarConfig.color}22;color:${pillarConfig.color};border:1px solid ${pillarConfig.color}44;">${tier.label}</span>`;
        if (e.role) statusBadges += `<span style="font-size:0.75em;opacity:0.5;">${escapeHtml(e.role)}</span>`;
    } else if (pillar === 'item') {
        const tier = ITEM_TIERS[e.itemTier];
        if (tier) statusBadges += `<span class="bb-item-badge" style="background:${pillarConfig.color}22;color:${pillarConfig.color};border:1px solid ${pillarConfig.color}44;">${tier.label}</span>`;
        const injectTier = e.keepPermanent || e.memoryTier === 'eternal' || e.memoryTier === 'core' || e.resident
            ? { label: e.memoryTier === 'core' && !e.keepPermanent ? '核心·常驻' : '永恒·常驻', color: '#ff9800' }
            : e.memoryTier === 'transient'
                ? { label: '积灰', color: '#9e9e9e' }
                : { label: '稳定·向量命中', color: '#4caf50' };
        statusBadges += `<span class="bb-item-badge" style="background:${injectTier.color}22;color:${injectTier.color};border:1px solid ${injectTier.color}44;">${injectTier.label}</span>`;
        if (e.status) statusBadges += `<span class="bb-item-badge" style="font-size:0.7em;">${escapeHtml(e.status)}</span>`;
        if (e.owner) statusBadges += `<span style="font-size:0.75em;opacity:0.5;">持有: ${escapeHtml(e.owner)}</span>`;
        if (e.location) statusBadges += `<span style="font-size:0.72em;opacity:0.45;">📍 ${escapeHtml(e.location)}</span>`;
    } else if (pillar === 'milestone') {
        statusBadges += `<span class="bb-item-badge" style="background:${e.isActive ? '#4caf5022' : '#ff980022'};color:${e.isActive ? '#4caf50' : '#ff9800'};border:1px solid ${e.isActive ? '#4caf5044' : '#ff980044'};">${e.isActive ? '进行中' : '已结束'}</span>`;
        const milestoneTier = e.memoryTier === 'stable' || e.memoryTier === 'transient' || e.injectionMode === 'vector'
            ? { label: '稳定·向量命中', color: '#4caf50' }
            : { label: '永恒·常驻', color: '#ff9800' };
        statusBadges += `<span class="bb-item-badge" style="background:${milestoneTier.color}22;color:${milestoneTier.color};border:1px solid ${milestoneTier.color}44;">${milestoneTier.label}</span>`;
        if (e.storyTime) statusBadges += `<span style="font-size:0.75em;opacity:0.5;">${escapeHtml(e.storyTime)}</span>`;
        statusBadges += `<button class="bb-milestone-timeline-badge bb-item-badge" data-id="${escapeAttr(e.id)}" title="设置所属时间线"><i class="fa-solid fa-timeline"></i> ${escapeHtml(e._timelineName || '其他 / 无标签')}</button>`;
    } else if (pillar === 'map') {
        if (e.memoryTier === 'core' || e.memoryTier === 'eternal' || e.keepPermanent || e.resident) {
            statusBadges += '<span class="bb-item-badge" style="background:#ff980022;color:#ffb74d;border:1px solid #ff980044;">常驻</span>';
        }
        if (e.region) statusBadges += `<span style="font-size:0.75em;opacity:0.5;">${escapeHtml(e.region)}</span>`;
    } else if (pillar === 'mem') {
        const tierOrder = ['transient', 'stable', 'core', 'eternal'];
        const currentTierIdx = tierOrder.indexOf(e.memoryTier || 'transient');
        if (!e.memoryTier || e.memoryTier === 'transient') {
            statusBadges += '<span class="bb-mem-fuzzy-tag">模糊</span>';
            // 升格按钮（从模糊恢复到稳定）
            statusBadges += `<button class="bb-mem-tier-btn bb-mem-tier-up" data-id="${escapeHtml(e.id)}" title="升格为稳固" style="font-size:0.65em;padding:0 4px;line-height:1.4;cursor:pointer;opacity:0.5;"><i class="fa-solid fa-arrow-up"></i></button>`;
        } else {
            const tierColors = { stable: '#4caf50', core: '#ba68c8', eternal: '#ff9800', archived: '#888' };
            const tierLabels = { stable: '稳固', core: '核心', eternal: '永恒', archived: '归档' };
            const c = tierColors[e.memoryTier] || '#888';
            statusBadges += `<span class="bb-item-badge" style="background:${c}22;color:${c};border:1px solid ${c}44;">${tierLabels[e.memoryTier] || e.memoryTier}</span>`;
            // 非永恒可升格
            if (e.memoryTier !== 'eternal' && currentTierIdx < tierOrder.length - 1) {
                statusBadges += `<button class="bb-mem-tier-btn bb-mem-tier-up" data-id="${escapeHtml(e.id)}" title="升格" style="font-size:0.65em;padding:0 4px;line-height:1.4;cursor:pointer;opacity:0.5;"><i class="fa-solid fa-chevron-up"></i></button>`;
            }
            // 非transient可降格（stable/core/eternal 均可降）
            if (currentTierIdx > 0) {
                statusBadges += `<button class="bb-mem-tier-btn bb-mem-tier-down" data-id="${escapeHtml(e.id)}" title="降格" style="font-size:0.65em;padding:0 4px;line-height:1.4;cursor:pointer;opacity:0.5;"><i class="fa-solid fa-chevron-down"></i></button>`;
            }
        }
        if (e.memoryTier === 'eternal') {
            const priority = ETERNAL_INJECTION_PRIORITIES[e.eternalInjectionPriority] || ETERNAL_INJECTION_PRIORITIES.matched;
            const priorityEnabled = getSettings().eternalInjectionMode === 'priority';
            statusBadges += `<span class="bb-item-badge bb-eternal-priority-badge" title="仅全局选择逐条优先级时生效；日常记忆仍沿用全文阈值" style="font-size:0.7em;white-space:normal;">${priority}${priorityEnabled ? '' : ' · 未启用'}</span>`;
        }
        const typeDef = MEMORY_TYPES[e.type];
        if (typeDef) statusBadges += `<span class="bb-item-badge" style="font-size:0.7em;">${typeDef.label}</span>`;
        if (Array.isArray(e.hiddenNotes) && e.hiddenNotes.length) {
            statusBadges += `<span class="bb-item-badge" title="隐藏备注仅在编辑中查看；允许注入的备注会给 AI" style="font-size:0.7em;background:#2196f322;color:#64b5f6;border:1px solid #2196f344;"><i class="fa-solid fa-eye-slash"></i> ${e.hiddenNotes.length}</span>`;
        }
    }

    // v9.3.0：混合去重无法安全自动合并时，保留条目并明确标记，供用户人工核对。
    if (e.dedupReview?.candidateId) {
        const similarity = Number(e.dedupReview.score ?? e.dedupReview.similarity ?? 0);
        const candidateName = e.dedupReview.candidateName || e.dedupReview.candidateTitle || '已有条目';
        const reviewTitle = `疑似与“${candidateName}”重复（相似度 ${Math.round(similarity * 100)}%），请编辑或删除其中一条`;
        statusBadges += `<span class="bb-item-badge" title="${escapeAttr(reviewTitle)}" style="font-size:0.7em;background:#ff980022;color:#ffb74d;border:1px solid #ff980066;"><i class="fa-solid fa-code-compare"></i> 疑似重复 ${Math.round(similarity * 100)}%</span>`;
    }

    // v8.6.0 分类标签
    let catBadge = '';
    if (e.category) {
        catBadge = `<span class="bb-cat-badge" data-id="${escapeAttr(e.id)}" data-pillar="${escapeAttr(pillar)}" data-cat="${escapeAttr(e.category)}" title="点击切换分类" style="background:rgba(186,104,200,0.15);color:#ba68c8;border:1px solid rgba(186,104,200,0.3);border-radius:3px;padding:1px 6px;font-size:0.72em;cursor:pointer;margin-left:2px;">📁 ${escapeHtml(e.category)}</span>`;
    } else {
        catBadge = `<span class="bb-cat-badge bb-cat-none" data-id="${escapeAttr(e.id)}" data-pillar="${escapeAttr(pillar)}" title="点击添加分类" style="background:rgba(255,255,255,0.04);color:var(--SmartThemeBodyColor,#ccc);border:1px dashed var(--SmartThemeBorderColor,#555);border-radius:3px;padding:1px 6px;font-size:0.7em;cursor:pointer;margin-left:2px;">📁 未分类</span>`;
    }

    // 时间行
    const createdDate = e.createdAt ? new Date(e.createdAt).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    const updatedDate = (e.updatedAt && e.updatedAt !== e.createdAt) ? new Date(e.updatedAt).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

    // 来源楼层
    let sourceFloorHTML = '';
    if (typeof e.sourceFloor === 'number') {
        if (e.sourceFloor >= 0) sourceFloorHTML = `<span style="opacity:0.6;"><i class="fa-solid fa-layer-group"></i> 第 ${e.sourceFloor} 层</span>`;
        else sourceFloorHTML = `<span style="opacity:0.4;font-size:0.75em;"><i class="fa-solid fa-clock-rotate-left"></i> 旧聊天记忆</span>`;
    }

    // 故事时间行（使用故事内时间，非系统时间戳）
    let storyTimeHTML = '';
    if (e.storyTime) {
        if (pillar === 'mem') {
            storyTimeHTML = `<span><i class="fa-solid fa-clock"></i> ${escapeHtml(e.storyTime)}</span>`;
        } else if (pillar === 'npc') {
            storyTimeHTML = `<span><i class="fa-solid fa-handshake"></i> 初见: ${escapeHtml(e.storyTime)}</span>`;
        } else if (pillar === 'item') {
            storyTimeHTML = `<span><i class="fa-solid fa-gift"></i> 获得: ${escapeHtml(e.storyTime)}</span>`;
        }
    }

    // 标签（仅记忆条目）
    let tagRow = '';
    if (pillar === 'mem' && Array.isArray(e.tags) && e.tags.length) {
        tagRow = `<div style="margin-top:4px;display:flex;gap:3px;flex-wrap:wrap;">${e.tags.map(t => `<span class="bb-item-badge" style="font-size:0.7em;background:rgba(129,199,132,0.12);border:1px solid rgba(129,199,132,0.25);">${escapeHtml(typeof t === 'string' ? t : t.name || t)}</span>`).join('')}</div>`;
    }

    // 复选框（批量模式才显示）
    const cbStyle = batchMode ? '' : 'display:none;';
    const cbHTML = `<input type="checkbox" class="bb-mem-batch-cb" data-id="${escapeAttr(e.id)}" data-pillar="${escapeAttr(pillar)}" style="margin-right:8px;width:15px;height:15px;cursor:pointer;flex-shrink:0;${cbStyle}" />`;

    // 描述内容
    let descContent;
    if (pillar === 'npc') {
        descContent = (e.personality ? `性格: ${escapeHtml(e.personality).slice(0, 60)}<br>` : '') + (e.appearance ? `外貌: ${escapeHtml(e.appearance).slice(0, 60)}` : '') + (e.location ? `<br>位置: ${escapeHtml(e.location)}` : '');
    } else if (pillar === 'milestone') {
        descContent = (e.participants?.length ? `参与者: ${escapeHtml(e.participants.join(', '))}<br>` : '') + (e.location ? `地点: ${escapeHtml(e.location)}<br>` : '') + (e.impact ? `影响: ${escapeHtml(e.impact)}` : '');
    } else {
        descContent = escapeHtml(desc.slice(0, 200));
    }

    // 模糊记忆：有完整 content 时显示展开/收起按钮
    let fuzzyToggleHTML = '';
    if (isFuzzy && e.content && e.content.length > (e.summary || '').length) {
        fuzzyToggleHTML = `<button class="bb-mem-fuzzy-toggle" data-id="${escapeAttr(e.id)}" title="展开查看完整内容" style="font-size:0.7em;margin-left:4px;cursor:pointer;opacity:0.5;background:none;border:1px solid var(--SmartThemeBorderColor,#555);border-radius:4px;color:inherit;padding:0 6px;"><i class="fa-solid fa-chevron-down"></i> 展开</button>`;
    }
    // 隐藏的完整内容（默认不显示）
    const fuzzyFullHTML = (isFuzzy && e.content) ? `<div class="bb-mem-fuzzy-full" data-id="${escapeAttr(e.id)}" style="display:none;margin-top:4px;padding:8px;background:rgba(255,152,0,0.06);border:1px dashed var(--SmartThemeBorderColor,#555);border-radius:6px;font-size:0.85em;line-height:1.5;color:var(--SmartThemeTextColor,#ddd);opacity:0.75;">${escapeHtml(e.content.slice(0, 500))}</div>` : '';

    // 命中次数
    const hitCountHTML = pillar === 'mem' || pillar === 'item'
        ? `<span title="命中次数"><i class="fa-solid fa-bullseye"></i> ${e.hitCount || 0}</span>`
        : (e.hitCount ? `<span title="命中次数"><i class="fa-solid fa-bullseye"></i> ${e.hitCount}</span>` : '');
    const itemMissHTML = pillar === 'item'
        ? `<span title="连续未命中轮数"><i class="fa-regular fa-hourglass-half"></i> ${e.missStreak || 0}</span>`
        : '';

    const hitScore = Number.isFinite(Number(e.hitScore)) ? Number(e.hitScore) : 0;
    const hitScoreText = `${hitScore > 0 ? '+' : ''}${hitScore}`;
    const hitScoreHTML = `<span title="升降计数"><i class="fa-solid fa-scale-balanced"></i> ${hitScoreText}</span>`;

    return `
    <div class="bb-mem-item" data-id="${escapeAttr(e.id)}" data-pillar="${escapeAttr(pillar)}">
        <div style="display:flex;align-items:center;margin-bottom:6px;">
            ${cbHTML}
            <strong style="flex:1;font-size:0.95em;">${escapeHtml(title)}</strong>
            <span style="display:flex;align-items:center;gap:4px;flex-shrink:0;">${statusBadges}${catBadge}</span>
            <span class="bb-mem-item-type" style="color:${pillarConfig.color};margin-left:6px;font-size:0.75em;">
                <i class="fa-solid ${pillarConfig.icon}"></i> ${pillarConfig.label}
            </span>
        </div>
        ${descContent ? `
        <div style="margin:4px 0;padding:8px;background:var(--SmartThemeBlurTintColor, rgba(0,0,0,0.08));border:1px solid var(--SmartThemeBorderColor, #444);border-radius:6px;font-size:0.85em;line-height:1.5;">
            ${descContent}${fuzzyToggleHTML}
            ${fuzzyFullHTML}
            ${tagRow}
        </div>` : ''}
        ${pillar === 'milestone' && Array.isArray(e.subEntries) && e.subEntries.length > 0 ? `
        <div class="bb-timeline-subs">
            ${e.subEntries.map(sub => `<div class="bb-timeline-sub">· ${escapeHtml(sub.description || '')}</div>`).join('')}
        </div>` : ''}
        <div style="display:flex;align-items:center;font-size:0.75em;opacity:0.5;gap:12px;">
            ${storyTimeHTML}
            ${sourceFloorHTML}
            ${hitCountHTML}
            ${itemMissHTML}
            ${hitScoreHTML}
            ${createdDate ? `<span><i class="fa-regular fa-calendar-plus"></i> ${escapeHtml(createdDate)}</span>` : ''}
            ${updatedDate ? `<span><i class="fa-solid fa-pen"></i> ${escapeHtml(updatedDate)}</span>` : ''}
            <span style="flex:1;"></span>
            ${typeof e.sourceFloor === 'number' && e.sourceFloor >= 0 ? `
            <button class="menu_button bb-mem-btn-sm bb-mem-re-extract" data-floor="${e.sourceFloor}" title="重新提取该楼层记忆" style="font-size:0.75em;opacity:0.6;">
                <i class="fa-solid fa-rotate"></i>
            </button>` : ''}
            ${pillar === 'npc' ? `<button class="menu_button bb-npc-biography" data-id="${escapeAttr(e.id)}">人物小传${e.biography ? ' · 已保存' : ''}</button>` : ''}
            <button class="menu_button bb-mem-btn-sm bb-mem-edit" data-id="${escapeAttr(e.id)}" data-pillar="${escapeAttr(pillar)}" title="编辑" style="font-size:0.85em;">
                <i class="fa-solid fa-pen"></i>
            </button>
            <button class="menu_button bb-mem-btn-sm bb-mem-archive" data-id="${escapeHtml(e.id)}" data-pillar="${pillar}" title="归档" style="font-size:0.85em;">
                <i class="fa-solid fa-box-archive"></i>
            </button>
            <button class="menu_button bb-mem-btn-sm bb-mem-to-clue" data-id="${escapeHtml(e.id)}" data-pillar="${pillar}" data-label="${escapeHtml(title)}" title="发送到线索板" style="font-size:0.85em;opacity:0.6;">
                <i class="fa-solid fa-magnifying-glass"></i>
            </button>
            <button class="menu_button bb-mem-btn-sm bb-mem-delete menu_button_danger" data-id="${escapeHtml(e.id)}" data-pillar="${pillar}" title="删除" style="font-size:0.85em;">
                <i class="fa-solid fa-trash"></i>
            </button>
        </div>
    </div>`;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = String(text || '');
    return div.innerHTML;
}

function escapeAttr(text) {
    return escapeHtml(text).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function normalizeManagerPillar(pillar) {
    return pillar === 'timeline' ? 'milestone' : (pillar || 'mem');
}

function milestoneTimelineName(entry, threads) {
    return threads.find(thread => thread.id === entry.timelineId)?.name || '';
}

function buildTimelineOptions(threads, selected = '') {
    return '<option value="">其他 / 无标签</option>' + threads.map(thread =>
        `<option value="${escapeAttr(thread.id)}" ${thread.id === selected ? 'selected' : ''}>${escapeHtml(thread.name || '未命名时间线')}${thread.status === 'archived' ? '（已归档）' : ''}</option>`).join('');
}

function mountAdditionalEntryFields(formOverlay, chatId, pillar, prefill = null) {
    if (pillar !== 'map' && !formOverlay.querySelector('.bb-f-storyTime')) {
        const titleInput = formOverlay.querySelector('.bb-f-title, .bb-f-name');
        titleInput?.insertAdjacentHTML('afterend', '<label class="bb-event-time-label">事件时间</label><input class="bb-input bb-f-storyTime" placeholder="如：第三纪元120年2月9日" style="width:100%;margin-bottom:8px;" />');
        formOverlay.querySelector('.bb-f-storyTime').value = prefill?.storyTime || '';
    }
    if (pillar === 'mem' && !formOverlay.querySelector('.bb-f-daily')) {
        const tagsInput = formOverlay.querySelector('.bb-f-tags');
        tagsInput?.insertAdjacentHTML('afterend', '<label class="bb-daily-tag-toggle"><input type="checkbox" class="bb-f-daily" /> 日常</label>');
        const checkbox = formOverlay.querySelector('.bb-f-daily');
        const sync = () => { checkbox.checked = tagsInput.value.split(/[,，]/).some(tag => tag.trim() === '日常'); };
        sync();
        tagsInput.addEventListener('input', sync);
        checkbox.addEventListener('change', () => {
            const tags = tagsInput.value.split(/[,，]/).map(tag => tag.trim()).filter(tag => tag && tag !== '日常');
            if (checkbox.checked) tags.push('日常');
            tagsInput.value = [...new Set(tags)].join(', ');
        });
    }
    if (normalizeManagerPillar(pillar) === 'milestone' && !formOverlay.querySelector('.bb-f-timelineId')) {
        const timeInput = formOverlay.querySelector('.bb-f-storyTime');
        const selected = prefill?.timelineId || '';
        timeInput?.closest('div[style*="display:flex"]')?.insertAdjacentHTML('afterend', `<label class="bb-event-time-label">所属时间线</label><select class="bb-input bb-f-timelineId" style="width:100%;margin-bottom:8px;">${selected ? `<option value="${escapeAttr(selected)}">读取时间线...</option>` : '<option value="">其他 / 无标签</option>'}</select>`);
        const select = formOverlay.querySelector('.bb-f-timelineId');
        if (!select) return;
        select.disabled = true;
        getTimelineThreads(chatId).then(threads => {
            if (!select.isConnected) return;
            select.innerHTML = buildTimelineOptions(threads, selected);
            select.disabled = false;
        }).catch(error => {
            showToast(`时间线读取失败：${error.message}`, 'error');
        });
    }
}

async function showMilestoneTimelineForm(overlay, chatId, ids) {
    const selectedIds = [...new Set(ids)];
    if (!selectedIds.length) { showToast('请先选择里程碑', 'warning'); return; }
    try {
        const [threads, milestones] = await Promise.all([getTimelineThreads(chatId), getTimeline(chatId)]);
        const entries = milestones.filter(entry => selectedIds.includes(entry.id));
        if (!entries.length) { showToast('未找到选中的里程碑', 'warning'); return; }
        const selected = entries.every(entry => entry.timelineId === entries[0].timelineId) ? entries[0].timelineId : '';
        const form = createManagerFormOverlay();
        form.innerHTML = `<div class="bb-mem-form-popup bb-timeline-assignment-popup">
            <div class="bb-mem-form-header"><h3><i class="fa-solid fa-timeline"></i> 设置里程碑时间线</h3><button class="menu_button" data-action="close" title="关闭"><i class="fa-solid fa-xmark"></i></button></div>
            <div class="bb-mem-form-body"><label>所属时间线<select class="bb-input bb-assign-timeline">${buildTimelineOptions(threads, selected)}</select></label><div class="bb-milestone-assignment-count">已选 ${entries.length} 条里程碑</div><div class="bb-timeline-assignment-status" role="status"></div></div>
            <div class="bb-mem-form-footer"><button class="menu_button" data-action="cancel">取消</button><button class="menu_button" data-action="save"><i class="fa-solid fa-check"></i> 保存</button></div>
        </div>`;
        applyManagerFormLayer(form);
        const close = () => removeTopLayerElement(form);
        form.querySelector('[data-action="close"]').onclick = close;
        form.querySelector('[data-action="cancel"]').onclick = close;
        form.addEventListener('click', event => { if (event.target === form) close(); });
        form.querySelector('[data-action="save"]').onclick = async event => {
            const button = event.currentTarget;
            button.disabled = true;
            const status = form.querySelector('.bb-timeline-assignment-status');
            const timelineId = form.querySelector('.bb-assign-timeline').value;
            let saved = 0;
            try {
                for (const entry of entries) {
                    status.textContent = `正在保存 ${saved + 1} / ${entries.length}...`;
                    const updated = await updateTimelineEntry(chatId, entry.id, { timelineId });
                    if (!updated) throw new Error('里程碑已被删除，请刷新后重试');
                    saved++;
                }
                close();
                showToast(`已设置 ${saved} 条里程碑：${threads.find(thread => thread.id === timelineId)?.name || '其他 / 无标签'}`, 'success');
                await rerenderManagerList(overlay, chatId);
                if (overlay.querySelector('[data-panel="threads"]')?.style.display !== 'none') await renderThreadPanel(overlay, chatId);
            } catch (error) {
                status.textContent = `已保存 ${saved} / ${entries.length}；${error.message}`;
                showToast(status.textContent, 'error');
                button.disabled = false;
            }
        };
    } catch (error) { showToast(`时间线读取失败：${error.message}`, 'error'); }
}

// v8.0.0 子条目辅助函数
function generateSubEntryId() {
    return 'sub_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
}

function addSubEntryRow(container, description, id) {
    const row = document.createElement('div');
    row.className = 'bb-subentry-row';
    row.dataset.subId = id || '';
    row.style.cssText = 'display:flex;gap:6px;align-items:center;margin-bottom:4px;';
    row.innerHTML = `
        <input class="bb-input bb-subentry-desc" placeholder="子条目描述..." value="${escapeHtml(description || '')}" style="flex:1;" />
        <button type="button" class="menu_button bb-subentry-remove" title="删除子条目" style="font-size:0.75em;padding:4px 6px;opacity:0.5;flex-shrink:0;"><i class="fa-solid fa-times"></i></button>
    `;
    row.querySelector('.bb-subentry-remove').addEventListener('click', () => row.remove());
    container.appendChild(row);
}

function formatHiddenNotesForEditor(notes) {
    if (!Array.isArray(notes)) return '';
    return notes
        .filter(n => n && String(n.content || '').trim())
        .map(n => {
            const type = n.type || 'note';
            const noInject = n.allowInjection === false ? '|noinject' : '';
            return `[${type}${noInject}] ${String(n.content || '').trim()}`;
        })
        .join('\n');
}

function parseHiddenNotesFromEditor(text) {
    return String(text || '')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const m = line.match(/^\[([^\]|]+)(\|noinject)?\]\s*(.+)$/);
            return {
                id: 'hn_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
                type: m ? m[1].trim() : 'note',
                content: m ? m[3].trim() : line,
                allowInjection: m ? m[2] !== '|noinject' : true,
                createdAt: Date.now(),
            };
        });
}

// ═══ 事件绑定 ═══

function setManagerControlsCollapsed(overlay, collapsed) {
    overlay.classList.toggle('bb-mgr-controls-collapsed', collapsed);
    const btn = overlay.querySelector('#bb_mgr_controls_toggle');
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(!collapsed));
    const icon = btn.querySelector('i');
    const label = btn.querySelector('span');
    if (icon) icon.className = collapsed ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-up';
    if (label) label.textContent = collapsed ? '展开操作' : '折叠操作';
}

function bindManagerControlsToggle(overlay) {
    const btn = overlay.querySelector('#bb_mgr_controls_toggle');
    if (!btn) return;
    const shouldCollapse = typeof window.matchMedia === 'function'
        ? window.matchMedia('(max-width: 480px)').matches
        : false;
    setManagerControlsCollapsed(overlay, shouldCollapse);
    btn.addEventListener('click', () => {
        setManagerControlsCollapsed(overlay, !overlay.classList.contains('bb-mgr-controls-collapsed'));
    });
}

function bindManagerEvents(overlay, chatId) {
    overlay.addEventListener('bb-memory-floor-refresh', async event => {
        if (event.detail?.chatId !== chatId) return;
        try {
            if (overlay.querySelector('.bb-mgr-tab.active')?.dataset.tab === 'realtime') await renderRealtimePanel(overlay, chatId);
            await rerenderManagerList(overlay, chatId);
        } catch (error) { showToast(`刷新面板失败：${error.message}`, 'error'); }
    });
    // 关闭
    overlay.querySelector('.bb-mem-close')?.addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
    bindManagerControlsToggle(overlay);

    // 标签页切换
    overlay.querySelectorAll('.bb-mgr-tabs > .bb-mgr-tab').forEach(tab => {
        tab.addEventListener('click', async () => {
            const panelName = tab.dataset.tab;
            if (!panelName) return;
            overlay.querySelectorAll('.bb-mgr-tabs > .bb-mgr-tab').forEach(t => t.classList.remove('active'));
            tab.classList.add('active');
            overlay.querySelectorAll('.bb-mgr-panel').forEach(p => {
                p.style.display = p.dataset.panel === panelName ? 'flex' : 'none';
            });
            if (panelName === 'slots') {
                await renderSlotsPanel(overlay, chatId);
            } else if (panelName === 'dashboard') {
                await renderDashboardPanel(overlay, chatId);
            } else if (panelName === 'threads') {
                await renderThreadPanel(overlay, chatId);
            } else if (panelName === 'realtime') {
                await renderRealtimePanel(overlay, chatId);
            } else if (panelName === 'categories') {
                await renderCategoriesPanel(overlay, chatId);
            } else if (panelName === 'warehouse') {
                await renderArchiveWarehouse(overlay, chatId);
            }
        });
    });

    // 类型过滤
    overlay.querySelectorAll('.bb-mem-type-filter').forEach(btn => {
        btn.addEventListener('click', async () => {
            overlay.querySelectorAll('.bb-mem-type-filter').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            activeFilter = btn.dataset.type;
            await rerenderManagerList(overlay, chatId);
        });
    });

    // 搜索
    overlay.querySelector('#bb_mgr_search')?.addEventListener('input', () => rerenderManagerList(overlay, chatId));
    for (const selector of ['#bb_mgr_tier', '#bb_mgr_importance']) {
        overlay.querySelector(selector)?.addEventListener('change', event => {
            if (!event.target.checkValidity()) { event.target.reportValidity(); return; }
            rerenderManagerList(overlay, chatId);
        });
    }

    // 排序
    overlay.querySelector('#bb_mgr_sort')?.addEventListener('change', async () => {
        await rerenderManagerList(overlay, chatId);
    });

    // 添加
    overlay.querySelector('#bb_mgr_add')?.addEventListener('click', () => {
        showQuickAddForm(overlay, chatId);
    });

    // 导出
    overlay.querySelector('#bb_mgr_handbook')?.addEventListener('click',async()=>{
        try{await (await import('./story-journal.js')).openHandbook(chatId);}
        catch(e){showToast('打开手册失败 '+e.message,'error');}
    });
    overlay.querySelector('#bb_mgr_stories')?.addEventListener('click',async()=>{
        try{
            showToast('正在读取故事线…','info');
            const [{openStoryDesk},{readLibrary,commitLibrary,librarySource},{watchSource}]=await Promise.all([
                import('./story-desk.js'),import('./library-ops.js'),import('./extraction-safety.js')]);
            const verify=watchSource(chatId),data=await readLibrary(chatId);
            verify();
            openStoryDesk({data,origin:librarySource(chatId),settings:getSettings(),apply:async(next,label)=>{
                verify();await commitLibrary(chatId,data,next,{verify});
                showToast(label+' · 已保存，可在存储空间撤销','success');
                try{
                    await renderThreadPanel(overlay,chatId);
                    await rerenderManagerList(overlay,chatId);
                }catch{showToast('已保存，请重开管理器刷新列表','warning');}
            }});
        }catch(e){showToast('打开失败 '+e.message,'error');}
    });
    overlay.querySelector('#bb_mgr_export')?.addEventListener('click', async () => {
        showToast('正在检查向量库并导出…','info');
        try{
        const json = await exportMemories(chatId);
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `bb-memory-${chatId}-${Date.now()}.json`; a.click();
        URL.revokeObjectURL(url);
        const pack=JSON.parse(json).vectorPack;
        showToast('已导出 · 本地打包 '+pack.recordCount+'/'+pack.referenceCount+' 个唯一引用 · 当前模型可用 '+pack.usableCount+'/'+pack.entryCount+' 条 · 缺失或异常 '+pack.missingCount,pack.missingCount?'warning':'success');
        }catch(error){showToast('导出失败 '+error.message,'error');}
    });

    // 导入
    overlay.addEventListener('click',e=>{if(e.target.closest('.bb-usage'))globalThis.bbMemorySafety(chatId,'消耗');});
    overlay.querySelector('#bb_mgr_safety')?.addEventListener('click',()=>globalThis.bbMemorySafety(chatId,'人工核验'));
    overlay.querySelector('#bb_mgr_import')?.addEventListener('click', () => {
        const input = document.createElement('input');
        input.type = 'file'; input.accept = '.json';
        input.addEventListener('change', async (e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = async (ev) => {
                try {
                    showToast('正在校验文件…','info');
                    const {importWithPreview}=await import('./studio-import.js');
                    const count=await importWithPreview(chatId,ev.target.result);
                    if(count===null){showToast('没有写入更改','info');return;}
                    showToast(`成功导入 ${count} 条`, 'success');
                    await rerenderManagerList(overlay, chatId);
                } catch (err) { showToast(`导入失败: ${err.message}`, 'error'); }
            };
            reader.onerror = () => showToast(`文件读取失败: ${reader.error?.message || '未知错误'}`, 'error');
            reader.readAsText(file);
        });
        input.click();
    });

    // 清空
    overlay.querySelector('#bb_mgr_clear')?.addEventListener('click', async () => {
        const ok = await confirmManagerAction('确认清空', '确定要删除所有记忆数据吗？此操作不可撤销。');
        if (!ok) return;
        await clearAllData(chatId);
        showToast('所有记忆已清空', 'warning');
        await rerenderManagerList(overlay, chatId);
    });

    // 批量操作
    bindBatchEvents(overlay, chatId);

    // v8.6.0 分类标签点击切换
    overlay.addEventListener('click', async (e) => {
        const badge = e.target.closest('.bb-cat-badge');
        if (!badge) return;
        e.stopPropagation();
        const entryId = badge.dataset.id;
        const pillar = badge.dataset.pillar;
        const currentCat = badge.dataset.cat || '';
        const { getSettings, updateMemory, updateNpcProfile, updateItem, updateTimelineEntry } = await import('./memory-store.js');
        const settings = getSettings();
        const cats = settings.categories || [];

        // 构建选项
        const options = ['无分类'];
        for (const c of cats) options.push(c);
        if (currentCat && !cats.includes(currentCat)) {
            options.push(currentCat + ' (当前)');
        }
        const choice = prompt(`选择分类（当前: ${currentCat || '无分类'}）:\n${options.map((o, i) => `${i}: ${o}`).join('\n')}`, '');
        if (choice === null) return;

        let newCat = null;
        const idx = parseInt(choice, 10);
        if (!isNaN(idx) && idx >= 0 && idx < options.length) {
            newCat = idx === 0 ? null : options[idx].replace(' (当前)', '');
        } else if (choice.trim()) {
            newCat = choice.trim();
            if (newCat === '无分类') newCat = null;
        }

        const updater = {
            mem: (id, p) => updateMemory(chatId, id, p),
            npc: (id, p) => updateNpcProfile(chatId, id, p),
            item: (id, p) => updateItem(chatId, id, p),
            milestone: (id, p) => updateTimelineEntry(chatId, id, p),
        }[normalizeManagerPillar(pillar)];

        if (updater) {
            await updater(entryId, { category: newCat });
            showToast(newCat ? `已归入「${newCat}」` : '已设为通用', 'success');
            await rerenderManagerList(overlay, chatId);
        }
    });

    // 条目操作
    rebindItemActions(overlay, chatId);
}

// ═══ 批量操作 ═══

function bindBatchEvents(overlay, chatId) {
    const updateUI = () => {
        const checked = overlay.querySelectorAll('.bb-mem-batch-cb:checked');
        const count = checked.length;
        const countEl = overlay.querySelector('#bb_batch_count');
        const labelEl = overlay.querySelector('#bb_batch_count_label');
        const dropdown = overlay.querySelector('.bb-batch-dropdown-content');
        const toggleBtn = overlay.querySelector('#bb_batch_toggle');
        if (countEl) countEl.textContent = String(count);
        if (labelEl) labelEl.style.display = batchMode && count > 0 ? '' : 'none';
        if (dropdown) dropdown.style.display = batchMode ? '' : 'none';
        const hasSelection = count > 0;
        if (toggleBtn) {
            toggleBtn.disabled = false;
            toggleBtn.textContent = batchMode ? '退出批量编辑' : '批量编辑';
        }
        ['bb_batch_delete', 'bb_batch_archive', 'bb_batch_fuzzy'].forEach(id => {
            const btn = overlay.querySelector('#' + id);
            if (btn) btn.disabled = !hasSelection;
        });
        const timelineButton = overlay.querySelector('#bb_batch_timeline');
        if (timelineButton) timelineButton.disabled = ![...checked].some(cb => normalizeManagerPillar(cb.dataset.pillar) === 'milestone');
    };

    // 批量编辑开关
    overlay.querySelector('#bb_batch_toggle')?.addEventListener('click', async (e) => {
        e.stopPropagation();
        batchMode = !batchMode;
        // 切换下拉菜单
        const dropdown = overlay.querySelector('.bb-batch-dropdown-content');
        if (dropdown) dropdown.style.display = batchMode ? '' : 'none';
        // 退出时取消所有勾选
        if (!batchMode) {
            overlay.querySelectorAll('.bb-mem-batch-cb').forEach(cb => { cb.checked = false; });
        }
        await rerenderManagerList(overlay, chatId);
        updateUI();
    });

    overlay.addEventListener('change', (e) => {
        if (e.target.classList.contains('bb-mem-batch-cb')) updateUI();
    });
    overlay.addEventListener('bb-manager-list-rendered', updateUI);

    overlay.querySelector('#bb_batch_select_all')?.addEventListener('click', (e) => {
        e.stopPropagation();
        overlay.querySelectorAll('.bb-mem-batch-cb').forEach(cb => { cb.checked = true; });
        updateUI();
    });

    overlay.querySelector('#bb_batch_deselect_all')?.addEventListener('click', (e) => {
        e.stopPropagation();
        overlay.querySelectorAll('.bb-mem-batch-cb').forEach(cb => { cb.checked = false; });
        updateUI();
    });

    overlay.querySelector('#bb_batch_delete')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn.disabled) return;
        const checked = overlay.querySelectorAll('.bb-mem-batch-cb:checked');
        if (!checked.length) return;
        const ok = await confirmManagerAction('批量删除', `确定删除选中的 ${checked.length} 条吗？`);
        if (!ok) return;
        btn.disabled = true;
        try {
            for (const cb of checked) {
                const id = cb.dataset.id;
                const pillar = normalizeManagerPillar(cb.dataset.pillar);
                if (pillar === 'npc') await removeNpcProfile(chatId, id);
                else if (pillar === 'item') await removeItem(chatId, id);
                else if (pillar === 'milestone') await removeTimelineEntry(chatId, id);
                else if (pillar === 'map') { const { removeLocation } = await import('./map-store.js'); await removeLocation(chatId, id); }
                else await removeMemory(chatId, id);
            }
            showToast(`已删除 ${checked.length} 条`, 'success');
        } finally {
            btn.disabled = false;
        }
        batchMode = false;
        await rerenderManagerList(overlay, chatId);
        updateUI();
    });

    overlay.querySelector('#bb_batch_archive')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn.disabled) return;
        const checked = overlay.querySelectorAll('.bb-mem-batch-cb:checked');
        if (!checked.length) return;
        btn.disabled = true;
        try {
            for (const cb of checked) {
                await archiveEntry(chatId, normalizeManagerPillar(cb.dataset.pillar), cb.dataset.id);
            }
            showToast(`已归档 ${checked.length} 条`, 'success');
        } finally {
            btn.disabled = false;
        }
        batchMode = false;
        await rerenderManagerList(overlay, chatId);
        updateUI();
    });

    overlay.querySelector('#bb_batch_fuzzy')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        if (btn.disabled) return;
        const checked = overlay.querySelectorAll('.bb-mem-batch-cb:checked');
        if (!checked.length) return;
        btn.disabled = true;
        try {
            for (const cb of checked) {
                if (cb.dataset.pillar === 'mem') {
                    await fuzzyMemory(chatId, cb.dataset.id);
                }
            }
            showToast(`已模糊化 ${checked.length} 条`, 'success');
        } finally {
            btn.disabled = false;
        }
        batchMode = false;
        await rerenderManagerList(overlay, chatId);
        updateUI();
    });

    overlay.querySelector('#bb_batch_timeline')?.addEventListener('click', event => {
        event.stopPropagation();
        const ids = [...overlay.querySelectorAll('.bb-mem-batch-cb:checked')]
            .filter(cb => normalizeManagerPillar(cb.dataset.pillar) === 'milestone').map(cb => cb.dataset.id);
        showMilestoneTimelineForm(overlay, chatId, ids);
    });

    // 初始化批量编辑按钮状态（修复初始 disabled 无法点击的问题）
    updateUI();
}

// ═══ 条目操作 ═══

function rebindItemActions(overlay, chatId) {
    overlay.querySelectorAll('.bb-milestone-timeline-badge').forEach(button => {
        button.addEventListener('click', event => {
            event.stopPropagation();
            showMilestoneTimelineForm(overlay, chatId, [button.dataset.id]);
        });
    });
    // 删除
    overlay.querySelectorAll('.bb-mem-delete').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            const pillar = normalizeManagerPillar(btn.dataset.pillar);
            const ok = confirm('确定删除这条记录吗？');
            if (!ok) return;
            if (pillar === 'npc') await removeNpcProfile(chatId, id);
            else if (pillar === 'item') await removeItem(chatId, id);
            else if (pillar === 'milestone') await removeTimelineEntry(chatId, id);
            else if (pillar === 'map') { const { removeLocation } = await import('./map-store.js'); await removeLocation(chatId, id); }
            else await removeMemory(chatId, id);
            showToast('已删除', 'info');
            await rerenderManagerList(overlay, chatId);
        });
    });

    // v7.6.0 归档
    overlay.querySelectorAll('.bb-mem-archive').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            const pillar = normalizeManagerPillar(btn.dataset.pillar);
            await archiveEntry(chatId, pillar, id);
            showToast('已归档', 'success');
            await rerenderManagerList(overlay, chatId);
        });
    });

    // v8.4.5 发送到线索板
    overlay.querySelectorAll('.bb-mem-to-clue').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const { addClueNode } = await import('./clue-board.js');
            await addClueNode(chatId, {
                refType: btn.dataset.pillar,
                refId: btn.dataset.id,
                label: btn.dataset.label || '',
            });
            showToast('已添加到线索板', 'success');
        });
    });

    // 编辑
    overlay.querySelectorAll('.bb-mem-re-extract').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const floor = parseInt(btn.dataset.floor, 10);
            if (isNaN(floor)) return;
            btn.disabled = true;
            const origHTML = btn.innerHTML;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
            try {
                const ctx2 = SillyTavern.getContext();
                const chat = ctx2.chat || [];
                if (floor < 0 || floor >= chat.length) throw new Error('楼层不存在');
                const aiMsg = chat[floor];
                if (!aiMsg || aiMsg.is_user) throw new Error('不是AI消息');
                let userMsg = '';
                for (let j = floor - 1; j >= 0; j--) {
                    if (chat[j].is_user && chat[j].mes) { userMsg = chat[j].mes; break; }
                }
                const { computeExchangeHash } = await import('./message-state.js');
                const exchangeHash = computeExchangeHash(userMsg, aiMsg.mes || '');
                await deleteByExchange(chatId, exchangeHash);
                await unmarkExchangeProcessed(chatId, exchangeHash); // v6.1.6
                aiMsg._bbmem_extracted = false;
                aiMsg._bbmem_pendingExtraction = true;
                try { ctx2.saveChatDebounced(); } catch {}
                showToast('已清理，将自动重新提取', 'success');
            } catch (err) {
                showToast('重提失败: ' + err.message, 'error');
            } finally {
                btn.disabled = false;
                btn.innerHTML = origHTML;
            }
        });
    });

    overlay.querySelectorAll('.bb-mem-edit').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            const pillar = btn.dataset.pillar;
            showQuickEditForm(overlay, chatId, id, pillar);
        });
    });
    overlay.querySelectorAll('.bb-npc-biography').forEach(btn => {
        btn.addEventListener('click', async event => {
            event.stopPropagation(); btn.disabled = true;
            try {
                const { openNpcBiography } = await import('./npc-biography.js');
                await openNpcBiography(chatId, btn.dataset.id, () => rerenderManagerList(overlay, chatId));
            } catch (error) { showToast(error.message, 'error'); }
            finally { btn.disabled = false; }
        });
    });

    // 升降格按钮
    overlay.querySelectorAll('.bb-mem-tier-up').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            const mems = await getMemories(chatId);
            const mem = mems.find(m => m.id === id);
            if (!mem) return;
            const tiers = ['transient', 'stable', 'core', 'eternal'];
            const idx = tiers.indexOf(mem.memoryTier || 'transient');
            const newTier = tiers[Math.min(idx + 1, 3)];
            await updateMemory(chatId, id, { memoryTier: newTier, updatedAt: Date.now() });
            showToast(`已升格为 ${newTier === 'transient' ? '模糊' : newTier}`, 'info');
            await rerenderManagerList(overlay, chatId);
        });
    });
    overlay.querySelectorAll('.bb-mem-tier-down').forEach(btn => {
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            const mems = await getMemories(chatId);
            const mem = mems.find(m => m.id === id);
            if (!mem) return;
            const tiers = ['transient', 'stable', 'core', 'eternal'];
            const idx = tiers.indexOf(mem.memoryTier || 'transient');
            const newTier = tiers[Math.max(idx - 1, 0)];
            await updateMemory(chatId, id, { memoryTier: newTier, updatedAt: Date.now() });
            showToast(`已降格为 ${newTier === 'transient' ? '模糊' : newTier}`, 'info');
            await rerenderManagerList(overlay, chatId);
        });
    });

    // 模糊记忆展开/收起
    overlay.querySelectorAll('.bb-mem-fuzzy-toggle').forEach(btn => {
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const id = btn.dataset.id;
            const fullEl = overlay.querySelector(`.bb-mem-fuzzy-full[data-id="${id}"]`);
            if (fullEl) {
                const isVisible = fullEl.style.display !== 'none';
                fullEl.style.display = isVisible ? 'none' : 'block';
                btn.innerHTML = isVisible
                    ? '<i class="fa-solid fa-chevron-down"></i> 展开'
                    : '<i class="fa-solid fa-chevron-up"></i> 收起';
            }
        });
    });
}

// ═══ 详细添加表单 ═══

function showQuickAddForm(overlay, chatId) {
    let currentPillar = 'mem';
    const pillarOpts = { mem: '记忆条目', npc: 'NPC档案', item: '物品', milestone: '里程碑', map: '地图地点' };

    const formOverlay = createManagerFormOverlay();

    function buildFormHTML(pillar) {
        const p = pillar;
        return `
        <div class="bb-mem-form-popup" style="background:var(--SmartThemeChatTintColor,#1e1e2e);border:1px solid var(--SmartThemeBorderColor,#444);border-radius:12px;width:100%;max-width:600px;max-height:85vh;display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,0.5);">
            <div style="display:flex;align-items:center;padding:14px 18px;border-bottom:1px solid var(--SmartThemeBorderColor,#444);">
                <h3 style="margin:0;"><i class="fa-solid fa-plus"></i> 添加条目</h3>
                <span style="flex:1;"></span>
                <button class="bb-form-close" style="background:none;border:none;color:inherit;font-size:22px;cursor:pointer;opacity:0.6;">&times;</button>
            </div>
            <div style="display:flex;gap:4px;padding:8px 18px;border-bottom:1px solid var(--SmartThemeBorderColor,#444);">
                ${Object.entries(pillarOpts).map(([k,v]) =>
                    `<button class="menu_button bb-form-pillar-tab" data-pillar="${k}" style="${k === p ? 'background:#ba68c8;color:#fff;' : ''}font-size:0.85em;">${v}</button>`
                ).join('')}
            </div>
            <div style="flex:1;overflow-y:auto;padding:14px 18px;">
                ${buildPillarFormFields(p)}
            </div>
            <div style="display:flex;gap:8px;padding:12px 18px;border-top:1px solid var(--SmartThemeBorderColor,#444);">
                <button class="menu_button bb-form-cancel" style="flex:1;">取消</button>
                <button class="menu_button bb-form-save" style="flex:1;background:#4caf50;color:#fff;">保存</button>
            </div>
        </div>`;
    }

    function buildPillarFormFields(p) {
        switch (p) {
            case 'npc': return `
                <label style="font-size:0.85em;">姓名 <span style="color:#f44336;">*</span></label>
                <input class="bb-input bb-f-name" placeholder="角色姓名" style="width:100%;margin-bottom:8px;" />
                <label style="font-size:0.85em;">别名 <small style="opacity:0.55;">用于识别同一角色，逗号分隔</small></label>
                <input class="bb-input bb-f-aliases" placeholder="昵称、旧称、称号" style="width:100%;margin-bottom:8px;" />
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">身份</label><input class="bb-input bb-f-role" placeholder="如：王国骑士" style="width:100%;margin-bottom:8px;" /></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">位置</label><input class="bb-input bb-f-location" placeholder="所在地点" list="bb-location-datalist" style="width:100%;margin-bottom:8px;" /></div>
                </div>
                <label style="font-size:0.85em;">性格</label>
                <textarea class="bb-input bb-f-personality" placeholder="性格特点..." rows="2" style="width:100%;margin-bottom:8px;"></textarea>
                <label style="font-size:0.85em;">外貌</label>
                <textarea class="bb-input bb-f-appearance" placeholder="外貌描述..." rows="2" style="width:100%;margin-bottom:8px;"></textarea>
                <label style="font-size:0.85em;">关系</label>
                <input class="bb-input bb-f-relationships" placeholder="与其他人物的关系，逗号分隔" style="width:100%;margin-bottom:8px;" />
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">NPC等级</label><select class="bb-input bb-f-npcTier" style="width:100%;margin-bottom:8px;">${Object.values(NPC_TIERS).map(t => `<option value="${t.id}" ${t.id === 'minor' ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">标签</label><input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" /></div>
                </div>`;
            case 'item': return `
                <label style="font-size:0.85em;">名称 <span style="color:#f44336;">*</span></label>
                <input class="bb-input bb-f-name" placeholder="物品名称" style="width:100%;margin-bottom:8px;" />
                <label style="font-size:0.85em;">别名 <small style="opacity:0.55;">用于合并不同描述，逗号分隔</small></label>
                <input class="bb-input bb-f-aliases" placeholder="简称、旧称、外观描述名" style="width:100%;margin-bottom:8px;" />
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">持有者</label><input class="bb-input bb-f-owner" placeholder="当前持有者" style="width:100%;margin-bottom:8px;" /></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">状态</label><select class="bb-input bb-f-status" style="width:100%;margin-bottom:8px;"><option value="held">持有中</option><option value="used">已使用</option><option value="lost">已丢失</option><option value="destroyed">已销毁</option></select></div>
                </div>
                <label style="font-size:0.85em;">所在地点</label>
                <input class="bb-input bb-f-location" placeholder="物品所在的地图地点（v8.7.0）" style="width:100%;margin-bottom:8px;" />
                <label style="font-size:0.85em;">重要性</label>
                <input class="bb-input bb-f-significance" placeholder="对剧情的重要性" style="width:100%;margin-bottom:8px;" />
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">物品等级</label><select class="bb-input bb-f-itemTier" style="width:100%;margin-bottom:8px;">${Object.values(ITEM_TIERS).map(t => `<option value="${t.id}" ${t.id === 'consumable' ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">注入层级</label><select class="bb-input bb-f-memoryTier" style="width:100%;margin-bottom:8px;"><option value="transient">积灰</option><option value="stable" selected>稳定·向量命中</option><option value="core">核心·常驻</option><option value="eternal">永恒·常驻</option></select></div>
                </div>
                <label style="font-size:0.85em;">标签</label>
                <input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />`;
            case 'milestone':
            case 'timeline': return `
                <label style="font-size:0.85em;">标题 <span style="color:#f44336;">*</span></label>
                <input class="bb-input bb-f-title" placeholder="事件标题" style="width:100%;margin-bottom:8px;" />
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">故事时间</label><input class="bb-input bb-f-storyTime" placeholder="如：第三天清晨" style="width:100%;margin-bottom:8px;" /></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">状态</label><select class="bb-input bb-f-status" style="width:100%;margin-bottom:8px;"><option value="ongoing" selected>进行中</option><option value="ended">已结束</option><option value="foreshadow">伏笔</option></select></div>
                </div>
                <label style="font-size:0.85em;">事件描述</label>
                <textarea class="bb-input bb-f-event" placeholder="事件内容..." rows="3" style="width:100%;margin-bottom:8px;"></textarea>
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">参与者</label><input class="bb-input bb-f-participants" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" /></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">地点</label><input class="bb-input bb-f-location" placeholder="事件地点" list="bb-location-datalist" style="width:100%;margin-bottom:8px;" /></div>
                </div>
                <label style="font-size:0.85em;">注入层级</label>
                <select class="bb-input bb-f-memoryTier" style="width:100%;margin-bottom:8px;"><option value="stable" selected>稳定·向量命中</option><option value="eternal">永恒·常驻</option></select>
                <label style="font-size:0.85em;">影响</label>
                <input class="bb-input bb-f-impact" placeholder="对剧情的影响" style="width:100%;margin-bottom:8px;" />
                <label style="font-size:0.85em;">标签</label>
                <input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />`;
            case 'mem': default: return `
                <label style="font-size:0.85em;">标题 <span style="color:#f44336;">*</span></label>
                <input class="bb-input bb-f-title" placeholder="记忆标题（3-8字）" style="width:100%;margin-bottom:8px;" />
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">类型</label><select class="bb-input bb-f-type" style="width:100%;margin-bottom:8px;">${Object.values(MEMORY_TYPES).map(t => `<option value="${t.id}" ${t.id === 'event' ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">等级</label><select class="bb-input bb-f-memoryTier" style="width:100%;margin-bottom:8px;"><option value="transient">模糊</option><option value="stable" selected>稳固</option><option value="core">核心</option><option value="eternal">永恒</option></select></div>
                </div>
                ${buildEternalPriorityField()}
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
                    <label style="font-size:0.85em;display:flex;align-items:center;gap:4px;cursor:pointer;">
                        <input type="checkbox" class="bb-f-archived" style="width:auto;margin:0;" />
                        <i class="fa-solid fa-box-archive" style="opacity:0.5;"></i> 已归档
                    </label>
                </div>
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">真值状态</label><select class="bb-input bb-f-truthStatus" style="width:100%;margin-bottom:8px;">${Object.entries(TRUTH_STATUS).map(([k,v]) => `<option value="${k}" ${k === 'true' ? 'selected' : ''}>${v.label}</option>`).join('')}</select></div>
                    <div style="flex:1;"></div>
                </div>
                <label style="font-size:0.85em;">内容</label>
                <textarea class="bb-input bb-f-content" placeholder="记忆内容..." rows="3" style="width:100%;margin-bottom:8px;"></textarea>
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">主体</label><input class="bb-input bb-f-subject" placeholder="记忆主体" style="width:100%;margin-bottom:8px;" /></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">对象</label><input class="bb-input bb-f-target" placeholder="记忆对象" style="width:100%;margin-bottom:8px;" /></div>
                </div>
                <label style="font-size:0.85em;">摘要</label>
                <textarea class="bb-input bb-f-summary" placeholder="一句话摘要" rows="1" style="width:100%;margin-bottom:8px;"></textarea>
                <label style="font-size:0.85em;">原话</label>
                <textarea class="bb-input bb-f-verbatim" placeholder="角色原话（可选）" rows="1" style="width:100%;margin-bottom:8px;"></textarea>
                <label style="font-size:0.85em;">隐藏备注 <small style="opacity:0.55;">AI 可见，用户列表默认不展开；每行一条</small></label>
                <textarea class="bb-input bb-f-hiddenNotes" placeholder="[note] 只给 AI 看的备注&#10;[secret|noinject] 保留但不注入" rows="3" style="width:100%;margin-bottom:8px;"></textarea>
                <div style="display:flex;gap:8px;">
                    <div style="flex:1;"><label style="font-size:0.85em;">重要性: <span class="bb-f-importance-val">50</span>%</label><input type="range" class="bb-f-importance" min="0" max="100" value="50" style="width:100%;" /></div>
                    <div style="flex:1;"><label style="font-size:0.85em;">情感权重: <span class="bb-f-emotional-val">0</span>%</label><input type="range" class="bb-f-emotional" min="0" max="100" value="0" style="width:100%;" /></div>
                </div>
                <label style="font-size:0.85em;">标签</label>
                <input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />`;
        }
    }

    const render = (pillar) => {
        formOverlay.innerHTML = buildFormHTML(pillar);
        applyManagerFormLayer(formOverlay);
        bindFormEvents(formOverlay, chatId, pillar);
    };

    render(currentPillar);
    formOverlay.addEventListener('click', (e) => { if (e.target === formOverlay) formOverlay.remove(); });
}

function bindFormEvents(formOverlay, chatId, initialPillar) {
    let currentPillar = initialPillar;
    mountAdditionalEntryFields(formOverlay, chatId, currentPillar);
    bindEternalPriorityVisibility(formOverlay);

    formOverlay.querySelector('.bb-form-close')?.addEventListener('click', () => formOverlay.remove());
    formOverlay.querySelector('.bb-form-cancel')?.addEventListener('click', () => formOverlay.remove());

    formOverlay.querySelectorAll('.bb-form-pillar-tab').forEach(tab => {
        tab.addEventListener('click', () => {
            currentPillar = tab.dataset.pillar;
            formOverlay.innerHTML = buildFormHTML_inner(currentPillar);
            bindFormEvents(formOverlay, chatId, currentPillar);
        });
    });

    // Slider sync
    formOverlay.querySelector('.bb-f-importance')?.addEventListener('input', function() {
        const val = formOverlay.querySelector('.bb-f-importance-val');
        if (val) val.textContent = this.value;
    });
    formOverlay.querySelector('.bb-f-emotional')?.addEventListener('input', function() {
        const val = formOverlay.querySelector('.bb-f-emotional-val');
        if (val) val.textContent = this.value;
    });

    formOverlay.querySelector('.bb-form-save')?.addEventListener('click', async () => {
        const btn = formOverlay.querySelector('.bb-form-save');
        const origHTML = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 保存中...';
        try {
            const data = collectFormData(formOverlay, currentPillar);
            if (formOverlay.querySelector('.bb-f-timelineId')?.disabled) throw new Error('时间线尚未读取完成，请稍后重试');
            if (!data.name && !data.title) { showToast('请至少填写标题/名称', 'warning'); btn.disabled = false; btn.innerHTML = origHTML; return; }
            const prepared = await prepareManualEntryData(data, currentPillar);
            switch (currentPillar) {
                case 'npc': await addNpcProfile(chatId, prepared); break;
                case 'item': await addItem(chatId, prepared); break;
                case 'milestone':
                case 'timeline': await addTimelineEntry(chatId, prepared); break;
                case 'map': { const { addLocation } = await import('./map-store.js'); await addLocation(chatId, prepared); break; }
                default: await addMemory(chatId, prepared); break;
            }
            showToast('已添加', 'success');
            formOverlay.remove();
            const managerOverlay = document.querySelector('.bb-mem-overlay');
            if (managerOverlay) { await rerenderManagerList(managerOverlay, chatId); updateCurrentSlotBar(managerOverlay, chatId); }
        } catch (e) { showToast(`保存失败: ${e.message}`, 'error'); btn.disabled = false; btn.innerHTML = origHTML; }
    });
}

function buildFormHTML_inner(pillar) {
    const pillarOpts = { mem: '记忆条目', npc: 'NPC档案', item: '物品', milestone: '里程碑', map: '地图地点' };
    return `
    <div class="bb-mem-form-popup" style="background:var(--SmartThemeChatTintColor,#1e1e2e);border:1px solid var(--SmartThemeBorderColor,#444);border-radius:12px;width:100%;max-width:600px;max-height:85vh;display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,0.5);">
        <div style="display:flex;align-items:center;padding:14px 18px;border-bottom:1px solid var(--SmartThemeBorderColor,#444);">
            <h3 style="margin:0;"><i class="fa-solid fa-plus"></i> 添加条目</h3>
            <span style="flex:1;"></span>
            <button class="bb-form-close" style="background:none;border:none;color:inherit;font-size:22px;cursor:pointer;opacity:0.6;">&times;</button>
        </div>
        <div style="display:flex;gap:4px;padding:8px 18px;border-bottom:1px solid var(--SmartThemeBorderColor,#444);">
            ${Object.entries(pillarOpts).map(([k,v]) =>
                `<button class="menu_button bb-form-pillar-tab" data-pillar="${k}" style="${k === pillar ? 'background:#ba68c8;color:#fff;' : ''}font-size:0.85em;">${v}</button>`
            ).join('')}
        </div>
        <div style="flex:1;overflow-y:auto;padding:14px 18px;">
            ${buildPillarFormFields_inner(pillar)}
        </div>
        <div style="display:flex;gap:8px;padding:12px 18px;border-top:1px solid var(--SmartThemeBorderColor,#444);">
            <button class="menu_button bb-form-cancel" style="flex:1;">取消</button>
            <button class="menu_button bb-form-save" style="flex:1;background:#4caf50;color:#fff;">保存</button>
        </div>
    </div>`;
}

function buildPillarFormFields_inner(p) {
    switch (p) {
        case 'npc': return `
            <label style="font-size:0.85em;">姓名 <span style="color:#f44336;">*</span></label><input class="bb-input bb-f-name" placeholder="角色姓名" style="width:100%;margin-bottom:8px;" />
            <label style="font-size:0.85em;">别名 <small style="opacity:0.55;">用于识别同一角色，逗号分隔</small></label><input class="bb-input bb-f-aliases" placeholder="昵称、旧称、称号" style="width:100%;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">身份</label><input class="bb-input bb-f-role" placeholder="如：王国骑士" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;"><label style="font-size:0.85em;">位置</label><input class="bb-input bb-f-location" placeholder="所在地点" list="bb-location-datalist" style="width:100%;margin-bottom:8px;" /></div></div>
            <label style="font-size:0.85em;">性格</label><textarea class="bb-input bb-f-personality" placeholder="性格特点..." rows="2" style="width:100%;margin-bottom:8px;"></textarea>
            <label style="font-size:0.85em;">外貌</label><textarea class="bb-input bb-f-appearance" placeholder="外貌描述..." rows="2" style="width:100%;margin-bottom:8px;"></textarea>
            <label style="font-size:0.85em;">关系</label><input class="bb-input bb-f-relationships" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">NPC等级</label><select class="bb-input bb-f-npcTier" style="width:100%;margin-bottom:8px;">${Object.values(NPC_TIERS).map(t => `<option value="${t.id}" ${t.id === 'minor' ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div><div style="flex:1;"><label style="font-size:0.85em;">标签</label><input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" /></div></div>`;
        case 'item': return `
            <label style="font-size:0.85em;">名称 <span style="color:#f44336;">*</span></label><input class="bb-input bb-f-name" placeholder="物品名称" style="width:100%;margin-bottom:8px;" />
            <label style="font-size:0.85em;">别名 <small style="opacity:0.55;">用于合并不同描述，逗号分隔</small></label><input class="bb-input bb-f-aliases" placeholder="简称、旧称、外观描述名" style="width:100%;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">持有者</label><input class="bb-input bb-f-owner" placeholder="当前持有者" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;"><label style="font-size:0.85em;">状态</label><select class="bb-input bb-f-status" style="width:100%;margin-bottom:8px;"><option value="held">持有中</option><option value="used">已使用</option><option value="lost">已丢失</option><option value="destroyed">已销毁</option></select></div></div>
            <label style="font-size:0.85em;">所在地点</label><input class="bb-input bb-f-location" placeholder="物品所在的地图地点" list="bb-location-datalist" style="width:100%;margin-bottom:8px;" />
            <label style="font-size:0.85em;">重要性</label><input class="bb-input bb-f-significance" placeholder="对剧情的重要性" style="width:100%;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">物品等级</label><select class="bb-input bb-f-itemTier" style="width:100%;margin-bottom:8px;">${Object.values(ITEM_TIERS).map(t => `<option value="${t.id}" ${t.id === 'consumable' ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div><div style="flex:1;"><label style="font-size:0.85em;">注入层级</label><select class="bb-input bb-f-memoryTier" style="width:100%;margin-bottom:8px;"><option value="transient">积灰</option><option value="stable" selected>稳定·向量命中</option><option value="core">核心·常驻</option><option value="eternal">永恒·常驻</option></select></div></div>
            <label style="font-size:0.85em;">标签</label><input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />`;
        case 'milestone':
        case 'timeline': return `
            <label style="font-size:0.85em;">标题 <span style="color:#f44336;">*</span></label><input class="bb-input bb-f-title" placeholder="事件标题" style="width:100%;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">故事时间</label><input class="bb-input bb-f-storyTime" placeholder="如：第三天清晨" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;"><label style="font-size:0.85em;">状态</label><select class="bb-input bb-f-status" style="width:100%;margin-bottom:8px;"><option value="ongoing" selected>进行中</option><option value="ended">已结束</option><option value="foreshadow">伏笔</option></select></div></div>
            <label style="font-size:0.85em;">事件描述</label><textarea class="bb-input bb-f-event" placeholder="事件内容..." rows="3" style="width:100%;margin-bottom:8px;"></textarea>
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">参与者</label><input class="bb-input bb-f-participants" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;"><label style="font-size:0.85em;">地点</label><input class="bb-input bb-f-location" placeholder="事件地点" list="bb-location-datalist" style="width:100%;margin-bottom:8px;" /></div></div>
            <label style="font-size:0.85em;">注入层级</label><select class="bb-input bb-f-memoryTier" style="width:100%;margin-bottom:8px;"><option value="stable" selected>稳定·向量命中</option><option value="eternal">永恒·常驻</option></select>
            <label style="font-size:0.85em;">影响</label><input class="bb-input bb-f-impact" placeholder="对剧情的影响" style="width:100%;margin-bottom:8px;" />
            <label style="font-size:0.85em;">子条目</label>
            <div class="bb-subentries-container" style="margin-bottom:8px;"></div>
            <button type="button" class="menu_button bb-subentry-add" style="font-size:0.8em;width:100%;margin-bottom:8px;"><i class="fa-solid fa-plus"></i> 添加子条目</button>
            <label style="font-size:0.85em;">标签</label><input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />`;
        case 'map': return `
            <label style="font-size:0.85em;">地点名称 <span style="color:#f44336;">*</span></label>
            <input class="bb-input bb-f-name" placeholder="地点名称" style="width:100%;margin-bottom:8px;" />
            <label style="font-size:0.85em;">描述</label>
            <textarea class="bb-input bb-f-desc" rows="3" placeholder="地点描述" style="width:100%;margin-bottom:8px;resize:vertical;"></textarea>
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">区域</label><input class="bb-input bb-f-region" placeholder="如：中原" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;"><label style="font-size:0.85em;">父地点</label><select class="bb-input bb-f-parentid" style="width:100%;margin-bottom:8px;"><option value="">(无)</option></select></div></div>
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">现实参考</label><input class="bb-input bb-f-realref" placeholder="可选" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;display:flex;align-items:flex-end;padding-bottom:8px;"><label style="font-size:0.85em;display:flex;align-items:center;gap:4px;"><input type="checkbox" class="bb-f-mapResident" /> 常驻地点</label></div></div>`;
        case 'mem': default: return `
            <label style="font-size:0.85em;">标题 <span style="color:#f44336;">*</span></label><input class="bb-input bb-f-title" placeholder="记忆标题（3-8字）" style="width:100%;margin-bottom:8px;" />
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">类型</label><select class="bb-input bb-f-type" style="width:100%;margin-bottom:8px;">${Object.values(MEMORY_TYPES).map(t => `<option value="${t.id}" ${t.id === 'event' ? 'selected' : ''}>${t.label}</option>`).join('')}</select></div><div style="flex:1;"><label style="font-size:0.85em;">等级</label><select class="bb-input bb-f-memoryTier" style="width:100%;margin-bottom:8px;"><option value="transient">模糊</option><option value="stable" selected>稳固</option><option value="core">核心</option><option value="eternal">永恒</option></select></div></div>
            ${buildEternalPriorityField()}
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;"><label style="font-size:0.85em;display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" class="bb-f-archived" style="width:auto;margin:0;" /><i class="fa-solid fa-box-archive" style="opacity:0.5;"></i> 已归档</label></div>
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">真值状态</label><select class="bb-input bb-f-truthStatus" style="width:100%;margin-bottom:8px;">${Object.entries(TRUTH_STATUS).map(([k,v]) => `<option value="${k}" ${k === 'true' ? 'selected' : ''}>${v.label}</option>`).join('')}</select></div><div style="flex:1;"></div></div>
            <label style="font-size:0.85em;">内容</label><textarea class="bb-input bb-f-content" placeholder="记忆内容..." rows="3" style="width:100%;margin-bottom:8px;"></textarea>
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">主体</label><input class="bb-input bb-f-subject" placeholder="记忆主体" style="width:100%;margin-bottom:8px;" /></div><div style="flex:1;"><label style="font-size:0.85em;">对象</label><input class="bb-input bb-f-target" placeholder="记忆对象" style="width:100%;margin-bottom:8px;" /></div></div>
            <label style="font-size:0.85em;">摘要</label><textarea class="bb-input bb-f-summary" placeholder="一句话摘要" rows="1" style="width:100%;margin-bottom:8px;"></textarea>
            <label style="font-size:0.85em;">原话</label><textarea class="bb-input bb-f-verbatim" placeholder="角色原话（可选）" rows="1" style="width:100%;margin-bottom:8px;"></textarea>
            <label style="font-size:0.85em;">隐藏备注 <small style="opacity:0.55;">AI 可见，用户列表默认不展开；每行一条</small></label>
            <textarea class="bb-input bb-f-hiddenNotes" placeholder="[note] 只给 AI 看的备注&#10;[secret|noinject] 保留但不注入" rows="3" style="width:100%;margin-bottom:8px;"></textarea>
            <div style="display:flex;gap:8px;"><div style="flex:1;"><label style="font-size:0.85em;">重要性: <span class="bb-f-importance-val">50</span>%</label><input type="range" class="bb-f-importance" min="0" max="100" value="50" style="width:100%;" /></div><div style="flex:1;"><label style="font-size:0.85em;">情感权重: <span class="bb-f-emotional-val">0</span>%</label><input type="range" class="bb-f-emotional" min="0" max="100" value="0" style="width:100%;" /></div></div>
            <label style="font-size:0.85em;">标签</label><input class="bb-input bb-f-tags" placeholder="逗号分隔" style="width:100%;margin-bottom:8px;" />`;
    }
}

function collectFormData(formEl, pillar) {
    const g = (cls) => formEl.querySelector('.' + cls)?.value?.trim() || '';
    const tagsStr = g('bb-f-tags');
    const tags = tagsStr ? tagsStr.split(/[,，]/).map(t => t.trim()).filter(Boolean) : [];
    switch (pillar) {
        case 'npc': return {
            name: g('bb-f-name'), aliases: g('bb-f-aliases').split(/[,，]/).map(s => s.trim()).filter(Boolean), role: g('bb-f-role'), personality: g('bb-f-personality'),
            storyTime: g('bb-f-storyTime'),
            appearance: g('bb-f-appearance'), location: g('bb-f-location'),
            relationships: g('bb-f-relationships').split(/[,，]/).map(s => s.trim()).filter(Boolean),
            npcTier: formEl.querySelector('.bb-f-npcTier')?.value || 'minor', tags, source: 'manual',
        };
        case 'item': {
            const memoryTier = formEl.querySelector('.bb-f-memoryTier')?.value || 'stable';
            return {
                name: g('bb-f-name'), aliases: g('bb-f-aliases').split(/[,，]/).map(s => s.trim()).filter(Boolean), owner: g('bb-f-owner'),
                storyTime: g('bb-f-storyTime'),
                location: g('bb-f-location'),
                status: formEl.querySelector('.bb-f-status')?.value || 'held',
                significance: g('bb-f-significance'),
                itemTier: formEl.querySelector('.bb-f-itemTier')?.value || 'consumable',
                memoryTier,
                keepPermanent: memoryTier === 'eternal',
                tags, source: 'manual',
            };
        }
        case 'map': return {
            name: g('bb-f-name'), description: g('bb-f-desc'),
            region: g('bb-f-region'), parentId: formEl.querySelector('.bb-f-parentid')?.value || null,
            realWorldRef: g('bb-f-realref'),
            memoryTier: formEl.querySelector('.bb-f-mapResident')?.checked ? 'core' : 'transient',
            keepPermanent: formEl.querySelector('.bb-f-mapResident')?.checked || false,
            source: 'manual',
        };
        case 'milestone':
        case 'timeline': {
            const subs = [];
            formEl.querySelectorAll('.bb-subentry-row').forEach(row => {
                const desc = row.querySelector('.bb-subentry-desc')?.value?.trim();
                const id = row.dataset.subId || '';
                if (desc) subs.push({ id: id || generateSubEntryId(), description: desc, createdAt: Date.now() });
            });
            const memoryTier = formEl.querySelector('.bb-f-memoryTier')?.value || 'stable';
            return {
                title: g('bb-f-title'), storyTime: g('bb-f-storyTime'),
                timelineId: g('bb-f-timelineId'),
                status: formEl.querySelector('.bb-f-status')?.value || 'ongoing',
                event: g('bb-f-event'), content: g('bb-f-event'),
                participants: g('bb-f-participants').split(/[,，]/).map(s => s.trim()).filter(Boolean),
                location: g('bb-f-location'), impact: g('bb-f-impact'),
                isActive: (formEl.querySelector('.bb-f-status')?.value || 'ongoing') === 'ongoing',
                memoryTier,
                injectionMode: memoryTier === 'eternal' ? 'resident' : 'vector',
                subEntries: subs, tags, source: 'manual',
            };
        }
        case 'mem': default: return {
            title: g('bb-f-title'), type: formEl.querySelector('.bb-f-type')?.value || 'event',
            storyTime: g('bb-f-storyTime'),
            content: g('bb-f-content'), summary: g('bb-f-summary'), verbatim: g('bb-f-verbatim'),
            subject: g('bb-f-subject'), target: g('bb-f-target'),
            memoryTier: formEl.querySelector('.bb-f-memoryTier')?.value || 'stable',
            eternalInjectionPriority: formEl.querySelector('.bb-f-eternalInjectionPriority')?.value || 'matched',
            truthStatus: formEl.querySelector('.bb-f-truthStatus')?.value || 'true',
            hiddenNotes: parseHiddenNotesFromEditor(g('bb-f-hiddenNotes')),
            importance: parseInt(formEl.querySelector('.bb-f-importance')?.value || '50', 10) / 100,
            emotionalWeight: parseInt(formEl.querySelector('.bb-f-emotional')?.value || '0', 10) / 100,
            archived: formEl.querySelector('.bb-f-archived')?.checked || false,
            tags, source: 'manual',
        };
    }
}

async function prepareManualEntryData(data, pillar) {
    try {
        return await attachEntryEmbedding(data, { force: true, collection: pillar });
    } catch (e) {
        console.warn('[BB-Memory] 手动条目向量化失败:', e.message);
        return data;
    }
}

// ═══ 快速编辑 ═══

async function showQuickEditForm(overlay, chatId, id, pillar) {
    // 加载已有数据
    let entry;
    const lists = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
    ]);
    if (pillar === 'map') {
        const { getLocations } = await import('./map-store.js');
        const locs = await getLocations(chatId);
        entry = locs.find(l => l.id === id);
        if (!entry) { showToast('未找到该地点', 'error'); return; }
        _showQuickFormPopup(overlay, chatId, { mode: 'edit', id, pillar, prefill: entry });
        return;
    }
    if (pillar === 'npc') entry = lists[0].find(e => e.id === id);
    else if (pillar === 'item') entry = lists[1].find(e => e.id === id);
    else if (pillar === 'milestone') entry = lists[2].find(e => e.id === id);
    else entry = lists[3].find(e => e.id === id);

    if (!entry) { showToast('未找到该条目', 'error'); return; }

    // 复用添加表单的弹出层，预填数据
    _showQuickFormPopup(overlay, chatId, { mode: 'edit', id, pillar, prefill: entry });
}

// ═══ 通用弹出表单（添加/编辑共用） ═══

function _showQuickFormPopup(managerOverlay, chatId, { mode, id, pillar, prefill }) {
    const isEdit = mode === 'edit';
    const titleText = isEdit ? '编辑条目' : '添加条目';
    const titleIcon = isEdit ? 'fa-pen-to-square' : 'fa-plus';

    const formOverlay = createManagerFormOverlay();

    const render = () => {
        formOverlay.innerHTML = `
        <div class="bb-mem-form-popup" style="background:var(--SmartThemeChatTintColor,#1e1e2e);border:1px solid var(--SmartThemeBorderColor,#444);border-radius:12px;width:100%;max-width:600px;max-height:85vh;display:flex;flex-direction:column;box-shadow:0 8px 32px rgba(0,0,0,0.5);">
            <div style="display:flex;align-items:center;padding:14px 18px;border-bottom:1px solid var(--SmartThemeBorderColor,#444);">
                <h3 style="margin:0;"><i class="fa-solid ${titleIcon}"></i> ${titleText}</h3>
                <span style="flex:1;"></span>
                ${!isEdit ? '' : `<span style="font-size:0.8em;opacity:0.5;margin-right:8px;">${escapeHtml(pillar)}</span>`}
                <button class="bb-form-close" style="background:none;border:none;color:inherit;font-size:22px;cursor:pointer;opacity:0.6;">&times;</button>
            </div>
            <div style="flex:1;overflow-y:auto;padding:14px 18px;">
                ${buildPillarFormFields_inner(pillar)}
            </div>
            <div style="display:flex;gap:8px;padding:12px 18px;border-top:1px solid var(--SmartThemeBorderColor,#444);">
                <button class="menu_button bb-form-cancel" style="flex:1;">取消</button>
                <button class="menu_button bb-form-save" style="flex:1;background:#4caf50;color:#fff;">${isEdit ? '更新' : '保存'}</button>
            </div>
        </div>`;
        applyManagerFormLayer(formOverlay);

        // 预填数据
        if (prefill) {
            const setVal = (cls, val) => { const el = formOverlay.querySelector('.' + cls); if (el) el.value = val || ''; };
            const setCheck = (cls, val) => { const el = formOverlay.querySelector('.' + cls); if (el) el.checked = !!val; };
            const tagsStr = Array.isArray(prefill.tags)
                ? prefill.tags.map(t => typeof t === 'string' ? t : t.name || t).filter(Boolean).join(', ')
                : '';

            switch (pillar) {
                case 'npc':
                    setVal('bb-f-name', prefill.name);
                    setVal('bb-f-aliases', Array.isArray(prefill.aliases) ? prefill.aliases.join(', ') : '');
                    setVal('bb-f-role', prefill.role);
                    setVal('bb-f-personality', prefill.personality);
                    setVal('bb-f-appearance', prefill.appearance);
                    setVal('bb-f-location', prefill.location);
                    setVal('bb-f-relationships', Array.isArray(prefill.relationships) ? prefill.relationships.map(r => typeof r === 'string' ? r : r.name || '').filter(Boolean).join(', ') : '');
                    if (prefill.npcTier) { const el = formOverlay.querySelector('.bb-f-npcTier'); if (el) el.value = prefill.npcTier; }
                    setVal('bb-f-tags', tagsStr);
                    break;
                case 'item':
                    setVal('bb-f-name', prefill.name);
                    setVal('bb-f-aliases', Array.isArray(prefill.aliases) ? prefill.aliases.join(', ') : '');
                    setVal('bb-f-owner', prefill.owner);
                    setVal('bb-f-location', prefill.location);
                    if (prefill.status) { const el = formOverlay.querySelector('.bb-f-status'); if (el) el.value = prefill.status; }
                    setVal('bb-f-significance', prefill.significance);
                    if (prefill.itemTier) { const el = formOverlay.querySelector('.bb-f-itemTier'); if (el) el.value = prefill.itemTier; }
                    {
                        const el = formOverlay.querySelector('.bb-f-memoryTier');
                        if (el) el.value = prefill.memoryTier === 'core' && !prefill.keepPermanent ? 'core' : (prefill.keepPermanent || prefill.memoryTier === 'eternal')
                            ? 'eternal'
                            : (prefill.memoryTier === 'transient' ? 'transient' : 'stable');
                    }
                    setVal('bb-f-tags', tagsStr);
                    break;
                case 'milestone':
                case 'timeline':
                    setVal('bb-f-title', prefill.title || prefill.event);
                    setVal('bb-f-storyTime', prefill.storyTime);
                    if (prefill.status) { const el = formOverlay.querySelector('.bb-f-status'); if (el) el.value = prefill.status; }
                    else if (prefill.isActive) { const el = formOverlay.querySelector('.bb-f-status'); if (el) el.value = 'ongoing'; }
                    setVal('bb-f-event', prefill.event || prefill.summary || '');
                    setVal('bb-f-participants', Array.isArray(prefill.participants) ? prefill.participants.join(', ') : '');
                    setVal('bb-f-location', prefill.location);
                    setVal('bb-f-impact', prefill.impact);
                    { const el = formOverlay.querySelector('.bb-f-memoryTier'); if (el) el.value = (prefill.memoryTier === 'stable' || prefill.injectionMode === 'vector') ? 'stable' : 'eternal'; }
                    setVal('bb-f-tags', tagsStr);
                    // v8.0.0 预填子条目
                    if (Array.isArray(prefill.subEntries)) {
                        const container = formOverlay.querySelector('.bb-subentries-container');
                        if (container) {
                            prefill.subEntries.forEach(sub => {
                                addSubEntryRow(container, sub.description || '', sub.id);
                            });
                        }
                    }
                    break;
                case 'map':
                    setVal('bb-f-name', prefill.name);
                    setVal('bb-f-desc', prefill.description);
                    setVal('bb-f-region', prefill.region);
                    setVal('bb-f-realref', prefill.realWorldRef);
                    setCheck('bb-f-mapResident', prefill.memoryTier === 'core' || prefill.memoryTier === 'eternal' || prefill.keepPermanent || prefill.resident);
                    if (prefill.parentId) {
                        const sel = formOverlay.querySelector('.bb-f-parentid');
                        if (sel) sel.value = prefill.parentId;
                    }
                    // 动态填充父地点选项
                    (async () => {
                        try { const { getLocations } = await import('./map-store.js');
                            const locs = await getLocations(chatId);
                            const sel = formOverlay.querySelector('.bb-f-parentid');
                            if (sel) { sel.innerHTML = '<option value="">(无)</option>'; for (const l of locs) { if (l.id !== prefill.id) sel.innerHTML += `<option value="${l.id}">${l.name}</option>`; } if (prefill.parentId) sel.value = prefill.parentId; }
                        } catch {}
                    })();
                    break;
                case 'mem':
                    setVal('bb-f-title', prefill.title);
                    if (prefill.type) { const el = formOverlay.querySelector('.bb-f-type'); if (el) el.value = prefill.type; }
                    if (prefill.memoryTier) { const el = formOverlay.querySelector('.bb-f-memoryTier'); if (el) el.value = prefill.memoryTier; }
                    setVal('bb-f-eternalInjectionPriority', ETERNAL_INJECTION_PRIORITIES[prefill.eternalInjectionPriority] ? prefill.eternalInjectionPriority : 'matched');
                    if (prefill.truthStatus) { const el = formOverlay.querySelector('.bb-f-truthStatus'); if (el) el.value = prefill.truthStatus; }
                    setVal('bb-f-content', prefill.content);
                    setVal('bb-f-subject', prefill.subject);
                    setVal('bb-f-target', prefill.target);
                    setVal('bb-f-summary', prefill.summary);
                    setVal('bb-f-verbatim', prefill.verbatim);
                    setVal('bb-f-hiddenNotes', formatHiddenNotesForEditor(prefill.hiddenNotes));
                    { const el = formOverlay.querySelector('.bb-f-importance'); if (el) { el.value = Math.round((prefill.importance ?? 0.5) * 100); el.dispatchEvent(new Event('input')); } }
                    { const el = formOverlay.querySelector('.bb-f-emotional'); if (el) { el.value = Math.round((prefill.emotionalWeight || 0) * 100); el.dispatchEvent(new Event('input')); } }
                    setCheck('bb-f-archived', prefill.archived || prefill.status === 'archived');
                    setVal('bb-f-tags', tagsStr);
                    break;
            }
        }

        mountAdditionalEntryFields(formOverlay, chatId, pillar, prefill);
        bindFormEvents_inner(formOverlay, chatId, pillar, isEdit ? { id } : null);
    };

    render();

    const close = () => { document.removeEventListener('keydown', onEsc); formOverlay.remove(); };
    const onEsc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onEsc);
    formOverlay.addEventListener('click', (e) => { if (e.target === formOverlay) close(); });
}

// ═══ 编辑模式事件绑定 ═══

function bindFormEvents_inner(formOverlay, chatId, pillar, editInfo) {
    const isEdit = !!editInfo;
    mountAdditionalEntryFields(formOverlay, chatId, pillar);
    bindEternalPriorityVisibility(formOverlay);

    formOverlay.querySelector('.bb-form-close')?.addEventListener('click', () => formOverlay.remove());
    formOverlay.querySelector('.bb-form-cancel')?.addEventListener('click', () => formOverlay.remove());

    // Slider sync
    formOverlay.querySelector('.bb-f-importance')?.addEventListener('input', function () {
        const val = formOverlay.querySelector('.bb-f-importance-val');
        if (val) val.textContent = this.value;
    });
    formOverlay.querySelector('.bb-f-emotional')?.addEventListener('input', function () {
        const val = formOverlay.querySelector('.bb-f-emotional-val');
        if (val) val.textContent = this.value;
    });

    // v8.0.0 子条目添加按钮
    formOverlay.querySelector('.bb-subentry-add')?.addEventListener('click', () => {
        const container = formOverlay.querySelector('.bb-subentries-container');
        if (container) addSubEntryRow(container, '');
    });

    formOverlay.querySelector('.bb-form-save')?.addEventListener('click', async () => {
        const btn = formOverlay.querySelector('.bb-form-save');
        const origHTML = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 保存中...';
        try {
            const data = collectFormData(formOverlay, pillar);
            if (formOverlay.querySelector('.bb-f-timelineId')?.disabled) throw new Error('时间线尚未读取完成，请稍后重试');
            if (!data.name && !data.title) { showToast('请至少填写标题/名称', 'warning'); btn.disabled = false; btn.innerHTML = origHTML; return; }
            const prepared = isEdit ? data : await prepareManualEntryData(data, pillar);

            if (isEdit) {
                // 更新时间线的 isActive 字段
                if (pillar === 'milestone') {
                    prepared.isActive = prepared.status === 'ongoing';
                }
                await editManual(chatId,pillar==='timeline'?'milestone':pillar,editInfo.id,prepared,{expected:editInfo.prefill});
            } else {
                switch (pillar) {
                    case 'npc': await addNpcProfile(chatId, prepared); break;
                    case 'item': await addItem(chatId, prepared); break;
                    case 'milestone':
                    case 'timeline': await addTimelineEntry(chatId, prepared); break;
                    case 'map': { const { addLocation } = await import('./map-store.js'); await addLocation(chatId, prepared); break; }
                    default: await addMemory(chatId, prepared); break;
                }
            }

            showToast(isEdit ? '已更新' : '已添加', 'success');
            formOverlay.remove();
            const managerOverlay = document.querySelector('.bb-mem-overlay');
            if (managerOverlay) { await rerenderManagerList(managerOverlay, chatId); updateCurrentSlotBar(managerOverlay, chatId); }
            if (managerOverlay && managerOverlay.querySelector('[data-panel="threads"]')?.style.display !== 'none' && normalizeManagerPillar(pillar) === 'milestone') await renderThreadPanel(managerOverlay, chatId);
        } catch (e) { showToast(`保存失败: ${e.message}`, 'error'); btn.disabled = false; btn.innerHTML = origHTML; }
    });
}

// ═══ 实时记忆标签页（v9.3.3） ═══

function buildRealtimeManagerItem(entry) {
    const kind = REALTIME_KINDS[entry.kind] || REALTIME_KINDS.detail;
    const state = REALTIME_SETTLE_STATES[entry.settleState] || REALTIME_SETTLE_STATES.active;
    const promoted = entry.promotedTo?.pillar && entry.promotedTo?.id;
    return `<article class="bb-realtime-item" data-id="${escapeAttr(entry.id)}" data-state="${escapeAttr(entry.settleState || 'active')}">
        <div class="bb-realtime-item-head">
            <span class="bb-item-badge" style="color:${kind.color};border-color:${kind.color}66;background:${kind.color}18;">
                <i class="${kind.icon}"></i> ${escapeHtml(kind.label)}
            </span>
            <span class="bb-item-badge" style="color:${state.color};border-color:${state.color}66;background:${state.color}18;">
                ${escapeHtml(state.label)}
            </span>
            ${promoted ? '<span class="bb-item-badge" style="color:#ba68c8;border-color:#ba68c866;background:#ba68c818;">历史晋升</span>' : ''}
            <span class="bb-realtime-floor">${escapeHtml(realtimeFloorLabel(entry))}</span>
        </div>
        <div class="bb-realtime-text">${escapeHtml(entry.text)}</div>
        <div class="bb-realtime-meta">
            ${entry.sceneKey ? `<span title="场景标识"><i class="fa-solid fa-location-dot"></i> ${escapeHtml(entry.sceneKey)}</span>` : ''}
            ${entry.settleReason ? `<span title="结算原因"><i class="fa-solid fa-flag"></i> ${escapeHtml(entry.settleReason)}</span>` : ''}
        </div>
        <div class="bb-realtime-actions">
            <button class="menu_button bb-rt-edit" data-id="${escapeAttr(entry.id)}"><i class="fa-solid fa-pen"></i> 编辑</button>
            ${entry.settleState !== 'settled'
                ? `<button class="menu_button bb-rt-discard" data-id="${escapeAttr(entry.id)}"><i class="fa-solid fa-box-archive"></i> 留档</button>`
                : (!promoted ? `<button class="menu_button bb-rt-reactivate" data-id="${escapeAttr(entry.id)}"><i class="fa-solid fa-rotate-left"></i> 恢复生效</button>` : '')}
        </div>
    </article>`;
}

async function renderRealtimePanel(overlay, chatId) {
    const panel = overlay.querySelector('#bb_realtime_panel_content');
    if (!panel) return;
    panel.innerHTML = '<div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在读取实时记忆...</div>';
    try {
        let pruned = 0;
        try {
            const chatLength = SillyTavern.getContext()?.chat?.length ?? 0;
            const { pruneSettledRealtimeMemories } = await import('./realtime-memory.js');
            pruned = await pruneSettledRealtimeMemories(chatId, chatLength > 0 ? chatLength - 1 : undefined);
        } catch (error) {
            if (getSettings().debugLogging) console.warn('[BB-Memory] 实时留档楼层清理失败:', error);
        }
        const entries = (await getRealtimeMemories(chatId)).slice().sort((a, b) =>
            Number(b.lastSeenFloor ?? b.createdFloor ?? -1) - Number(a.lastSeenFloor ?? a.createdFloor ?? -1));
        const counts = {
            active: entries.filter(e => e.settleState === 'active').length,
            pending: entries.filter(e => e.settleState === 'pending_settle').length,
            settled: entries.filter(e => e.settleState === 'settled').length,
        };
        panel.innerHTML = `
            <div class="bb-realtime-toolbar">
                <div>
                    <strong><i class="fa-solid fa-bolt"></i> 实时细节与日程</strong>
                    <div class="bb-realtime-summary">生效 ${counts.active} · 待留档（不注入）${counts.pending} · 已结算 ${counts.settled}</div>
                </div>
                <div class="bb-realtime-toolbar-actions">
                    <select class="bb-input" id="bb_rt_state_filter" aria-label="按状态筛选">
                        <option value="all">全部状态</option>
                        <option value="active">生效中</option>
                        <option value="pending_settle">待结算</option>
                        <option value="settled">已结算</option>
                    </select>
                    <button class="menu_button" id="bb_rt_settle_now"><i class="fa-solid fa-flag-checkered"></i> 立即结算</button>
                    <button class="menu_button" id="bb_rt_undo"><i class="fa-solid fa-rotate-left"></i> 撤销结算</button>
                    <button class="menu_button" id="bb_rt_add_schedule"><i class="fa-solid fa-calendar-plus"></i> 补记日程</button>
                    <button class="menu_button" id="bb_rt_refresh"><i class="fa-solid fa-arrows-rotate"></i> 刷新</button>
                </div>
            </div>
            <div class="bb-realtime-help">日程按故事日保存行动轨迹，独立于场景结算；默认注入最近3天，较早日程仍可查看和纠错。普通细节留档后按楼层窗口清理。</div>
            <div class="bb-realtime-list">
                ${getScheduleDays(entries.filter(e => e.kind === 'schedule').map(e => ({ ...e, settleState: 'active' })), { scheduleAllDays: true }).map(day => `<section class="bb-schedule-day"><h4><i class="fa-solid fa-calendar-days"></i> ${escapeHtml(day.label)}</h4>${day.entries.map(e => buildRealtimeManagerItem(entries.find(original => original.id === e.id))).join('')}</section>`).join('')}
                ${entries.filter(e => e.kind !== 'schedule').map(buildRealtimeManagerItem).join('')}
                ${!entries.length ? '<div class="bb-mem-empty">暂无实时细节或日程</div>' : ''}
            </div>`;
        if (pruned) showToast(`已按保留楼层设置清理 ${pruned} 条过期实时留档`, 'success');

        panel.querySelector('#bb_rt_state_filter')?.addEventListener('change', (event) => {
            const state = event.currentTarget.value;
            panel.querySelectorAll('.bb-realtime-item').forEach(item => {
                item.style.display = state === 'all' || item.dataset.state === state ? '' : 'none';
            });
        });
        panel.querySelector('#bb_rt_add_schedule')?.addEventListener('click', () => {
            const latest = getScheduleDays(entries).at(-1);
            showRealtimeEditForm(overlay, chatId, { kind: 'schedule', text: '', dayLabel: latest?.label || '', dayKey: latest?.key || '', dayOrder: latest?.order });
        });
        panel.querySelector('#bb_rt_refresh')?.addEventListener('click', () => renderRealtimePanel(overlay, chatId));
        panel.querySelector('#bb_rt_settle_now')?.addEventListener('click', async (event) => {
            const btn = event.currentTarget;
            const original = btn.innerHTML;
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 结算中...';
            showToast('正在本地留档实时场景细节...', 'info');
            try {
                const { settleRealtimeMemories } = await import('./realtime-memory.js');
                const currentFloor = entries.reduce((max, e) => Math.max(max, Number(e.lastSeenFloor) || 0), 0);
                const result = await settleRealtimeMemories(chatId, { manual: true, currentFloor });
                if (!result.ok) throw new Error(result.error || result.summary || '结算失败');
                showToast(result.summary || '实时记忆结算完成', 'success');
                await renderRealtimePanel(overlay, chatId);
            } catch (error) {
                showToast(`实时记忆结算失败: ${error.message}`, 'error');
                btn.disabled = false;
                btn.innerHTML = original;
            }
        });
        panel.querySelector('#bb_rt_undo')?.addEventListener('click', async (event) => {
            const btn = event.currentTarget;
            btn.disabled = true;
            showToast('正在撤销最近一次实时记忆结算...', 'info');
            try {
                const { undoLastSettlement } = await import('./realtime-memory.js');
                const result = await undoLastSettlement(chatId);
                if (!result.ok) throw new Error(result.error || '没有可撤销的结算记录');
                showToast(result.summary, 'success');
                await renderRealtimePanel(overlay, chatId);
            } catch (error) {
                showToast(`撤销结算失败: ${error.message}`, 'error');
                btn.disabled = false;
            }
        });
        panel.querySelectorAll('.bb-rt-edit').forEach(btn => btn.addEventListener('click', () => {
            const entry = entries.find(item => String(item.id) === String(btn.dataset.id));
            if (entry) showRealtimeEditForm(overlay, chatId, entry);
        }));
        panel.querySelectorAll('.bb-rt-discard').forEach(btn => btn.addEventListener('click', async () => {
            const ok = await confirmManagerAction('留档实时记忆', '留档后该细节将停止注入，但仍可在此恢复。是否继续？');
            if (!ok) return;
            btn.disabled = true;
            try {
                await updateRealtimeMemory(chatId, btn.dataset.id, { settleState: 'settled', settleReason: 'discarded' });
                showToast('已停止注入；日程可随时恢复，普通细节按保留楼层清理', 'success');
                await renderRealtimePanel(overlay, chatId);
            } catch (error) { showToast(`留档失败: ${error.message}`, 'error'); btn.disabled = false; }
        }));
        panel.querySelectorAll('.bb-rt-reactivate').forEach(btn => btn.addEventListener('click', async () => {
            btn.disabled = true;
            try {
                const { reactivateRealtimeMemory } = await import('./realtime-memory.js');
                await reactivateRealtimeMemory(chatId, btn.dataset.id);
                showToast('该细节已恢复生效', 'success');
                await renderRealtimePanel(overlay, chatId);
            } catch (error) { showToast(`恢复失败: ${error.message}`, 'error'); btn.disabled = false; }
        }));
    } catch (error) {
        panel.innerHTML = `<div class="bb-mem-empty">加载实时记忆失败：${escapeHtml(error.message)}</div>`;
        showToast(`加载实时记忆失败: ${error.message}`, 'error');
    }
}

function showRealtimeEditForm(managerOverlay, chatId, entry) {
    const formOverlay = createManagerFormOverlay('bb-realtime-form-overlay');
    formOverlay.innerHTML = `<div class="bb-mem-form-popup">
        <div class="bb-mem-form-header"><h3><i class="fa-solid fa-pen"></i> 编辑实时记忆</h3><span class="bb-mem-form-close">&times;</span></div>
        <div class="bb-mem-form-body">
            <div class="bb-mem-form-group"><label>细节分类</label><select class="bb-input" id="bb_rt_edit_kind">
                ${Object.values(REALTIME_KINDS).filter(kind => entry.kind === 'schedule' ? kind.id === 'schedule' : kind.id !== 'schedule').map(kind => `<option value="${kind.id}" ${kind.id === entry.kind ? 'selected' : ''}>${escapeHtml(kind.label)}</option>`).join('')}
            </select></div>
            <div class="bb-mem-form-group"><label>细节内容</label><textarea class="bb-input" id="bb_rt_edit_text" rows="4">${escapeHtml(entry.text)}</textarea></div>
            ${entry.kind === 'schedule' ? `<div class="bb-mem-form-group"><label>故事日期（不明确时填写“日期未注明”）</label><input class="bb-input" id="bb_rt_edit_day" value="${escapeAttr(entry.dayLabel || '')}"></div>` : ''}
            <div class="bb-mem-form-group"><label>场景标识</label><input class="bb-input" id="bb_rt_edit_scene" value="${escapeAttr(entry.sceneKey || '')}"></div>
        </div>
        <div class="bb-mem-form-footer"><button class="menu_button" id="bb_rt_edit_cancel">取消</button><button class="menu_button" id="bb_rt_edit_save"><i class="fa-solid fa-floppy-disk"></i> 保存</button></div>
    </div>`;
    const close = () => formOverlay.remove();
    formOverlay.querySelector('.bb-mem-form-close')?.addEventListener('click', close);
    formOverlay.querySelector('#bb_rt_edit_cancel')?.addEventListener('click', close);
    formOverlay.querySelector('#bb_rt_edit_save')?.addEventListener('click', async (event) => {
        const text = formOverlay.querySelector('#bb_rt_edit_text')?.value.trim();
        if (!text) { showToast('细节内容不能为空', 'warning'); return; }
        const btn = event.currentTarget;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 保存中...';
        try {
            const patch = {
                kind: formOverlay.querySelector('#bb_rt_edit_kind')?.value || 'detail', text,
                sceneKey: formOverlay.querySelector('#bb_rt_edit_scene')?.value.trim() || '',
            };
            if (entry.kind === 'schedule') {
                const label = formOverlay.querySelector('#bb_rt_edit_day').value.trim();
                if (!label) throw new Error('请填写故事日期或“日期未注明”');
                const siblings = await getRealtimeMemories(chatId);
                const sameDay = siblings.find(e => e.kind === 'schedule' && e.dayLabel === label);
                Object.assign(patch, { dayLabel: label, dayKey: sameDay?.dayKey || scheduleDayKey(label),
                    dayOrder: sameDay?.dayOrder || entry.dayOrder || Date.now(), storyTime: label });
            }
            if (entry.id) {
                if (!await editManual(chatId,'realtime',entry.id,patch,{expected:entry})) throw new Error('条目已不存在');
            } else await addRealtimeMemory(chatId, { ...patch, source: 'manual', actionOrder: Date.now() });
            close();
            showToast('实时记忆已更新', 'success');
            await renderRealtimePanel(managerOverlay, chatId);
        } catch (error) { showToast(`保存失败: ${error.message}`, 'error'); btn.disabled = false; btn.innerHTML = '保存'; }
    });
}

// ═══ 存档标签页 ═══

function isRemoteIndexOnlySlot(slot) {
    return slot?.remoteIndexOnly === true || (slot?.localAvailable === false && slot?.remotePayloadAvailable !== true);
}

function buildSlotBadgesHTML(slot, currentSlot) {
    const badges = [];
    if (slot.name === currentSlot) {
        badges.push('<span class="bb-slot-default-badge">当前</span>');
    }
    if (isRemoteIndexOnlySlot(slot)) {
        badges.push('<span class="bb-slot-default-badge" style="background:#607d8b;"><i class="fa-solid fa-cloud"></i> 仅索引</span>');
    } else if (slot.remoteOnly && slot.remotePayloadAvailable) {
        badges.push('<span class="bb-slot-default-badge" style="background:#2196f3;"><i class="fa-solid fa-cloud-arrow-down"></i> 云端有数据</span>');
    } else if (slot.remoteAvailable) {
        badges.push('<span class="bb-slot-default-badge" style="background:#2196f3;"><i class="fa-solid fa-cloud"></i> 索引已同步</span>');
    }
    if (slot.remoteEmbeddings || slot.embeddingCount) {
        badges.push('<span class="bb-slot-default-badge" style="background:#4caf50;color:#fff;"><i class="fa-solid fa-vector-square"></i> 向量引用</span>');
    }
    return badges.join('');
}

function buildSlotCountText(slot) {
    const parts = [`${slot.count || 0} 条记忆`];
    if (slot.remoteOnly && slot.remotePayloadAvailable) parts.push('云端可加载');
    if (isRemoteIndexOnlySlot(slot)) parts.push('云端数据不可用');
    if (slot.embeddingCount) parts.push(`向量引用 ${slot.embeddingCount}`);
    if (slot.remoteEmbeddings) parts.push(`云端引用 ${slot.remoteEmbeddings}`);
    return parts.join(' · ');
}

async function renderSlotsPanel(overlay, chatId, cachedData = null) {
    const slotsEl = overlay.querySelector('#bb_mgr_slots');
    if (!slotsEl) return;

    const charId = getCharacterId();
    if (!charId) {
        slotsEl.innerHTML = '<div class="bb-mem-empty">请先选择角色开始聊天</div>';
        return;
    }

    try {
        const slots = await listSlots(charId);
        const remoteIndex = getRemoteSlotIndex(charId);
        const remoteSlotCount = Object.keys(remoteIndex.slots || {}).length;
        const cloudVector = getCloudVectorSlot(charId);
        const [npc, items, timeline, memories] = cachedData
            ? [cachedData.npc || [], cachedData.items || [], cachedData.timeline || [], cachedData.memories || []]
            : await Promise.all([
                getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
            ]);

        // Sort slots
        const sortMode = slotsEl.dataset.slotSort || 'name_asc';
        slots.sort((a, b) => {
            switch (sortMode) {
                case 'name_asc': return a.name.localeCompare(b.name);
                case 'name_desc': return b.name.localeCompare(a.name);
                case 'count_desc': return (b.count || 0) - (a.count || 0);
                case 'count_asc': return (a.count || 0) - (b.count || 0);
                case 'created_desc': return (b.createdAt || 0) - (a.createdAt || 0);
                case 'created_asc': return (a.createdAt || 0) - (b.createdAt || 0);
                case 'updated_desc': return (b.updatedAt || 0) - (a.updatedAt || 0);
                case 'updated_asc': return (a.updatedAt || 0) - (b.updatedAt || 0);
                default: return 0;
            }
        });
        // 当前使用的槽置顶
        const settings = getSettings();
        const currentSlot = settings.currentSlotName || 'default';
        const currentIdx = slots.findIndex(s => s.name === currentSlot);
        if (currentIdx > 0) {
            const [current] = slots.splice(currentIdx, 1);
            slots.unshift(current);
        }

        slotsEl.innerHTML = `
            <div class="bb-slots-info bb-summary-notice">当前账号：<strong>${escapeHtml((await initializeUserStorage()).handle)}</strong>。存档、记忆和向量按账号独立保存于本浏览器；云端备份在该账号聊天文件中。v9.4.8 及更早的本地数据没有账号归属，现已隔离保留，不自动认领。旧数据请从本账号可信的 JSON 导出文件导入，或使用 /bb-restore 恢复该账号聊天备份。</div>
            <div class="bb-slots-info">
                <i class="fa-solid fa-circle-info"></i>
                记忆 <strong>${memories.length}</strong> 条 · NPC ${npc.length} / 物品 ${items.length} / 里程碑 ${timeline.length} · 云端索引 ${remoteSlotCount} 个 · 角色ID: ${escapeHtml(charId)}
            </div>

            <div class="bb-slots-info bb-cloud-vector-slot" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                <span>
                    <i class="fa-solid fa-vector-square"></i>
                    云端向量槽：
                    ${cloudVector
                        ? `<strong>${escapeHtml(cloudVector.slotName || '未命名')}</strong> · ${cloudVector.count || 0} 条文本 · ${cloudVector.embeddingCount || 0} 条向量 · ${((cloudVector.size || 0) / 1024).toFixed(0)}KB`
                        : '<strong>空</strong> · 切换设备前可上传当前存档向量'}
                </span>
                <span style="display:flex;gap:6px;flex-wrap:wrap;">
                    <button class="menu_button bb-cloud-vector-upload" type="button" title="上传当前存档的压缩向量到云端向量槽">
                        <i class="fa-solid fa-cloud-arrow-up"></i> 上传当前向量
                    </button>
                    <button class="menu_button bb-cloud-vector-load" type="button" ${cloudVector ? '' : 'disabled'} title="加载云端向量槽到本地向量库">
                        <i class="fa-solid fa-cloud-arrow-down"></i> 加载云端向量
                    </button>
                </span>
            </div>

            <div class="bb-slots-create" style="margin-bottom:10px;">
                <input type="text" class="bb-input" id="bb_slot_new_name" placeholder="新存档名称（如：if线A、主线）" />
                <button class="menu_button" id="bb_slot_create_btn">
                    <i class="fa-solid fa-plus"></i> 新建存档
                </button>
            </div>

            <div style="display:flex;align-items:center;gap:4px;margin-bottom:6px;">
                <span style="font-size:0.8em;opacity:0.6;">排序:</span>
                <select id="bb_slot_sort" class="bb-input" style="font-size:0.8em;width:auto;">
                    <option value="name_asc" ${sortMode === 'name_asc' ? 'selected' : ''}>名称 A-Z</option>
                    <option value="name_desc" ${sortMode === 'name_desc' ? 'selected' : ''}>名称 Z-A</option>
                    <option value="count_desc" ${sortMode === 'count_desc' ? 'selected' : ''}>条数 ↓</option>
                    <option value="count_asc" ${sortMode === 'count_asc' ? 'selected' : ''}>条数 ↑</option>
                    <option value="created_desc" ${sortMode === 'created_desc' ? 'selected' : ''}>创建时间 ↓</option>
                    <option value="created_asc" ${sortMode === 'created_asc' ? 'selected' : ''}>创建时间 ↑</option>
                    <option value="updated_desc" ${sortMode === 'updated_desc' ? 'selected' : ''}>更新时间 ↓</option>
                    <option value="updated_asc" ${sortMode === 'updated_asc' ? 'selected' : ''}>更新时间 ↑</option>
                </select>
            </div>

            <div class="bb-slots-list">
                ${slots.map(s => `
                    <div class="bb-slot-item">
                        <div class="bb-slot-info">
                            <span class="bb-slot-name">
                                <i class="fa-solid fa-floppy-disk"></i> ${escapeHtml(s.name)}
                                ${buildSlotBadgesHTML(s, currentSlot)}
                            </span>
                            <span class="bb-slot-count">${escapeHtml(buildSlotCountText(s))}</span>
                        </div>
                        <div class="bb-slot-actions">
                            <button class="menu_button bb-slot-btn-save" data-slot="${escapeHtml(s.name)}" title="将当前数据保存到此槽（云端同步不含向量）">
                                <i class="fa-solid fa-arrow-up"></i> 保存
                            </button>
                            <button class="menu_button bb-slot-btn-load" data-slot="${escapeHtml(s.name)}" data-index-only="${isRemoteIndexOnlySlot(s) ? 'true' : 'false'}" title="${isRemoteIndexOnlySlot(s) ? '云端只有索引，没有完整存档数据，无法加载' : '从此槽加载数据（覆盖当前）'}" ${isRemoteIndexOnlySlot(s) ? 'disabled' : ''}>
                                <i class="fa-solid fa-arrow-down"></i> 加载
                            </button>
                            <button class="menu_button bb-slot-btn-export" data-slot="${escapeHtml(s.name)}" title="导出此存档为JSON文件">
                                <i class="fa-solid fa-download"></i>
                            </button>
                            ${s.name !== 'default' ? `
                            <button class="menu_button menu_button_danger bb-slot-btn-delete" data-slot="${escapeHtml(s.name)}" title="删除此存档槽">
                                <i class="fa-solid fa-trash"></i>
                            </button>` : ''}
                        </div>
                    </div>
                `).join('')}
            </div>
        `;

        bindSlotEvents(overlay, chatId, charId, slotsEl);
    } catch (err) {
        slotsEl.innerHTML = `<div class="bb-mem-empty">加载失败：${escapeHtml(err.message)}</div>`;
    }
}

function bindSlotEvents(overlay, chatId, charId, slotsEl) {
    // Slot sort
    slotsEl.querySelector('#bb_slot_sort')?.addEventListener('change', async (e) => {
        slotsEl.dataset.slotSort = e.target.value;
        await renderSlotsPanel(overlay, chatId);
    });

    slotsEl.querySelector('.bb-cloud-vector-upload')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const slotName = getSettings().currentSlotName || 'default';
        const ok = confirm(`确定上传当前存档「${slotName}」的压缩向量到唯一云端向量槽吗？\n旧的云端向量槽会被覆盖。`);
        if (!ok) return;
        const origHTML = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 上传中...';
        try {
            const saved = await saveToSlot(charId, chatId, slotName);
            const result = await pushSlotVectorsToCloud(charId, slotName);
            if (result.synced) {
                showToast(`已上传云端向量槽：${result.embeddingCount || 0} 条向量，${(result.size / 1024).toFixed(0)}KB`, 'success');
            } else {
                showToast(`云端向量槽过大，已跳过：${(result.size / 1024).toFixed(0)}KB / 上限 ${(result.limit / 1024).toFixed(0)}KB`, 'warning');
            }
            updateSettings({ currentSlotName: slotName });
            await renderSlotsPanel(overlay, chatId, saved.data);
            updateCurrentSlotBar(overlay, chatId, saved.data);
        } catch (err) {
            showToast(`云端向量上传失败: ${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHTML;
        }
    });

    slotsEl.querySelector('.bb-cloud-vector-load')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        const origHTML = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 加载中...';
        try {
            const result = await pullCloudVectors(charId);
            const slot = result.payload?.slotName ? `「${result.payload.slotName}」` : '';
            showToast(`已加载云端向量槽${slot}：导入 ${result.imported || 0} 条，复用 ${result.skipped || 0} 条`, 'success');
            await renderSlotsPanel(overlay, chatId);
        } catch (err) {
            showToast(`云端向量加载失败: ${err.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHTML;
        }
    });

    slotsEl.querySelectorAll('.bb-slot-btn-save').forEach(btn => {
        btn.addEventListener('click', async () => {
            const slotName = btn.dataset.slot;
            try {
                // v9.3.1 手动保存前先确认归属：若该槽属于别的聊天窗口，
                // 直接覆盖就是串档（分支 if 盖掉正剧的典型场景）。
                const owner = await getSlotOwnerChatId(charId, slotName);
                if (owner && String(owner) !== String(chatId)) {
                    const ok = confirm(
                        `存档「${slotName}」当前归属另一个聊天窗口：\n${String(owner).slice(0, 60)}\n\n`
                        + '继续保存会用**当前窗口**的记忆覆盖它，属于跨窗口串档。\n\n确定继续吗？'
                    );
                    if (!ok) { showToast('已取消保存', 'warning'); return; }
                }
                const result = await saveToSlot(charId, chatId, slotName, { force: true });
                let syncTip;
                if(result.temporary)syncTip='，临时档仅在本地保存';
                else if (result.cloudDataSynced) {
                    syncTip = `，完整槽已提交，${result.cloudSynced?'索引已提交':'索引未提交'}，向量独立同步 (${(result.cloudDataSize / 1024).toFixed(0)}KB)`;
                } else if (result.cloudSynced) {
                    const sizeInfo = result.cloudDataSize ? ` (${(result.cloudDataSize / 1024).toFixed(0)}KB${result.cloudDataSize>result.cloudDataLimit?' 超过上限':' 完整数据未同步'})` : '';
                    syncTip = `，仅提交索引，保留原云端数据${sizeInfo}`;
                } else {
                    syncTip = '（本地已保存，云端不可用）';
                }
                showToast(`已保存 ${result.count} 条到「${slotName}」${syncTip}`, result.temporary||result.cloudDataSynced ? 'success' : 'warning');
                updateSettings({ currentSlotName: slotName });
                await renderSlotsPanel(overlay, chatId, result.data);
                updateCurrentSlotBar(overlay, chatId, result.data);
            } catch (err) { showToast(`保存失败: ${err.message}`, 'error'); }
        });
    });

    slotsEl.querySelectorAll('.bb-slot-btn-load').forEach(btn => {
        btn.addEventListener('click', async () => {
            const slotName = btn.dataset.slot;
            if (btn.dataset.indexOnly === 'true') {
                showToast(`存档「${slotName}」只有云端索引，没有可加载数据`, 'warning');
                return;
            }
            const ok = confirm(`确定从「${slotName}」加载吗？当前数据将被覆盖！`);
            if (!ok) return;
            try {
                const result = await loadFromSlot(charId, chatId, slotName);
                const vectorTip = result.embeddingCount ? `，向量引用 ${result.embeddingCount} 条` : (result.pulledFromCloud ? '，无向量引用则后台补全' : '');
                showToast(`已从「${slotName}」加载 ${result.count} 条${vectorTip}`, 'success');
                updateSettings({ currentSlotName: slotName });
                // v8.0.0 传入缓存数据，避免重复读 localforage
                await renderSlotsPanel(overlay, chatId, result.data);
                updateCurrentSlotBar(overlay, chatId, result.data);
                await rerenderManagerList(overlay, chatId, result.data);
                // 清除面板缓存，强制下次切换时重新加载
                const dashContent = overlay.querySelector('#bb_dashboard_content');
                if (dashContent) dashContent.innerHTML = '<div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>';
                const threadContent = overlay.querySelector('#bb_thread_panel_content');
                if (threadContent) threadContent.innerHTML = '<div class="bb-mem-empty"><i class="fa-solid fa-spinner fa-spin"></i> 加载中...</div>';
            } catch (err) { showToast(`加载失败: ${err.message}`, 'error'); }
        });
    });

    slotsEl.querySelectorAll('.bb-slot-btn-delete').forEach(btn => {
        btn.addEventListener('click', async () => {
            const slotName = btn.dataset.slot;
            const ok = confirm(`确定删除存档「${slotName}」吗？此操作不可撤销！`);
            if (!ok) return;
            try {
                await deleteSlot(charId, slotName);
                showToast(`已删除存档「${slotName}」`, 'info');
                await renderSlotsPanel(overlay, chatId);
            } catch (err) { showToast(`删除失败: ${err.message}`, 'error'); }
        });
    });

    slotsEl.querySelectorAll('.bb-slot-btn-export').forEach(btn => {
        btn.addEventListener('click', async () => {
            const slotName = btn.dataset.slot;
            try {
                const count = await exportSlot(charId, slotName);
                showToast(`已导出存档「${slotName}」(${count} 条)`, 'success');
            } catch (err) { showToast(`导出失败: ${err.message}`, 'error'); }
        });
    });

    slotsEl.querySelector('#bb_slot_create_btn')?.addEventListener('click', async () => {
        const input = slotsEl.querySelector('#bb_slot_new_name');
        const name = input?.value?.trim();
        if (!name) { showToast('请输入存档名称', 'warning'); return; }
        try {
            const result = await createEmptySlot(charId, name);
            const syncTip = result.cloudSynced ? '，云端索引已更新（完整数据保留在本地）' : '（本地已创建，云端索引不可用）';
            showToast(`已创建存档「${name}」${syncTip}`, result.cloudSynced ? 'success' : 'warning');
            input.value = '';
            await renderSlotsPanel(overlay, chatId);
        } catch (err) { showToast(`创建失败: ${err.message}`, 'error'); }
    });
}

// ═══ v8.6.5 分类标签页 ═══

async function renderCategoriesPanel(overlay, chatId) {
    const contentEl = overlay.querySelector('#bb_categories_content');
    if (!contentEl) return;

    const { getSettings, toggleCategory, addCategory, removeCategory, renameCategory, getCategoryStats } = await import('./memory-store.js');
    const settings = getSettings();
    const enabled = settings.enabledCategories || {};

    // 获取所有条目
    const [npcs, items, timeline, memories] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
    ]);
    const allEntries = [
        ...npcs.filter(e => !e.archived).map(e => ({ ...e, _pillar: 'npc' })),
        ...items.filter(e => !e.archived).map(e => ({ ...e, _pillar: 'item' })),
        ...timeline.filter(e => !e.archived).map(e => ({ ...e, _pillar: 'milestone' })),
        ...memories.filter(e => !e.archived && e.status !== 'deleted').map(e => ({ ...e, _pillar: 'mem' })),
    ];

    // 统计
    const uncategorized = allEntries.filter(e => !e.category).length;

    // 渲染分类开关列表
    const catTogglesHTML = (settings.categories || []).length === 0
        ? '<div style="opacity:0.5;padding:8px;">暂无分类，请在下方添加</div>'
        : settings.categories.map(cat => {
            const count = allEntries.filter(e => e.category === cat).length;
            const checked = enabled[cat] === true ? 'checked' : '';
            return `<label style="display:flex;align-items:center;gap:8px;padding:6px 0;cursor:pointer;">
                <input type="checkbox" class="bb-mgr-cat-toggle" data-cat="${escapeAttr(cat)}" ${checked} style="cursor:pointer;" />
                <span style="flex:1;" class="bb-mgr-cat-name" data-cat="${escapeAttr(cat)}" title="点击查看该分类条目">📁 ${escapeHtml(cat)}</span>
                <span style="font-size:0.75em;opacity:0.5;">${count}条</span>
            </label>`;
        }).join('');

    contentEl.innerHTML = `
        <div style="padding:12px 16px;display:flex;flex-direction:column;gap:12px;">
            <!-- 分类开关 -->
            <div style="background:var(--SmartThemeBlurTintColor,rgba(255,255,255,0.02));border:1px solid var(--SmartThemeBorderColor,#444);border-radius:8px;padding:10px 14px;">
                <div style="font-weight:bold;margin-bottom:8px;font-size:0.9em;">
                    <i class="fa-solid fa-toggle-on"></i> 注入开关
                    <small style="opacity:0.5;font-weight:normal;">勾选的分类条目会被注入给AI</small>
                </div>
                <div style="font-size:0.85em;">
                    <label style="display:flex;align-items:center;gap:8px;padding:4px 0;opacity:0.6;">
                        <span style="flex:1;">📁 通用（未分类）</span>
                        <span style="font-size:0.75em;">${uncategorized}条 · 始终注入</span>
                    </label>
                    ${catTogglesHTML}
                </div>
            </div>

            <!-- 分类管理 -->
            <div style="background:var(--SmartThemeBlurTintColor,rgba(255,255,255,0.02));border:1px solid var(--SmartThemeBorderColor,#444);border-radius:8px;padding:10px 14px;">
                <div style="font-weight:bold;margin-bottom:8px;font-size:0.9em;">
                    <i class="fa-solid fa-wrench"></i> 管理分类
                </div>
                <div style="display:flex;gap:6px;margin-bottom:8px;">
                    <input id="bb_mgr_cat_new" type="text" placeholder="新分类名称" class="bb-input" style="flex:1;font-size:0.85em;" />
                    <button id="bb_mgr_cat_add" class="menu_button" style="font-size:0.8em;">添加</button>
                </div>
                <div style="display:flex;gap:6px;">
                    <select id="bb_mgr_cat_select" class="bb-input" style="flex:1;font-size:0.8em;">
                        <option value="">— 选择要操作的分焅 —</option>
                        ${(settings.categories || []).map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}
                    </select>
                    <input id="bb_mgr_cat_rename" type="text" placeholder="新名称" class="bb-input" style="flex:1;font-size:0.85em;" />
                    <button id="bb_mgr_cat_rename_btn" class="menu_button" style="font-size:0.75em;">重命名</button>
                    <button id="bb_mgr_cat_del" class="menu_button" style="font-size:0.75em;color:#f44336;">删除</button>
                </div>
            </div>

            <!-- 分类条目列表 -->
            <div id="bb_mgr_cat_entries" style="background:var(--SmartThemeBlurTintColor,rgba(255,255,255,0.02));border:1px solid var(--SmartThemeBorderColor,#444);border-radius:8px;padding:10px 14px;">
                <div style="font-weight:bold;margin-bottom:8px;font-size:0.9em;">
                    <i class="fa-solid fa-list"></i> <span id="bb_mgr_cat_entry_title">点击分类名称查看条目</span>
                </div>
                <div id="bb_mgr_cat_entry_list" style="max-height:300px;overflow-y:auto;font-size:0.82em;"></div>
            </div>
        </div>`;

    // ── 事件绑定 ──

    // 注入开关
    contentEl.querySelectorAll('.bb-mgr-cat-toggle').forEach(cb => {
        cb.addEventListener('change', async function () {
            await toggleCategory(this.dataset.cat, this.checked);
            showToast(`「${this.dataset.cat}」${this.checked ? '已开启注入' : '已关闭注入'}`, 'success');
        });
    });

    // 点击分类名 → 显示该分类条目
    contentEl.querySelectorAll('.bb-mgr-cat-name').forEach(el => {
        el.addEventListener('click', () => {
            const cat = el.dataset.cat;
            const entries = allEntries.filter(e => e.category === cat);
            const titleEl = contentEl.querySelector('#bb_mgr_cat_entry_title');
            const listEl = contentEl.querySelector('#bb_mgr_cat_entry_list');
            if (titleEl) titleEl.textContent = `📁 ${cat}（${entries.length}条）`;
            if (listEl) {
                listEl.innerHTML = entries.length === 0
                    ? '<div style="opacity:0.4;">此分类下暂无条目</div>'
                    : entries.map(e => {
                        const pillar = normalizeManagerPillar(e._pillar);
                        const icon = { mem: 'fa-brain', npc: 'fa-user', item: 'fa-box', milestone: 'fa-clock' }[pillar] || 'fa-circle';
                        const label = e.title || e.name || e.event || (e.content || '').slice(0, 40);
                        return `<div style="display:flex;align-items:center;gap:6px;padding:3px 0;border-bottom:1px solid var(--SmartThemeBorderColor,#3333);">
                            <i class="fa-solid ${icon}" style="font-size:0.7em;opacity:0.5;"></i>
                            <span style="flex:1;">${escapeHtml(label)}</span>
                            <button class="menu_button bb-mgr-cat-remove-entry" data-id="${escapeAttr(e.id)}" data-pillar="${escapeAttr(pillar)}" style="font-size:0.65em;padding:1px 5px;opacity:0.4;" title="移出此分类">✕</button>
                        </div>`;
                    }).join('');
            }
            // 绑定移除分类按钮
            listEl?.querySelectorAll('.bb-mgr-cat-remove-entry').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const updater = {
                        mem: (id, p) => updateMemory(chatId, id, p),
                        npc: (id, p) => updateNpcProfile(chatId, id, p),
                        item: (id, p) => updateItem(chatId, id, p),
                        milestone: (id, p) => updateTimelineEntry(chatId, id, p),
                    }[normalizeManagerPillar(btn.dataset.pillar)];
                    if (updater) {
                        await updater(btn.dataset.id, { category: null });
                        showToast('已移出分类', 'success');
                        el.click(); // 刷新列表
                    }
                });
            });
        });
    });

    // 管理分类
    contentEl.querySelector('#bb_mgr_cat_add')?.addEventListener('click', async () => {
        const input = contentEl.querySelector('#bb_mgr_cat_new');
        const name = input?.value?.trim();
        if (!name) { showToast('请输入分类名称', 'warning'); return; }
        const ok = await addCategory(name);
        if (ok) { input.value = ''; await renderCategoriesPanel(overlay, chatId); showToast(`分类「${name}」已添加`, 'success'); }
        else { showToast('分类已存在或无效', 'warning'); }
    });

    contentEl.querySelector('#bb_mgr_cat_rename_btn')?.addEventListener('click', async () => {
        const sel = contentEl.querySelector('#bb_mgr_cat_select');
        const inp = contentEl.querySelector('#bb_mgr_cat_rename');
        const oldName = sel?.value;
        const newName = inp?.value?.trim();
        if (!oldName) { showToast('请先选择分类', 'warning'); return; }
        if (!newName) { showToast('请输入新名称', 'warning'); return; }
        const ok = await renameCategory(chatId, oldName, newName);
        if (ok) { inp.value = ''; await renderCategoriesPanel(overlay, chatId); showToast(`已重命名为「${newName}」`, 'success'); }
        else { showToast('重命名失败', 'error'); }
    });

    contentEl.querySelector('#bb_mgr_cat_del')?.addEventListener('click', async () => {
        const sel = contentEl.querySelector('#bb_mgr_cat_select');
        const name = sel?.value;
        if (!name) { showToast('请先选择分类', 'warning'); return; }
        if (!confirm(`确定删除分类「${name}」？\n该分类下的所有条目将变为"通用"。`)) return;
        await removeCategory(chatId, name);
        await renderCategoriesPanel(overlay, chatId);
        showToast(`分类「${name}」已删除`, 'success');
    });

    contentEl.querySelector('#bb_mgr_cat_select')?.addEventListener('change', function () {
        const inp = contentEl.querySelector('#bb_mgr_cat_rename');
        if (inp) inp.value = this.value;
    });
}

// ═══ 仪表盘标签页 ═══

async function renderDashboardPanel(overlay, chatId) {
    const contentEl = overlay.querySelector('#bb_dashboard_content');
    if (!contentEl) return;

    try {
        const [npc, items, timeline, memories] = await Promise.all([
            getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
        ]);
        const stats = await getMemoryStats(chatId);

        // Collect all entries for "recent" lists
        const allEntries = [
            ...npc.map(e => ({ ...e, _pillar: 'npc' })),
            ...items.map(e => ({ ...e, _pillar: 'item' })),
            ...timeline.map(e => ({ ...e, _pillar: 'milestone' })),
            ...memories.map(e => ({ ...e, _pillar: 'mem' })),
        ];

        // Recent additions (last 10)
        const recentAdditions = [...allEntries]
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            .slice(0, 10);

        // Top hits
        const topHits = [...allEntries]
            .filter(e => (e.hitCount || 0) > 0)
            .sort((a, b) => (b.hitCount || 0) - (a.hitCount || 0))
            .slice(0, 5);

        // Last injection info
        let injectionInfo = null;
        try {
            const lastResult = globalThis.bbMemoryDebug?.lastRetrievalResult?.();
            if (lastResult?.stats) injectionInfo = lastResult.stats;
        } catch { /* ignore */ }

        // Maintenance check
        let maintInfo = null;
        try {
            const { checkMaintenanceNeeded } = await import('./memory-maintainer.js');
            const result = await checkMaintenanceNeeded(chatId);
            if (result.needed) maintInfo = result;
        } catch { /* ignore */ }

        const pillarConfig = {
            npc: { icon: 'fa-user', label: 'NPC', color: '#ba68c8' },
            item: { icon: 'fa-box', label: '物品', color: '#4fc3f7' },
            milestone: { icon: 'fa-clock', label: '里程碑', color: '#ffb74d' },
            mem: { icon: 'fa-brain', label: '记忆', color: '#81c784' },
        };

        const timeAgo = (ts) => {
            if (!ts) return '';
            const diff = Date.now() - ts;
            if (diff < 60000) return '刚刚';
            if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
            if (diff < 86400000) return `${Math.floor(diff / 3600000)}小时前`;
            return `${Math.floor(diff / 86400000)}天前`;
        };

        let floorStatus = null;
        try { floorStatus = getExtractionFloorStatus(); } catch { /* ignore */ }
        const activityLog = (getSettings().activityLog || []).slice(0, 8);
        const activityMeta = {
            error: { icon: 'fa-circle-exclamation', color: '#f44336', label: '错误' },
            warning: { icon: 'fa-triangle-exclamation', color: '#ff9800', label: '提醒' },
            success: { icon: 'fa-circle-check', color: '#4caf50', label: '完成' },
            info: { icon: 'fa-circle-info', color: '#4fc3f7', label: '通知' },
        };

        contentEl.innerHTML = `
            <div style="padding:12px 18px;display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:12px;">
                <div class="bb-dash-stat-card" style="background:var(--SmartThemeBlurTintColor, rgba(255,255,255,0.04));border-radius:8px;padding:10px;text-align:center;border-left:3px solid #ba68c8;">
                    <div style="font-size:1.4em;font-weight:bold;">${npc.length}</div>
                    <div style="font-size:0.8em;opacity:0.7;">NPC档案</div>
                    <div style="font-size:0.7em;opacity:0.5;">核心${stats.npc?.byTier?.core || 0} / 重要${stats.npc?.byTier?.important || 0}</div>
                </div>
                <div class="bb-dash-stat-card" style="background:var(--SmartThemeBlurTintColor, rgba(255,255,255,0.04));border-radius:8px;padding:10px;text-align:center;border-left:3px solid #4fc3f7;">
                    <div style="font-size:1.4em;font-weight:bold;">${items.length}</div>
                    <div style="font-size:0.8em;opacity:0.7;">物品</div>
                    <div style="font-size:0.7em;opacity:0.5;">关键${stats.items?.byTier?.key || 0} / 线索${stats.items?.byTier?.clue || 0}</div>
                </div>
                <div class="bb-dash-stat-card" style="background:var(--SmartThemeBlurTintColor, rgba(255,255,255,0.04));border-radius:8px;padding:10px;text-align:center;border-left:3px solid #ffb74d;">
                    <div style="font-size:1.4em;font-weight:bold;">${timeline.length}</div>
                    <div style="font-size:0.8em;opacity:0.7;">里程碑</div>
                    <div style="font-size:0.7em;opacity:0.5;">进行中${timeline.filter(t => t.isActive).length}</div>
                </div>
                <div class="bb-dash-stat-card" style="background:var(--SmartThemeBlurTintColor, rgba(255,255,255,0.04));border-radius:8px;padding:10px;text-align:center;border-left:3px solid #81c784;">
                    <div style="font-size:1.4em;font-weight:bold;">${memories.length}</div>
                    <div style="font-size:0.8em;opacity:0.7;">记忆条目</div>
                    <div style="font-size:0.7em;opacity:0.5;">核心${stats.memories?.byTier?.core || 0} / 稳固${stats.memories?.byTier?.stable || 0}</div>
                </div>
                <div class="bb-dash-stat-card" style="background:var(--SmartThemeBlurTintColor, rgba(255,255,255,0.04));border-radius:8px;padding:10px;text-align:center;border-left:3px solid #4db6ac;">
                    <div style="font-size:1.4em;font-weight:bold;">${stats.realtime?.total || 0}</div>
                    <div style="font-size:0.8em;opacity:0.7;">实时记忆</div>
                    <div style="font-size:0.7em;opacity:0.5;">生效${stats.realtime?.byState?.active || 0} / 待结算${stats.realtime?.byState?.pending_settle || 0}</div>
                </div>
            </div>

            <div style="padding:0 18px;margin-bottom:12px;">
                <h4 style="margin:0 0 8px;font-size:0.9em;"><i class="fa-solid fa-layer-group"></i> 提取状态</h4>
                <div style="padding:8px 10px;background:var(--SmartThemeBlurTintColor, rgba(255,255,255,0.04));border:1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.08));border-radius:8px;font-size:0.82em;line-height:1.5;">
                    ${floorStatus ? escapeHtml(floorStatus.summary) : '暂无可统计楼层'}
                </div>
            </div>

            <div style="padding:0 18px;margin-bottom:12px;">
                <h4 style="margin:0 0 8px;font-size:0.9em;"><i class="fa-solid fa-clipboard-list"></i> 运行记录</h4>
                <button class="menu_button bb-usage">查看本轮与近期 API 消耗</button>
                ${activityLog.length ? activityLog.map(e => {
                    const meta = activityMeta[e.type] || activityMeta.info;
                    return `<div style="display:flex;align-items:flex-start;gap:8px;padding:6px 0;font-size:0.82em;border-bottom:1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.05));">
                        <i class="fa-solid ${meta.icon}" style="color:${meta.color};font-size:0.85em;margin-top:2px;"></i>
                        <div style="flex:1;min-width:0;">
                            <div style="display:flex;gap:6px;align-items:center;">
                                <span style="font-size:0.72em;color:${meta.color};">${meta.label}</span>
                                <strong style="font-size:0.9em;">${escapeHtml(e.title || meta.label)}</strong>
                                <span style="margin-left:auto;opacity:0.4;font-size:0.78em;white-space:nowrap;">${timeAgo(e.timestamp)}</span>
                            </div>
                            ${e.message ? `<div style="opacity:0.68;word-break:break-word;">${escapeHtml(e.message)}</div>` : ''}
                        </div>
                    </div>`;
                }).join('') : '<div style="opacity:0.4;font-size:0.8em;">暂无提醒或错误</div>'}
            </div>

            <div style="padding:0 18px;">
                <h4 style="margin:0 0 8px;font-size:0.9em;"><i class="fa-solid fa-clock"></i> 最近新增</h4>
                ${recentAdditions.length ? recentAdditions.map(e => {
                    const pc = pillarConfig[e._pillar];
                    return `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:0.82em;border-bottom:1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.05));">
                        <span style="color:${pc.color};font-size:0.75em;"><i class="fa-solid ${pc.icon}"></i> ${pc.label}</span>
                        <span style="flex:1;">${escapeHtml(e.title || e.name || (e.content || '').slice(0, 25))}</span>
                        <span style="opacity:0.4;font-size:0.8em;">${timeAgo(e.createdAt)}</span>
                    </div>`;
                }).join('') : '<div style="opacity:0.4;font-size:0.8em;">暂无数据</div>'}
            </div>

            <div style="padding:0 18px;margin-top:12px;">
                <h4 style="margin:0 0 8px;font-size:0.9em;"><i class="fa-solid fa-bullseye"></i> 最近命中</h4>
                ${topHits.length ? topHits.map(e => {
                    const pc = pillarConfig[e._pillar];
                    return `<div style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:0.82em;border-bottom:1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.05));">
                        <span style="color:${pc.color};font-size:0.75em;"><i class="fa-solid ${pc.icon}"></i> ${pc.label}</span>
                        <span style="flex:1;">${escapeHtml(e.title || e.name || (e.content || '').slice(0, 25))}</span>
                        <span style="color:#4caf50;font-size:0.8em;">命中 ${e.hitCount}次</span>
                    </div>`;
                }).join('') : '<div style="opacity:0.4;font-size:0.8em;">暂无命中记录</div>'}
            </div>

            ${injectionInfo ? `
            <div style="padding:0 18px;margin-top:12px;">
                <h4 style="margin:0 0 8px;font-size:0.9em;"><i class="fa-solid fa-syringe"></i> 上次注入</h4>
                <div style="font-size:0.82em;opacity:0.7;">
                    NPC ${injectionInfo.npcCount || 0} 个 · 物品 ${injectionInfo.itemCount || 0} 个 · 里程碑 ${injectionInfo.milestoneCount || injectionInfo.timelineCount || 0} 条 · 记忆 ${injectionInfo.memoryCount || 0} 条
                    ${injectionInfo.tokenEstimate != null ? ` · ~${injectionInfo.tokenEstimate} tokens` : ''}
                </div>
            </div>` : ''}

            ${maintInfo ? `
            <div style="margin:12px 18px;padding:10px;background:rgba(255,152,0,0.1);border:1px solid rgba(255,152,0,0.3);border-radius:8px;display:flex;align-items:center;gap:8px;">
                <i class="fa-solid fa-triangle-exclamation" style="color:#ff9800;"></i>
                <span style="font-size:0.85em;">${maintInfo.issueCount} 条记忆需要维护</span>
                <button class="menu_button" id="bb_dash_do_maint" style="margin-left:auto;font-size:0.8em;">去维护</button>
            </div>` : `
            <div style="margin:12px 18px;padding:10px;background:rgba(76,175,80,0.1);border:1px solid rgba(76,175,80,0.3);border-radius:8px;display:flex;align-items:center;gap:8px;">
                <i class="fa-solid fa-circle-check" style="color:#4caf50;"></i>
                <span style="font-size:0.85em;">记忆状态良好，无需维护</span>
            </div>`}
        `;

        // Bind maintenance button
        contentEl.querySelector('#bb_dash_do_maint')?.addEventListener('click', () => {
            overlay.remove();
            // Trigger maintenance
            const maintBtn = document.querySelector('#bb_memory_maintenance_btn');
            if (maintBtn) maintBtn.click();
        });
    } catch (err) {
        contentEl.innerHTML = `<div class="bb-mem-empty">加载失败：${escapeHtml(err.message)}</div>`;
    }
}

// ═══ 工具函数 ═══

async function updateCurrentSlotBar(overlay, chatId, cachedData = null) {
    const nameEl = overlay.querySelector('#bb_current_slot_name');
    const countEl = overlay.querySelector('#bb_current_slot_count');
    if (!nameEl && !countEl) return;

    const [npc, items, timeline, memories] = cachedData
        ? [cachedData.npc || [], cachedData.items || [], cachedData.timeline || [], cachedData.memories || []]
        : await Promise.all([
            getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
        ]);
    const settings = getSettings();
    const currentSlot = settings.currentSlotName || 'default';

    if (nameEl) nameEl.textContent = currentSlot;
    if (countEl) countEl.textContent = String(memories.length);
}

// ═══════════════════════════════════════════════════════════
//  v6.8.0 时间线线程面板
// ═══════════════════════════════════════════════════════════

function showThreadSummaryForm(overlay, chatId, threads) {
    const settings = getSettings();
    const scopes = {
        selected_linked: '一条时间线及其对应里程碑',
        selected_all: '一条时间线 + 所有里程碑',
        all_threads: '所有时间线',
        all_with_milestones: '所有时间线 + 所有里程碑',
    };
    const form = createManagerFormOverlay();
    const defaultScope = scopes[settings.timelineSummaryScope] ? settings.timelineSummaryScope : 'all_with_milestones';
    form.innerHTML = `<div class="bb-mem-form-popup bb-thread-summary-popup">
        <div class="bb-mem-form-header"><h3><i class="fa-solid fa-wand-magic-sparkles"></i> 时间线 / 里程碑总结</h3><button class="menu_button" data-action="close" title="关闭"><i class="fa-solid fa-xmark"></i></button></div>
        <div class="bb-mem-form-body">
            <label>总结范围<select class="bb-input bb-summary-scope">${Object.entries(scopes).map(([value, label]) => `<option value="${value}" ${value === defaultScope ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
            <label class="bb-summary-timeline-label">时间线<select class="bb-input bb-summary-timeline">${threads.map(thread => `<option value="${escapeAttr(thread.id)}" ${thread.id === settings.timelineSummaryTimelineId ? 'selected' : ''}>${escapeHtml(thread.name || '未命名时间线')}</option>`).join('')}</select></label>
            <div class="bb-summary-form-status" role="status"></div>
        </div>
        <div class="bb-mem-form-footer"><button class="menu_button" data-action="cancel">取消</button><button class="menu_button" data-action="generate"><i class="fa-solid fa-wand-magic-sparkles"></i> 生成总结建议</button></div>
    </div>`;
    applyManagerFormLayer(form);
    const close = () => removeTopLayerElement(form);
    form.querySelector('[data-action="close"]').onclick = close;
    form.querySelector('[data-action="cancel"]').onclick = close;
    form.addEventListener('click', event => { if (event.target === form) close(); });
    const scopeSelect = form.querySelector('.bb-summary-scope');
    const timelineSelect = form.querySelector('.bb-summary-timeline');
    const updateScope = () => {
        const single = scopeSelect.value.startsWith('selected_');
        form.querySelector('.bb-summary-timeline-label').style.display = single ? '' : 'none';
        form.querySelector('[data-action="generate"]').disabled = single && !threads.length;
        form.querySelector('.bb-summary-form-status').textContent = single && !threads.length ? '暂无可选择的时间线' : '';
    };
    scopeSelect.onchange = updateScope;
    updateScope();
    form.querySelector('[data-action="generate"]').onclick = async () => {
        const scope = scopeSelect.value;
        const timelineId = timelineSelect.value || '';
        if (scope.startsWith('selected_') && !timelineId) { showToast('请先选择时间线', 'warning'); return; }
        updateSettings({ timelineSummaryScope: scope, timelineSummaryTimelineId: timelineId });
        close();
        const button = overlay.querySelector('#bb_thread_refresh_inline');
        const status = overlay.querySelector('.bb-thread-summary-status');
        const original = button?.innerHTML;
        if (button) { button.disabled = true; button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 生成中...'; }
        if (status) status.textContent = '正在准备总结范围...';
        try {
            const { regenerateThreadSummary } = await import('./memory-maintainer.js');
            const result = await regenerateThreadSummary(chatId, { scope, timelineId, target: scope === 'all_threads' ? 'timeline' : 'both',
                onProgress: message => { if (status?.isConnected) status.textContent = message; },
            });
            if (result.error) throw new Error(result.error);
            showToast(result.summary || '总结完成', 'info');
            await renderThreadPanel(overlay, chatId);
            await rerenderManagerList(overlay, chatId);
            const nextStatus = overlay.querySelector('.bb-thread-summary-status');
            if (nextStatus) nextStatus.textContent = result.summary || '总结完成';
        } catch (error) {
            if (status?.isConnected) status.textContent = `总结失败：${error.message}`;
            showToast(`总结失败：${error.message}`, 'error');
        } finally {
            if (button?.isConnected) { button.disabled = false; button.innerHTML = original; }
        }
    };
}

async function runTimelineOrganization(overlay, chatId, button, options = {}) {
    if (String(SillyTavern.getContext().chatId) !== String(chatId)) { showToast('聊天已切换，请重新打开管理器', 'warning'); return; }
    const panel = overlay.querySelector('#bb_thread_panel_content');
    if (panel.dataset.organizationBusy === 'true') return;
    panel.dataset.organizationBusy = 'true';
    const status = panel.querySelector('.bb-thread-summary-status');
    const buttons = [...panel.querySelectorAll('.bb-thread-panel-toolbar button')];
    const original = button.innerHTML;
    buttons.forEach(item => { item.disabled = true; });
    button.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> 处理中…';
    if (status) status.textContent = options.undo ? '正在恢复上次整理快照…' : '正在读取时间线与里程碑…';
    try {
        let result;
        if (options.undo) {
            const { undoLastCuration } = await import('./memory-curator.js');
            result = await undoLastCuration(chatId);
            if (!result.ok) throw new Error(result.error || result.summary || '没有可撤销的整理记录');
        } else {
            const { reviewTimelineOrganization } = await import('./timeline-organization.js');
            result = await reviewTimelineOrganization(chatId, { ...options, onProgress: message => { if (status?.isConnected) status.textContent = message; } });
        }
        const message = result.summary || result.applyResult?.summary || '审核结束';
        showToast(message, 'info');
        if (String(SillyTavern.getContext().chatId) !== String(chatId) || !overlay.isConnected) return;
        await renderThreadPanel(overlay, chatId);
        await rerenderManagerList(overlay, chatId);
        const nextStatus = overlay.querySelector('.bb-thread-summary-status');
        if (nextStatus) nextStatus.textContent = message;
    } catch (error) {
        if (status?.isConnected) status.textContent = '时间线整理失败：' + error.message;
        showToast('时间线整理失败：' + error.message, 'error');
    } finally {
        delete panel.dataset.organizationBusy;
        buttons.forEach(item => { if (item.isConnected) item.disabled = false; });
        if (button.isConnected) button.innerHTML = original;
    }
}

async function renderThreadPanel(overlay, chatId) {
    const panel = overlay.querySelector('#bb_thread_panel_content');
    if (!panel) return;

    const threads = await getTimelineThreads(chatId);
    const timeline = await getTimeline(chatId);

    // v7.6.0 过滤已归档线程
    const activeThreads = threads.filter(t => !isArchived(t));

    const statusLabel = { ongoing: '进行中', ended: '已结束', paused: '暂停', resident: '★常驻', archived: '已归档' };
    const statusIcon = { ongoing: '●', ended: '✓', paused: '⏸', resident: '★', archived: '📦' };
    const entryStatusIcon = { ongoing: '→', ended: '✓', milestone: '◆', paused: '⏸' };
    const typeLabel = { plot: '', emotional: '[感情]', side: '[支线]', world: '[世界]' };

    let html = `
        <div class="bb-thread-panel-toolbar">
            <span style="font-weight:bold;">${activeThreads.length} 条时间线</span>
            <button class="menu_button" id="bb_thread_new_btn" style="font-size:0.85em;background:#4caf50;color:#fff;">
                <i class="fa-solid fa-plus"></i> 新建时间线
            </button>
            <button class="menu_button" id="bb_thread_refresh_inline" style="font-size:0.85em;">
                <i class="fa-solid fa-wand-magic-sparkles"></i> 总结
            </button>
            <button class="menu_button" id="bb_thread_ai_tags"><i class="fa-solid fa-tags"></i> AI 安排标签</button>
            <button class="menu_button" id="bb_thread_ai_merge"><i class="fa-solid fa-code-merge"></i> AI 合并时间线</button>
            <button class="menu_button" id="bb_thread_organization_resume">继续标签 / 合并草稿</button>
            <button class="menu_button" id="bb_thread_organization_undo">撤销上次整理 / 总结</button>
        </div><p class="bb-thread-organization-help">AI 读取当前聊天全部时间线和里程碑（归档资料只读）。先审核、编辑并勾选建议，确认后保存；合并同步迁移所属时间线标签。</p><div class="bb-thread-summary-status" role="status" aria-live="polite"></div>`;
    if (!activeThreads.length) html += '<div class="bb-thread-empty"><i class="fa-solid fa-timeline"></i><p>暂无时间线</p></div>';

    for (let ti = 0; ti < activeThreads.length; ti++) {
        const thread = activeThreads[ti];
        const st = thread.status || 'ongoing';
        const entries = thread.entries || [];

        // 状态切换按钮
        const statusBtns = [];
        if (st === 'ongoing') {
            statusBtns.push(`<button class="menu_button bb-thread-btn-pause" data-thread-idx="${ti}" title="暂停">⏸</button>`);
            statusBtns.push(`<button class="menu_button bb-thread-btn-end" data-thread-idx="${ti}" title="结束">✓</button>`);
        } else if (st === 'paused') {
            statusBtns.push(`<button class="menu_button bb-thread-btn-resume" data-thread-idx="${ti}" title="继续">▶</button>`);
            statusBtns.push(`<button class="menu_button bb-thread-btn-end" data-thread-idx="${ti}" title="结束">✓</button>`);
        } else if (st === 'ended') {
            statusBtns.push(`<button class="menu_button bb-thread-btn-resume" data-thread-idx="${ti}" title="重新激活">▶</button>`);
        }
        if (st !== 'resident') {
            statusBtns.push(`<button class="menu_button bb-thread-btn-resident" data-thread-idx="${ti}" title="设为常驻">★</button>`);
        } else {
            statusBtns.push(`<button class="menu_button bb-thread-btn-unresident" data-thread-idx="${ti}" title="取消常驻">☆</button>`);
        }

        const hasOngoing = entries.some(e => e.status === 'ongoing');
        const cardId = `bb_thread_card_${ti}`;

        html += `
        <div class="bb-thread-card">
            <div class="bb-thread-header bb-thread-collapse-toggle" data-card-id="${cardId}">
                <i class="fa-solid ${hasOngoing ? 'fa-chevron-down' : 'fa-chevron-right'} bb-thread-chevron"></i>
                <span class="bb-thread-status" data-status="${st}">${statusIcon[st] || '●'} ${statusLabel[st] || st}</span>
                <span class="bb-thread-type">${typeLabel[thread.type] || ''}</span>
                <strong class="bb-thread-name">${escapeHtml(thread.name)}</strong>
                ${thread.summary ? `<span class="bb-thread-summary">— ${escapeHtml(thread.summary)}</span>` : ''}
                <div class="bb-thread-actions">
                    ${statusBtns.join('')}
                    <button class="menu_button bb-thread-btn-edit" data-thread-idx="${ti}" title="编辑时间线"><i class="fa-solid fa-pen"></i></button>
                    <button class="menu_button bb-thread-btn-archive" data-thread-idx="${ti}" title="归档时间线"><i class="fa-solid fa-box-archive"></i></button>
                    <button class="menu_button bb-thread-btn-delete" data-thread-idx="${ti}" title="删除时间线"><i class="fa-solid fa-trash"></i></button>
                </div>
            </div>
            <div class="bb-thread-last-summary"><i class="fa-regular fa-clock"></i> 上次总结时间：<span>${escapeHtml(formatTimelineSummaryTime(thread.lastSummarizedAt))}</span></div>
            <div class="bb-thread-entries" id="${cardId}_entries" style="${hasOngoing ? '' : 'display:none;'}">`;

        if (entries.length) {
            for (let ei = 0; ei < entries.length; ei++) {
                const entry = entries[ei];
                const entryPeriod = entry.period || entry.storyTime || entry.time || '';
                const entryEvent = entry.event || entry.title || entry.summary || entry.note || '';
                html += `
                <div class="bb-thread-entry">
                    <span class="bb-thread-entry-status">${entryStatusIcon[entry.status] || '·'}</span>
                    <span class="bb-thread-entry-period">${escapeHtml(entryPeriod)}</span>
                    <span class="bb-thread-entry-event">${escapeHtml(entryEvent)}</span>
                    ${entry.status === 'ongoing' ? '<span class="bb-thread-entry-ongoing">进行中</span>' : ''}
                    <button class="bb-thread-entry-edit menu_button" data-thread-idx="${ti}" data-entry-idx="${ei}" title="编辑"><i class="fa-solid fa-pen"></i></button>
                    <button class="bb-thread-entry-del menu_button" data-thread-idx="${ti}" data-entry-idx="${ei}" title="删除"><i class="fa-solid fa-xmark"></i></button>
                </div>`;
            }
        } else {
            html += '<div style="font-size:0.75em;opacity:0.3;padding:4px 24px;">无条目</div>';
        }

        html += '</div></div>';
    }

    // v8.3.0 里程碑列表（默认展开，含时间线归属标记）
    const tlId = 'bb_thread_detail_timeline';
    const allTimelineEntries = timeline.filter(entry => !isArchived(entry)).sort((a, b) =>
        compareEntriesByEventTime(a, b, { eraOrder: getSettings().eventTimeOrder }));
    if (allTimelineEntries.length) {
        html += `
        <div class="bb-thread-detail-section">
            <button class="bb-thread-detail-toggle" id="${tlId}_toggle" data-collapsed="false">
                <i class="fa-solid fa-chevron-down"></i>
                里程碑列表 (${allTimelineEntries.length}条)
            </button>
            <div class="bb-milestone-batch-toolbar">
                <label><input type="checkbox" id="bb_thread_milestone_all" /> 全选</label>
                <select class="bb-input" id="bb_thread_milestone_filter" aria-label="筛选里程碑时间线"><option value="all">所有时间线</option><option value="none">其他 / 无标签</option>${threads.map(thread => `<option value="${escapeAttr(thread.id)}">${escapeHtml(thread.name || '未命名时间线')}</option>`).join('')}</select>
                <button class="menu_button" id="bb_thread_milestone_assign" disabled><i class="fa-solid fa-timeline"></i> 设置所属时间线</button>
                <span id="bb_thread_milestone_selected" role="status">已选 0 条</span>
            </div>
            <div class="bb-thread-detail-list" id="${tlId}_list">
                ${allTimelineEntries.map(t => {
                    const tStatus = t.status === 'ongoing' ? '进行中' : t.status === 'ended' ? '已结束' : t.status === 'foreshadow' ? '伏笔' : t.status || '';
                    const inThread = milestoneTimelineName(t, threads);
                    const threadTag = `<button class="bb-thread-detail-thread bb-thread-detail-assign menu_button" data-id="${escapeAttr(t.id)}" title="设置所属时间线"><i class="fa-solid fa-timeline"></i> ${escapeHtml(inThread || '其他 / 无标签')}</button>`;
                    return `
                    <div class="bb-thread-detail-item" data-timeline-id="${inThread ? escapeAttr(t.timelineId) : ''}">
                        <input type="checkbox" class="bb-thread-milestone-cb" data-id="${escapeAttr(t.id)}" aria-label="选择里程碑 ${escapeAttr(t.event || t.title || t.summary || '')}" />
                        <span class="bb-thread-detail-time">${escapeHtml(t.storyTime || '?')}</span>
                        <span class="bb-thread-detail-event">${escapeHtml(t.event || t.summary || '')}</span>
                        ${tStatus ? `<span class="bb-thread-detail-status">${escapeHtml(tStatus)}</span>` : ''}
                        ${threadTag}
                        <span style="flex:1;"></span>
                        <button class="bb-thread-detail-edit menu_button" data-id="${escapeAttr(t.id)}" title="编辑"><i class="fa-solid fa-pen"></i></button>
                    </div>`;
                }).join('')}
            </div>
        </div>`;
    }

    panel.innerHTML = html;

    // 绑定刷新按钮
    panel.querySelector('#bb_thread_refresh_inline')?.addEventListener('click', () => showThreadSummaryForm(overlay, chatId, activeThreads));
    for (const [id, options] of [
        ['bb_thread_ai_tags', { mode: 'tags' }], ['bb_thread_ai_merge', { mode: 'merge' }],
        ['bb_thread_organization_resume', { resume: true }], ['bb_thread_organization_undo', { undo: true }],
    ]) panel.querySelector('#' + id)?.addEventListener('click', event => runTimelineOrganization(overlay, chatId, event.currentTarget, options));

    const milestoneBoxes = () => [...panel.querySelectorAll('.bb-thread-milestone-cb')];
    const visibleBoxes = () => milestoneBoxes().filter(box => box.closest('.bb-thread-detail-item').style.display !== 'none');
    const updateMilestoneSelection = () => {
        const selected = milestoneBoxes().filter(box => box.checked);
        const visible = visibleBoxes();
        const all = panel.querySelector('#bb_thread_milestone_all');
        if (all) { all.checked = visible.length > 0 && visible.every(box => box.checked); all.indeterminate = visible.some(box => box.checked) && !all.checked; }
        const assign = panel.querySelector('#bb_thread_milestone_assign');
        if (assign) assign.disabled = !selected.length;
        const count = panel.querySelector('#bb_thread_milestone_selected');
        if (count) count.textContent = `已选 ${selected.length} 条`;
    };
    panel.querySelector('#bb_thread_milestone_all')?.addEventListener('change', event => {
        visibleBoxes().forEach(box => { box.checked = event.target.checked; });
        updateMilestoneSelection();
    });
    milestoneBoxes().forEach(box => box.addEventListener('change', updateMilestoneSelection));
    panel.querySelector('#bb_thread_milestone_filter')?.addEventListener('change', event => {
        const value = event.target.value;
        panel.querySelectorAll('.bb-thread-detail-item').forEach(row => {
            const matches = value === 'all' || (value === 'none' ? !row.dataset.timelineId : row.dataset.timelineId === value);
            row.style.display = matches ? '' : 'none';
            if (!matches) row.querySelector('.bb-thread-milestone-cb').checked = false;
        });
        updateMilestoneSelection();
    });
    panel.querySelector('#bb_thread_milestone_assign')?.addEventListener('click', () => {
        showMilestoneTimelineForm(overlay, chatId, milestoneBoxes().filter(box => box.checked).map(box => box.dataset.id));
    });
    panel.querySelectorAll('.bb-thread-detail-assign').forEach(button => {
        button.addEventListener('click', () => showMilestoneTimelineForm(overlay, chatId, [button.dataset.id]));
    });

    // v7.9.0 新建线程
    panel.querySelector('#bb_thread_new_btn')?.addEventListener('click', () => {
        showThreadCreateForm(overlay, chatId);
    });

    // 绑定详细条目折叠
    const toggle = panel.querySelector(`#${tlId}_toggle`);
    const list = panel.querySelector(`#${tlId}_list`);
    if (toggle && list) {
        toggle.addEventListener('click', () => {
            const collapsed = toggle.dataset.collapsed === 'true';
            toggle.dataset.collapsed = collapsed ? 'false' : 'true';
            list.style.display = collapsed ? '' : 'none';
            toggle.querySelector('i').className = collapsed ? 'fa-solid fa-chevron-down' : 'fa-solid fa-chevron-right';
            toggle.innerHTML = toggle.innerHTML.replace(collapsed ? '点击展开' : '点击收起', collapsed ? '点击收起' : '点击展开');
        });
    }

    // 绑定详细条目编辑按钮
    panel.querySelectorAll('.bb-thread-detail-edit').forEach(btn => {
        btn.addEventListener('click', async () => {
            const id = btn.dataset.id;
            const entry = timeline.find(t => t.id === id);
            if (entry) {
                showQuickEditForm(overlay, chatId, entry.id, 'milestone');
            }
        });
    });

    // ═══ v7.3.0 线程折叠/展开 ═══
    panel.querySelectorAll('.bb-thread-collapse-toggle').forEach(header => {
        header.addEventListener('click', (e) => {
            // 不拦截按钮点击
            if (e.target.closest('.menu_button')) return;
            const cardId = header.dataset.cardId;
            const entries = panel.querySelector(`#${cardId}_entries`);
            const chevron = header.querySelector('.bb-thread-chevron');
            if (entries) {
                const isHidden = entries.style.display === 'none';
                entries.style.display = isHidden ? '' : 'none';
                if (chevron) {
                    chevron.className = isHidden ? 'fa-solid fa-chevron-down bb-thread-chevron' : 'fa-solid fa-chevron-right bb-thread-chevron';
                }
            }
        });
    });

    // ═══ v7.0.0 线程管理按钮绑定 ═══

    const bindThreadBtn = (selector, handler) => {
        panel.querySelectorAll(selector).forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                try {
                    await handler(btn);
                } catch (err) {
                    console.error('[BB-Memory] 时间线操作失败:', err.message || err);
                }
            });
        });
    };

    // 编辑时间线
    bindThreadBtn('.bb-thread-btn-edit', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) showThreadEditForm(overlay, chatId, thread);
    });

    // 删除时间线
    bindThreadBtn('.bb-thread-btn-delete', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread && confirm(`确认删除时间线「${thread.name}」？`)) {
            const result = await removeTimelineThread(chatId, thread.id);
            console.log('[BB-Memory] 删除时间线结果:', result, 'chatId:', chatId, 'timelineId:', thread.id);
            await renderThreadPanel(overlay, chatId);
        }
    });

    // v7.6.0 归档时间线
    bindThreadBtn('.bb-thread-btn-archive', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) {
            await upsertTimelineThread(chatId, { ...thread, status: 'archived' });
            showToast('已归档时间线', 'success');
            await renderThreadPanel(overlay, chatId);
        }
    });

    // 状态切换：暂停
    bindThreadBtn('.bb-thread-btn-pause', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) {
            console.log('[BB-Memory] 暂停时间线:', thread.name, 'chatId:', chatId);
            await upsertTimelineThread(chatId, { ...thread, status: 'paused' });
            await renderThreadPanel(overlay, chatId);
        }
    });

    // 状态切换：继续/重新激活
    bindThreadBtn('.bb-thread-btn-resume', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) {
            await upsertTimelineThread(chatId, { ...thread, status: 'ongoing' });
            await renderThreadPanel(overlay, chatId);
        }
    });

    // 状态切换：结束
    bindThreadBtn('.bb-thread-btn-end', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) {
            await upsertTimelineThread(chatId, { ...thread, status: 'ended' });
            await renderThreadPanel(overlay, chatId);
        }
    });

    // 设为常驻
    bindThreadBtn('.bb-thread-btn-resident', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) {
            await upsertTimelineThread(chatId, { ...thread, status: 'resident', priority: 'high' });
            await renderThreadPanel(overlay, chatId);
        }
    });

    // 取消常驻
    bindThreadBtn('.bb-thread-btn-unresident', async (btn) => {
        const idx = parseInt(btn.dataset.threadIdx);
        const thread = activeThreads[idx];
        if (thread) {
            await upsertTimelineThread(chatId, { ...thread, status: 'ongoing' });
            await renderThreadPanel(overlay, chatId);
        }
    });

    // 编辑时间线节点
    bindThreadBtn('.bb-thread-entry-edit', async (btn) => {
        const ti = parseInt(btn.dataset.threadIdx);
        const ei = parseInt(btn.dataset.entryIdx);
        const thread = activeThreads[ti];
        if (thread && thread.entries[ei]) {
            showThreadEntryEditForm(overlay, chatId, thread, ei);
        }
    });

    // 删除时间线节点
    bindThreadBtn('.bb-thread-entry-del', async (btn) => {
        const ti = parseInt(btn.dataset.threadIdx);
        const ei = parseInt(btn.dataset.entryIdx);
        const thread = activeThreads[ti];
        if (thread && thread.entries[ei] && confirm(`确认删除条目「${thread.entries[ei].event || thread.entries[ei].title || thread.entries[ei].summary || thread.entries[ei].note || ''}」？`)) {
            thread.entries.splice(ei, 1);
            await upsertTimelineThread(chatId, thread);
            await renderThreadPanel(overlay, chatId);
        }
    });
}

// ═══════════════════════════════════════════════════════════
//  v7.0.0 时间线编辑表单
// ═══════════════════════════════════════════════════════════

function showThreadEditForm(overlay, chatId, thread) {
    // 移除已有表单
    const formOverlay = createManagerFormOverlay('bb-mem-form-overlay bb-thread-form-overlay');
    formOverlay.innerHTML = `
    <div class="bb-mem-form-popup" style="max-width:480px;">
        <div class="bb-mem-form-header">
            <h3><i class="fa-solid fa-timeline"></i> 编辑时间线</h3>
            <span class="bb-thread-form-close" style="cursor:pointer;font-size:1.2em;">&times;</span>
        </div>
        <div class="bb-mem-form-body">
            <div class="bb-mem-form-row">
                <label>时间线名称</label>
                <input type="text" class="bb-input bb-thread-form-name" value="${escapeHtml(thread.name || '')}" />
            </div>
            <div class="bb-mem-form-row">
                <label>类型</label>
                <select class="bb-input bb-thread-form-type">
                    <option value="plot" ${thread.type === 'plot' ? 'selected' : ''}>主线剧情</option>
                    <option value="emotional" ${thread.type === 'emotional' ? 'selected' : ''}>感情线</option>
                    <option value="side" ${thread.type === 'side' ? 'selected' : ''}>支线</option>
                    <option value="world" ${thread.type === 'world' ? 'selected' : ''}>世界观</option>
                </select>
            </div>
            <div class="bb-mem-form-row">
                <label>优先级</label>
                <select class="bb-input bb-thread-form-priority">
                    <option value="high" ${thread.priority === 'high' ? 'selected' : ''}>高</option>
                    <option value="medium" ${thread.priority === 'medium' ? 'selected' : ''}>中</option>
                    <option value="low" ${thread.priority === 'low' ? 'selected' : ''}>低</option>
                </select>
            </div>
            <div class="bb-mem-form-row">
                <label>一句话总结 <small>注入时显示在AI上下文中</small></label>
                <textarea class="bb-input bb-thread-form-summary" rows="2" placeholder="如：从北境初遇到战后表白，经历三年分离与重逢">${escapeHtml(thread.summary || '')}</textarea>
            </div>
        </div>
        <div class="bb-mem-form-footer">
            <button class="menu_button bb-thread-form-save"><i class="fa-solid fa-check"></i> 保存</button>
            <button class="menu_button bb-thread-form-cancel">取消</button>
        </div>
    </div>`;
    applyManagerFormLayer(formOverlay);
    const close = () => formOverlay.remove();
    formOverlay.querySelector('.bb-thread-form-close')?.addEventListener('click', close);
    formOverlay.querySelector('.bb-thread-form-cancel')?.addEventListener('click', close);
    formOverlay.addEventListener('click', (e) => { if (e.target === formOverlay) close(); });

    formOverlay.querySelector('.bb-thread-form-save')?.addEventListener('click', async () => {
        try {
            const name = formOverlay.querySelector('.bb-thread-form-name')?.value?.trim();
            const type = formOverlay.querySelector('.bb-thread-form-type')?.value;
            const priority = formOverlay.querySelector('.bb-thread-form-priority')?.value;
            const summary = formOverlay.querySelector('.bb-thread-form-summary')?.value?.trim();
            if (!name) return;
            console.log('[BB-Memory] 保存时间线编辑:', name, type, priority);
            await editManual(chatId,'timeline',thread.id,{name,type,priority,summary:summary||''},{expected:thread});
            close();
            await renderThreadPanel(overlay, chatId);
        } catch (err) {
            console.error('[BB-Memory] 保存时间线失败:', err.message || err);
        }
    });
}

// v7.9.0 新建时间线表单
function showThreadCreateForm(overlay, chatId) {
    const formOverlay = createManagerFormOverlay('bb-mem-form-overlay bb-thread-form-overlay');
    formOverlay.innerHTML = `
    <div class="bb-mem-form-popup" style="max-width:480px;">
        <div class="bb-mem-form-header">
            <h3><i class="fa-solid fa-plus"></i> 新建时间线</h3>
            <span class="bb-thread-form-close" style="cursor:pointer;font-size:1.2em;">&times;</span>
        </div>
        <div class="bb-mem-form-body">
            <div class="bb-mem-form-row">
                <label>时间线名称 *</label>
                <input type="text" class="bb-input bb-thread-form-name" placeholder="如：主线·战前动员" />
            </div>
            <div class="bb-mem-form-row">
                <label>类型</label>
                <select class="bb-input bb-thread-form-type">
                    <option value="plot" selected>主线剧情</option>
                    <option value="emotional">感情线</option>
                    <option value="side">支线</option>
                    <option value="world">世界观</option>
                </select>
            </div>
            <div class="bb-mem-form-row">
                <label>优先级</label>
                <select class="bb-input bb-thread-form-priority">
                    <option value="high">高</option>
                    <option value="medium" selected>中</option>
                    <option value="low">低</option>
                </select>
            </div>
            <div class="bb-mem-form-row">
                <label>一句话总结 <small>注入时显示在AI上下文中</small></label>
                <textarea class="bb-input bb-thread-form-summary" rows="2" placeholder="如：从北境初遇到战后表白，经历三年分离与重逢"></textarea>
            </div>
        </div>
        <div class="bb-mem-form-footer">
            <button class="menu_button bb-thread-form-save"><i class="fa-solid fa-check"></i> 创建</button>
            <button class="menu_button bb-thread-form-cancel">取消</button>
        </div>
    </div>`;
    applyManagerFormLayer(formOverlay);
    const close = () => formOverlay.remove();
    formOverlay.querySelector('.bb-thread-form-close')?.addEventListener('click', close);
    formOverlay.querySelector('.bb-thread-form-cancel')?.addEventListener('click', close);
    formOverlay.addEventListener('click', (e) => { if (e.target === formOverlay) close(); });

    formOverlay.querySelector('.bb-thread-form-save')?.addEventListener('click', async () => {
        try {
            const name = formOverlay.querySelector('.bb-thread-form-name')?.value?.trim();
            if (!name) return;
            const type = formOverlay.querySelector('.bb-thread-form-type')?.value || 'plot';
            const priority = formOverlay.querySelector('.bb-thread-form-priority')?.value || 'medium';
            const summary = formOverlay.querySelector('.bb-thread-form-summary')?.value?.trim() || '';
            await upsertTimelineThread(chatId, { name, type, priority, summary, status: 'ongoing', entries: [] });
            close();
            await renderThreadPanel(overlay, chatId);
        } catch (err) {
            console.error('[BB-Memory] 创建时间线失败:', err.message || err);
        }
    });
}

function showThreadEntryEditForm(overlay, chatId, thread, entryIdx) {
    const entry = thread.entries[entryIdx];
    if (!entry) return;
    const formOverlay = createManagerFormOverlay('bb-mem-form-overlay bb-thread-form-overlay');
    formOverlay.innerHTML = `
    <div class="bb-mem-form-popup" style="max-width:480px;">
        <div class="bb-mem-form-header">
            <h3><i class="fa-solid fa-clock"></i> 编辑时间线节点</h3>
            <span class="bb-thread-form-close" style="cursor:pointer;font-size:1.2em;">&times;</span>
        </div>
        <div class="bb-mem-form-body">
            <div class="bb-mem-form-row">
                <label>时间区间</label>
                <input type="text" class="bb-input bb-thread-form-period" value="${escapeHtml(entry.period || '')}" placeholder="如：123年1月-2月" />
            </div>
            <div class="bb-mem-form-row">
                <label>事件描述</label>
                <input type="text" class="bb-input bb-thread-form-event" value="${escapeHtml(entry.event || '')}" />
            </div>
            <div class="bb-mem-form-row">
                <label>状态</label>
                <select class="bb-input bb-thread-form-entry-status">
                    <option value="ongoing" ${entry.status === 'ongoing' ? 'selected' : ''}>进行中</option>
                    <option value="ended" ${entry.status === 'ended' ? 'selected' : ''}>已结束</option>
                    <option value="milestone" ${entry.status === 'milestone' ? 'selected' : ''}>里程碑</option>
                </select>
            </div>
        </div>
        <div class="bb-mem-form-footer">
            <button class="menu_button bb-thread-form-save"><i class="fa-solid fa-check"></i> 保存</button>
            <button class="menu_button bb-thread-form-cancel">取消</button>
        </div>
    </div>`;
    applyManagerFormLayer(formOverlay);
    const close = () => formOverlay.remove();
    formOverlay.querySelector('.bb-thread-form-close')?.addEventListener('click', close);
    formOverlay.querySelector('.bb-thread-form-cancel')?.addEventListener('click', close);
    formOverlay.addEventListener('click', (e) => { if (e.target === formOverlay) close(); });

    formOverlay.querySelector('.bb-thread-form-save')?.addEventListener('click', async () => {
        try {
            const period = formOverlay.querySelector('.bb-thread-form-period')?.value?.trim();
            const event = formOverlay.querySelector('.bb-thread-form-event')?.value?.trim();
            const status = formOverlay.querySelector('.bb-thread-form-entry-status')?.value;
            if (!event) return;
            thread.entries[entryIdx] = { ...entry, period: period || '', event, status: status || 'ongoing' };
            await editManual(chatId,'timeline',thread.id,{entries:thread.entries});
            close();
            await renderThreadPanel(overlay, chatId);
        } catch (err) {
            console.error('[BB-Memory] 保存条目失败:', err.message || err);
        }
    });
}

export function managerMemoryTier(entry) {
    if (entry.keepPermanent) return 'eternal';
    if (entry.memoryTier) return entry.memoryTier;
    if (entry.resident) return 'core';
    if (entry._pillar === 'milestone') return entry.injectionMode === 'vector' ? 'stable' : 'eternal';
    return 'stable';
}

async function rerenderManagerList(overlay, chatId, cachedData = null) {
    const [npc, items, timeline, memories] = cachedData
        ? [cachedData.npc || [], cachedData.items || [], cachedData.timeline || [], cachedData.memories || []]
        : await Promise.all([
            getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
        ]);
    const threads = cachedData?.threads || await getTimelineThreads(chatId);

    // v8.7.1 加载地图数据
    let mapLocations = [];
    if (cachedData?.mapLocations) {
        mapLocations = cachedData.mapLocations;
    } else if (cachedData?.map?.locations) {
        mapLocations = Object.values(cachedData.map.locations || {});
    }
    if (!cachedData || (!cachedData.mapLocations && !cachedData.map?.locations)) {
        try {
            const { getLocations } = await import('./map-store.js');
            mapLocations = await getLocations(chatId);
        } catch { /* ignore */ }
    }

    let allEntries = [
        ...npc.map(e => ({ ...e, _pillar: 'npc' })),
        ...items.map(e => ({ ...e, _pillar: 'item' })),
        ...timeline.map(e => ({ ...e, _pillar: 'milestone', _timelineName: milestoneTimelineName(e, threads) })),
        ...memories.map(e => ({ ...e, _pillar: 'mem' })),
        ...(mapLocations || []).map(e => ({ ...e, _pillar: 'map', title: e.name, content: e.description, name: e.name })),
    ];

    // v7.6.0 过滤已归档条目
    allEntries = allEntries.filter(e => !isArchived(e));

    // 应用筛选
    if (activeFilter && activeFilter !== 'all') {
        allEntries = allEntries.filter(e => e._pillar === activeFilter);
    }
    const tier = overlay.querySelector('#bb_mgr_tier')?.value || 'all';
    const importance = Math.max(0, Math.min(100, Number(overlay.querySelector('#bb_mgr_importance')?.value) || 0)) / 100;
    allEntries = allEntries.filter(e => (tier === 'all' || managerMemoryTier(e) === tier)
        && (!importance || (e._pillar === 'mem' && (e.importance ?? 0.5) >= importance)));
    const query = overlay.querySelector('#bb_mgr_search')?.value.trim().toLocaleLowerCase();
    if (query) allEntries = allEntries.filter(e => [e.name,e.title,e.content,e.summary,e.event,e.description,...(e.tags || []).map(t => typeof t === 'string' ? t : t.name)].some(value => String(value || '').toLocaleLowerCase().includes(query)));

    // 排序
    const sortEl = overlay.querySelector('#bb_mgr_sort');
    const sortMode = sortEl ? sortEl.value : 'created_desc';
    allEntries.sort((a, b) => {
        if (sortMode.startsWith('event_time')) return compareEntriesByEventTime(a, b, {
            direction: sortMode.endsWith('desc') ? 'desc' : 'asc', eraOrder: getSettings().eventTimeOrder,
        });
        if (sortMode.startsWith('importance')) {
            const score = e => e._pillar === 'mem' ? (e.importance ?? 0.5) : -1;
            if (a._pillar !== 'mem' && b._pillar === 'mem') return 1;
            if (b._pillar !== 'mem' && a._pillar === 'mem') return -1;
            return sortMode.endsWith('asc') ? score(a) - score(b) : score(b) - score(a);
        }
        if (sortMode.startsWith('floor')) {
            // 楼层排序：无 sourceFloor 的排最后，旧聊天记忆(-1)在正序时排倒数第二
            const aFloor = typeof a.sourceFloor === 'number' ? a.sourceFloor : -999;
            const bFloor = typeof b.sourceFloor === 'number' ? b.sourceFloor : -999;
            return sortMode.endsWith('asc') ? aFloor - bFloor : bFloor - aFloor;
        }
        const aTime = sortMode.startsWith('updated') ? (a.updatedAt || 0) : (a.createdAt || 0);
        const bTime = sortMode.startsWith('updated') ? (b.updatedAt || 0) : (b.createdAt || 0);
        return sortMode.endsWith('asc') ? aTime - bTime : bTime - aTime;
    });

    const statsEl = overlay.querySelector('.bb-mem-stats');
    if (statsEl) {
        statsEl.innerHTML = `当前匹配 <strong>${allEntries.length}</strong> 条 · 记忆总计 ${memories.length} · NPC ${npc.length} / 物品 ${items.length} / 里程碑 ${timeline.length}`;
    }

    const listEl = overlay.querySelector('#bb_mgr_list');
    if (listEl) {
        listEl.innerHTML = allEntries.length
            ? allEntries.map(e => buildEntryItemHTML(e)).join('')
            : '<div class="bb-mem-empty">暂无匹配的条目</div>';
    }

    rebindItemActions(overlay, chatId);
    overlay.dispatchEvent(new Event('bb-manager-list-rendered'));
}

// ═══ v7.5.0 归档仓库 ═══

async function renderArchiveWarehouse(overlay, chatId) {
    const panel = overlay.querySelector('#bb_warehouse_content');
    if (!panel) return;

    try {
        const [npc, items, timeline, memories, threads] = await Promise.all([
            getNpcProfiles(chatId), getItems(chatId), getTimeline(chatId), getMemories(chatId),
            getTimelineThreads(chatId),
        ]);

        // v8.8.1 加载已归档地图地点
        let archivedMapLocs = [];
        try { const { getLocations } = await import('./map-store.js'); archivedMapLocs = (await getLocations(chatId)).filter(l => l.archived); } catch {}
        const allArchived = [
            ...npc.filter(e => isArchived(e)).map(e => ({ ...e, _pillar: 'npc' })),
            ...items.filter(e => isArchived(e)).map(e => ({ ...e, _pillar: 'item' })),
            ...timeline.filter(e => isArchived(e)).map(e => ({ ...e, _pillar: 'milestone' })),
            ...memories.filter(e => isArchived(e)).map(e => ({ ...e, _pillar: 'mem' })),
            ...threads.filter(t => t.status === 'archived').map(t => ({ ...t, _pillar: 'thread', title: t.name, summary: t.summary || '' })),
            ...archivedMapLocs.map(e => ({ ...e, _pillar: 'map', title: e.name, content: e.description, name: e.name })),
        ];

        const pillarConfig = {
            npc: { icon: 'fa-user', label: 'NPC', color: '#ba68c8' },
            item: { icon: 'fa-box', label: '物品', color: '#4fc3f7' },
            milestone: { icon: 'fa-clock', label: '里程碑', color: '#ffb74d' },
            timeline: { icon: 'fa-clock', label: '里程碑', color: '#ffb74d' },
            thread: { icon: 'fa-timeline', label: '时间线', color: '#ce93d8' },
            mem: { icon: 'fa-brain', label: '记忆', color: '#81c784' },
            map: { icon: 'fa-map', label: '地图', color: '#4fc3f7' },
        };
        const tierLabels = { transient: '瞬时', stable: '稳固', core: '核心', eternal: '永恒' };

        panel.innerHTML = `
            <div style="padding:12px 18px;">
                <div style="display:flex;align-items:center;margin-bottom:12px;">
                    <h3 style="margin:0;"><i class="fa-solid fa-box-archive"></i> 归档仓库</h3>
                    <span style="flex:1;"></span>
                    <span style="font-size:0.85em;opacity:0.6;">${allArchived.length} 条归档</span>
                </div>
                <div id="bb_warehouse_list" style="max-height:calc(100vh - 200px);overflow-y:auto;">
                    ${allArchived.length ? allArchived.map(e => {
                        const pillar = normalizeManagerPillar(e._pillar);
                        const pc = pillarConfig[pillar] || pillarConfig.mem;
                        const name = e.title || e.name || e.event || '(无标题)';
                        const preview = (e.content || e.summary || e.significance || e.role || '').slice(0, 80);
                        const tier = e.memoryTier || 'transient';
                        return `
                        <div class="bb-mem-item" style="opacity:0.85;border-left:3px solid ${pc.color};margin-bottom:6px;">
                            <div style="display:flex;align-items:center;padding:8px;">
                                <div style="flex:1;min-width:0;">
                                    <span style="color:${pc.color};font-size:0.7em;margin-right:4px;"><i class="fa-solid ${pc.icon}"></i> ${pc.label}</span>
                                    <strong style="font-size:0.9em;">${escapeHtml(name)}</strong>
                                    <span style="display:inline-block;margin-left:6px;padding:1px 6px;font-size:0.7em;background:rgba(158,158,158,0.15);color:#9e9e9e;border:1px solid rgba(158,158,158,0.25);border-radius:3px;">${tierLabels[tier] || tier}</span>
                                    ${preview ? `<div style="font-size:0.8em;opacity:0.55;margin-top:3px;">${escapeHtml(preview)}</div>` : ''}
                                </div>
                                <div style="display:flex;gap:4px;flex-shrink:0;">
                                    <button class="menu_button bb-warehouse-restore" data-pillar="${escapeAttr(pillar)}" data-id="${escapeAttr(e.id)}" style="font-size:0.75em;padding:2px 8px;">
                                        <i class="fa-solid fa-undo"></i> 恢复
                                    </button>
                                    <button class="menu_button menu_button_danger bb-warehouse-delete" data-pillar="${escapeAttr(pillar)}" data-id="${escapeAttr(e.id)}" style="font-size:0.75em;padding:2px 8px;">
                                        <i class="fa-solid fa-trash"></i> 删除
                                    </button>
                                </div>
                            </div>
                        </div>`;
                    }).join('') : '<div style="text-align:center;padding:24px;opacity:0.4;font-size:0.9em;"><i class="fa-solid fa-box-open" style="font-size:2em;display:block;margin-bottom:8px;"></i>暂无归档条目</div>'}
                </div>
            </div>`;

        // 恢复按钮
        panel.querySelectorAll('.bb-warehouse-restore').forEach(btn => {
            btn.addEventListener('click', async () => {
                const id = btn.dataset.id;
                const pillar = normalizeManagerPillar(btn.dataset.pillar);
                await restoreEntry(chatId, pillar, id);
                showToast('已恢复', 'success');
                await renderArchiveWarehouse(overlay, chatId);
                await rerenderManagerList(overlay, chatId);
            });
        });

        // 删除按钮
        panel.querySelectorAll('.bb-warehouse-delete').forEach(btn => {
            btn.addEventListener('click', async () => {
                const id = btn.dataset.id;
                const pillar = normalizeManagerPillar(btn.dataset.pillar);
                if (!confirm('确定永久删除此归档条目吗？')) return;
                if (pillar === 'npc') await removeNpcProfile(chatId, id);
                else if (pillar === 'item') await removeItem(chatId, id);
                else if (pillar === 'milestone') await removeTimelineEntry(chatId, id);
                else if (pillar === 'thread') await removeTimelineThread(chatId, id);
                else await removeMemory(chatId, id);
                showToast('已删除归档条目', 'info');
                await renderArchiveWarehouse(overlay, chatId);
                await rerenderManagerList(overlay, chatId);
            });
        });
    } catch (err) {
        panel.innerHTML = `<div class="bb-mem-empty">加载失败：${escapeHtml(err.message)}</div>`;
    }
}

function showToast(msg, type = 'info') {
    try {
        const ctx = SillyTavern.getContext();
        if (typeof ctx.toastr?.[type] === 'function') {
            ctx.toastr[type](msg, '', { timeOut: 3000 });
        }
    } catch { /* ignore */ }
}
