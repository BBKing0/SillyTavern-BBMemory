import {storyPolicy} from './story-policy.js';
import {storyThemes} from './story-themes.js';
import {getStableCharacterId as storyOwner} from './slot-identity.js';
import { story } from './story-rules.js';
import { isProtected } from './protection.js';
import { getUserLocalForage, initializeUserStorage } from './user-storage.js';
/**
 * memory-store.js —— BB-Memory v5.0 数据持久化层
 *
 * 四柱架构：NPC档案 / 物品栏 / 里程碑 / 记忆条目 各自独立存储。
 * 含 v4→v5 迁移、升降格系统、跨设备备份同步。
 */

import { normalizeNpcTier, normalizeItemTier } from './entity-tiers.js';
import { normalizeRealtimeKind, normalizeSettleState } from './memory-types.js';
import { normalizeIdentityText } from './dedup-engine.js';
import { findExactEntityMatch, mergeEntityAliases, normalizeAliases } from './dedup-engine.js';
import {
    buildVectorPack,
    countEmbeddingRefs,
    importVectorPack,
    normalizeDataEmbeddingsToRefs,
    stripRuntimeEmbeddings,
    convertCollectionEmbeddingsToRefs,
} from './vector-store.js';

// ═══ 模块名与存储键 ═══
export const MODULE_NAME = 'bb_memory';

const STORAGE_KEYS = {
    npc:      'bb_npc_chat_',
    item:     'bb_item_chat_',
    milestone:'bb_milestone_chat_',
    mem:      'bb_mem_chat_',
    map:      'bb_map_chat_',           // v8.7.0 地图记忆
    timeline: 'bb_timeline_chat_',      // v9.2.0 时间线（原时间线程）
    realtime: 'bb_rt_chat_',            // v9.3.3 实时记忆（第五柱，无条件注入、不做向量）
};

// ⚠️ LEGACY_STORAGE_KEYS 仅用于迁移时的只读数据源，不会写入到这些键
// v9.1.x → v9.2.x 迁移：milestone 数据从 'bb_timeline_chat_' 读取后写入 STORAGE_KEYS.milestone
// timeline 数据从 'bb_timeline_threads_' 读取后写入 STORAGE_KEYS.timeline
const LEGACY_STORAGE_KEYS = {
    milestone: 'bb_timeline_chat_',     // v9.1.x 时间条目（只读）
    timeline: 'bb_timeline_threads_',   // v9.1.x 时间线程（只读）
};

const OLD_STORAGE_KEY = 'bb_memory_chat_';

// ═══ 默认设置 ═══
export const DEFAULT_SETTINGS = Object.freeze({
    mapNeighborDepth: 2,
    mapRootNeighborLimit: 3,
    mapBranchLimit: 2,
    mapDescriptionMaxChars: 60,
    timelineCompressionEntryThreshold: 12,
    timelineCompressionCharThreshold: 1800,
    timelineCompressionContextChars: 60000,
    timelineCompressionMaxTokens: 64000,
    timelineSummarySegmentChars: 16000,
    timelineSummaryParallel: 2,
    timelineSummarySplitRetries: 2,
    timelineSummaryTimeoutSeconds: 180,
    curationCategoryLimit: 5,
    biographyApi: "main",
    biographyUseWorldBook: false,
    biographyUsePreset: false,
    biographyUseMemory: true,
    biographyWorldBooks: [],
    biographyMaxChars: 1000,
    biographyContextChars: 20000,
    biographyMaxTokens: 2200,
    timelineCompressionApi: 'main',
    timelineSummaryTarget: 'both', // timeline | milestone | both
    timelineSummaryScope: 'all_with_milestones',
    timelineSummaryReminderExchanges: 5,
    timelineSummaryTimelineId: '',
    enabled: true,
    injectionTemplate: '<BBMemory>\n{{memories}}\n</BBMemory>',
    // 检索
    worldEnabled:false,worldMode:'immersive',worldReport:'inline',worldProtection:'choice',worldReveal:'task',
    worldChars:900,worldPace:4,clueNarrative:'fixed',
    temporarySlots:[],
    memoryDisplay:{mode:'auto',fallback:'skip',fields:[]},
    tokenBudget: 800,
    tokenBudgetMode: 'resident_unlimited', // 'resident_unlimited' | 'strict_total'
    maxResults: 10,
    minScoreThreshold: 0.05,
    // v9.5.2 仅控制 Relevant_Memories 中的永恒记忆条目，其他柱沿用原规则。
    eternalInjectionMode: 'matched', // 'matched' 相关时全文 | 'all' 全部全文 | 'priority' 逐条优先级
    eternalUnmatchedMode: 'none',    // 'summary' 未命中摘要 | 'none' 未命中不注入（matched 模式）
    eternalMatchThreshold: 0.62,     // 永恒记忆的语义相关阈值，独立于等级/重要性加分
    // v8.0.0 各柱注入上限（独立于 maxResults，后者仅控制记忆条目）
    npcInjectionMax: 8,
    itemInjectionMax: 5,
    entityDetailInjectionMaxChars: 320, // 命中人物/物品的详细说明单条字符上限
    itemResidentHitCountThreshold: 5,   // 达到该命中次数才可作为常态物品索引注入
    itemFallbackInjectionProbability: 5, // 未命中、非常态物品的稳定抽样概率（百分比）
    itemFallbackInjectionMax: 2,        // 每轮最多抽样几个未命中物品
    milestoneVectorMax: 3,
    milestoneDefaultInjectionMode: 'resident', // 'resident' | 'vector'
    itemDustyMissRounds: 30,
    cloudVectorSlotMaxKb: 2048,
    mapInjectionMax: 8,             // v8.7.0 地图地点注入上限
    mapFallbackInjectionMax: 3,     // 未命中地名时按近期/连接度兜底注入
    worldRealWorldRef: '',           // v8.7.1 全局现实原型参考
    worldRealWorldRefs: {},          // v9.4.0 按稳定角色 ID 保存的现实原型参考
    floorRecentWindow: 6,            // 近 N 轮内的记忆用完整内容
    clueBoardInjectionEnabled: true,  // 线索板是否注入给 AI
    // AI 自动生成
    autoGenEnabled: false,
    autoGenMode: 'main',           // 'main' | 'custom'
    autoGenEndpoint: '',
    autoGenApiKey: '',
    autoGenModel: '',
    autoGenMaxExchanges: 3,
    maxMemoriesPerExchange: 3,
    extractionConfirmMode: 'semi', // 'active' | 'semi' | 'auto'
    activeConfirmStyle: 'toast',   // 'popup' | 'toast' | 'silent'
    contextWindowExchanges: 3,
    extractionUpdateConfirm: true,
    autoLockEdits:true, shortReplyChars: 20, longEmptyChars: 8000,
    usageDays:30, usageDailyBudget:0, usagePrices:[], reviewReminderDays:30,
    guardOutput:0, guardOutputRatio:0,
    extractOutputLimit:0, realtimeOutputLimit:0, curationOutputLimit:0, summaryOutputLimit:0,
    apiMonitor:true, apiGuard:true, guardAbsolute:64000, guardBatch:96000,
    guardRatio:5, guardMinimum:16000, guardWindow:30, apiContextLimit:0,
    extractionRecentMemoryCount: 5,
    dailyMemoryScoreMultiplier: 0.35,
    dailyMemoryFullSimilarity: 0.95,
    batchExtractionCount: 2,         // v8.0.0 每次并行请求的 exchange 数
    sourceRollbackFloorWindow: 10,   // 更新回滚快照保留的最近楼层数
    extractedMsgDisplay: 'hidden', // 'hidden' | 'transparent' | 'visible'
    extractionStyle: 'auto',             // 'auto' | 'daily' | 'drama' | 'custom'
    extractionMessageTags: ['content', 'context', 'status'],
    customExtractionBias: '',            // 自定义风格偏置（extractionStyle=custom 时生效）
    // 自定义提示词（v7.7.1）
    customCorePrinciples: '',            // 自定义核心原则（空=使用默认）
    customExtractionDimensions: '',      // 自定义提取维度（空=使用默认）
    customPromptTemplates: {},           // v9.1.3 统一提示词模板覆盖：{ templateKey: text }
    // Embedding
    embeddingEnabled: false,
    embeddingEndpoint: '',
    embeddingApiKey: '',
    embeddingModel: 'text-embedding-3-small',
    // 语义去重
    dedupEnabled: true,
    mergeSimilarityThreshold: 0.85,
    reduceSimilarityThreshold: 0.60,
    entityDedupEnabled: true,
    entityMergeSimilarityThreshold: 0.90,
    entityMergeSummaryThreshold: 5, // NPC/物品累计合并 N 次后交给副 API 压缩
    dedupReviewSimilarityThreshold: 0.74,
    dedupKnownEntityLimit: 30,
    dedupAmbiguousAction: 'save_review', // 'save_review' | 'merge' | 'skip'
    // v9.3.3 故事时间冲突的扣分粒度：'date' 只有日期不同才扣（同一天内 12:01 vs 12:05 不扣）
    // 'exact' 旧行为（任何时间串不同都扣 0.12）| 'off' 不扣
    dedupTimeConflictScope: 'date',
    // 故事时间
    calendarDescription: '',
    eventTimeOrder: '',
    // 升降格与维护
    diversityLimitPerTag: 5,       // 同一标签最多 N 条 core
    promotionCooldownRounds: 15,   // 升格冷却轮数
    hitScorePromoteThreshold: 20,  // 模糊/稳固记忆升级所需命中计数
    hitScoreEternalThreshold: 40,  // 核心记忆升级为永恒所需命中计数
    hitScoreDemoteThreshold: 20,   // 稳固/核心记忆降级所需未命中计数
    entityTierPromoteThreshold: 20,// NPC/物品等级升级所需命中计数
    entityTierDemoteThreshold: 20, // NPC/物品等级降级所需未命中计数
    maintenanceMode: 'semi',       // 'auto' | 'semi' | 'manual'
    maintenanceMemThreshold: 20,   // 记忆维护阈值
    maintenanceNpcThreshold: 5,    // NPC 维护阈值
    maintenanceItemThreshold: 20,  // 物品维护阈值
    // v9.3.3 实时记忆（第五柱）
    // 保存影响后文因果的逻辑事实，以及独立于场景结算的每日行动轨迹。
    // 无条件注入、不参与向量检索——正是这个"绕过检索"的性质解决了长线逻辑断裂。
    realtimeScheduleEnabled: true,
    realtimeScheduleDays: 3,           // 注入最近几个故事日，较早日程仍可查看/纠错
    realtimeScheduleActionsPerDay: 30,
    realtimeScheduleActionChars: 80,
    realtimeScheduleTokenCap: 600,
    realtimeExtractCharLimit: 12000,   // 保留长回复后段的行程，0=完整原文
    correctionFuzzyEnabled: true,
    correctionRelatedEnabled: true,
    correctionPageSize: 30,
    agentMaxRounds: 8,
    agentPageSize: 20,
    agentDetailChars: 12000,
    agentHistoryMessages: 12,
    agentTimeoutSeconds: 90,
    agentMaxTokens: 3000,

    realtimeEnabled: true,
    realtimeExtractEnabled: true,
    realtimeExtractScope: 'always',    // 'always' 每层都抓 | 'first_n' 仅每个场景前 N 层
    realtimeExtractFirstN: 6,          // realtimeExtractScope='first_n' 时的层数
    realtimeMaxDetailsPerFloor: 5,     // 单层最多抓几条细节
    realtimeTransportSlots: 2,         // 每类 0=关闭，正数=当前场景槽位上限
    realtimeOutfitSlots: 2,
    realtimePresentSlots: 2,
    realtimePreferenceSlots: 2,
    realtimePositionSlots: 2,
    realtimeStateSlots: 2,
    realtimeObjectSlots: 2,
    realtimeTimeSlots: 2,
    realtimeEnvironmentSlots: 2,
    realtimeDetailSlots: 2,            // 无法归类但会造成矛盾的小细节兜底
    realtimeTtlFloors: 12,            // 条目存活多少楼层后进入待结算
    realtimeMaxEntries: 40,           // 第五柱容量上限，超出时最旧的进待结算
    realtimeSettledRetentionFloors: 5,// 已结算条目只保留最近 N 层，超出后物理删除
    realtimeSceneChangeSettle: true,   // 场景切换时结算上一场景的条目
    realtimeInjectionMax: 15,          // 注入条数硬上限
    realtimeInjectionTokenCap: 300,    // 注入 token 硬上限（不依赖全局预算，必须自带）
    realtimeInjectionDepth: 1,        // v9.5.3 上一条 AI → 实时细节 → 最新用户；数值越大越靠前
    realtimePromotionMode: 'disabled', // 仅兼容旧配置；v9.4.8 写入层强制禁止晋升
    realtimeSettleMode: 'auto',        // 'auto' 自动结算 | 'manual' 仅手动结算
    // v9.4.3 全库整理：只允许用户主动启动，所有建议进入审核窗口。
    fullCurationMode: 'duplicates',  // 'duplicates' 疑似重复 | 'all' 全部条目质量审查
    fullCurationPillars: ['mem', 'npc', 'item', 'milestone', 'timeline'],
    fullCurationBatchSize: 8,
    fullCurationParallel: 2,
    fullCurationRecallPerEntry: 5,
    fullCurationClusterThreshold: 0.65,
    fullCurationUndoDepth: 3,
    // 旧 AI 整理设置仅用于导入兼容；v9.4.3 不再自动调度，也不再显示入口。
    aiCurateEnabled: false,
    aiCurateTriggerMode: 'any',       // 'any' 任一柱达标 | 'all' 全部达标 | 'manual' 仅手动
    aiCurateMemThreshold: 10,         // 记忆柱新增多少条后触发整理
    aiCurateMilestoneThreshold: 5,
    aiCurateNpcThreshold: 5,
    aiCurateItemThreshold: 5,
    aiCurateTimelineThreshold: 3,
    aiCurateRecallPerEntry: 5,        // 每条新条目向量召回多少条同柱相关旧条目
    aiCurateClusterThreshold: 0.65,   // 聚类建边的松阈值（远低于 0.85 合并线，靠链式连通抓渐进细化）
    aiCurateMaxGroupsPerRun: 8,       // 单次整理最多处理多少组
    aiCurateAuthMerge: 'notify',      // 'auto' 静默执行 | 'notify' 执行并提醒 | 'confirm' 必须确认
    aiCurateAuthRewrite: 'notify',
    aiCurateAuthSplit: 'confirm',
    aiCurateAuthDelete: 'confirm',
    aiCurateUndoDepth: 3,             // 保留最近几次整理的撤销快照
    // 记忆体检
    healthCheckDuplicateThreshold: 0.95,   // 近似重复检测阈值
    healthCheckIsolationThreshold: 0.30,   // 语义孤立检测阈值
    healthCheckStaleDays: 7,               // 长期休眠判定天数
    healthCheckStaleHitThreshold: 3,       // 休眠命中次数阈值
    healthCheckThreadStaleDays: 30,        // 时间线长期停滞判定天数
    healthCheckClueStaleDays: 14,          // 线索板多久未更新时提醒
    // 时间线总结
    storyMode: 'legacy',
    storyBook: {permission:'inherit',memories:5,rounds:3,milestones:1,major:true,autoPerson:true,autoEvent:false},
    storyBookOverrides:{},storyViews:{},storyWorlds:{},storyTheme:storyThemes.defaults,storyThemeOverrides:{},
    storyBiographyEnabled: false,
    studioStatsEnabled: false,
    studioStatsWindow: 100,
    storyRelatedSummary: false,
    storyDepth: 3,
    storyMonths: '',
    storyReviewThreshold: 0.68,
    timelineSummaryEnabled: true,
    maxActiveTimeline: 5,              // v9.2.0 活跃时间线最大注入数
    maxActiveThreads: 5,               // 兼容旧设置键
    // 自动备份
    autoBackupEnabled: false,
    chatMetadataBackupMaxKb: 2048,
    backupTimeoutSeconds:30,
    lastBackupTimestamp: 0,
    // v8.2.3 API 预设配置
    apiProfiles: [],
    activeApiProfile: '',
    activityLog: [],             // 最近提醒/报错/关键行为，供仪表盘展示
    // v8.6.0 记忆分类
    categories: [],              // 分类名称列表
    enabledCategories: {},       // { name: true/false } 每个分类的注入开关（空=全部显示）
    // 存档槽
    currentSlotName: 'default',
    chatSlotBindings: {},          // v9.1.4 { entries: { [charId]: { [chatId]: { slotName, updatedAt } } } }
    // 系统
    schemaVersion: '5.0',
    migratedFromV4: false,
    // 统计
    messageCountSinceDecay: 0,
    // 调试
    debugLogging: false,
});

// ═══ SillyTavern 接口 ═══

function getLocalForage() {
    return getUserLocalForage();
}

function getContext() {
    return SillyTavern.getContext();
}

// ═══ 设置管理 ═══

export function getSettings() {
    const ctx = getContext();
    const { extensionSettings } = ctx;
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(DEFAULT_SETTINGS);
    }
    const s = extensionSettings[MODULE_NAME];
    // 一次性修正 v9.5.2 的默认深度；后续用户手动设置 2 不再被覆盖。
    // 缺失字段由新默认补齐，其它有效自定义深度原样保留。
    const migrateRealtimeDepth = s.realtimeDepthV953 !== true;
    if (migrateRealtimeDepth) {
        if (Number(s.realtimeInjectionDepth) === 2) s.realtimeInjectionDepth = DEFAULT_SETTINGS.realtimeInjectionDepth;
        s.realtimeDepthV953 = true;
    }
    // 只升级旧默认输出预算，保留用户自定义值；旧目标事件数字段停止使用。
    if (!s.jointSummaryV949) {
        if (s.timelineCompressionMaxTokens === 3000) s.timelineCompressionMaxTokens = 64000;
        delete s.timelineCompressionTargetEntries;
        s.jointSummaryV949 = true;
    }
    const hadMilestoneVectorMax = Object.prototype.hasOwnProperty.call(s, 'milestoneVectorMax');
    const hadMaxActiveTimeline = Object.prototype.hasOwnProperty.call(s, 'maxActiveTimeline');
    // 合并新默认值
    for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
        if (!(key in s)) s[key] = typeof val === 'object' ? structuredClone(val) : val;
    }
    if (!hadMilestoneVectorMax && s.timelineEndedMax !== undefined) {
        const oldMax = Number(s.timelineEndedMax);
        if (Number.isFinite(oldMax)) s.milestoneVectorMax = oldMax;
    }
    if (!hadMaxActiveTimeline && s.maxActiveThreads !== undefined) {
        const oldMax = Number(s.maxActiveThreads);
        if (Number.isFinite(oldMax)) s.maxActiveTimeline = oldMax;
    }
    normalizeInjectionSettings(s);
    if (migrateRealtimeDepth && typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    return s;
}

export function storyIdentity(chatId,settings=getSettings()){
    const owner=storyOwner(),binding=(settings.chatSlotBindings?.entries||settings.chatSlotBindings)?.[owner]?.[chatId];
    const slot=String(binding?.slotName||binding||'default');
    const key=JSON.stringify([owner,String(chatId),slot]),role=JSON.stringify([owner]);
    const world=settings.storyWorlds?.[role]||'',global='global';
    const keys=[key,role,...(world?['world/'+world]:[]),global];
    const pick=(dict,defaultValue)=>keys.map(k=>dict?.[k]).find(Boolean)||defaultValue;
    const book={...DEFAULT_SETTINGS.storyBook,...pick(settings.storyBookOverrides,settings.storyBook)};
    if(book.permission==='inherit')book.permission=settings.storyMode==='legacy'?'legacy':'manual';
    return {key,owner,role,world,slot,book,theme:storyThemes.clean(pick(settings.storyThemeOverrides,settings.storyTheme)),
        view:owner?settings.storyViews?.[key]||{}:{}};
}
export function scopeForInjection(chatId,data,settings,query){
    const storyView=Object.keys(settings.storyViews||{}).length?storyIdentity(chatId,settings).view:{};
    return storyPolicy.scope(data,{...settings,storyView},query).data;
}

export function updateSettings(patch) {
    const s = getSettings();
    Object.assign(s, patch);
    normalizeInjectionSettings(s);
    const ctx = getContext();
    if (typeof ctx.saveSettingsDebounced === 'function') ctx.saveSettingsDebounced();
    return s;
}

// ═══ 工具函数 ═══

function generateId() {
    return 'bb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function normalizeHitScore(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(-999, Math.min(999, Math.trunc(n)));
}

function defaultActiveTier(value) {
    return value || 'stable';
}

function normalizeEternalInjectionPriority(value) {
    return ['always', 'summary', 'matched'].includes(value) ? value : 'matched';
}

function normalizeInjectionSettings(settings) {
    if (!['matched', 'all', 'priority'].includes(settings.eternalInjectionMode)) settings.eternalInjectionMode = DEFAULT_SETTINGS.eternalInjectionMode;
    if (!['summary', 'none'].includes(settings.eternalUnmatchedMode)) settings.eternalUnmatchedMode = DEFAULT_SETTINGS.eternalUnmatchedMode;
    const thresholdInput = settings.eternalMatchThreshold;
    const threshold = thresholdInput == null || (typeof thresholdInput === 'string' && !thresholdInput.trim()) ? NaN : Number(thresholdInput);
    settings.eternalMatchThreshold = Number.isFinite(threshold) ? Math.max(0, Math.min(1, threshold)) : DEFAULT_SETTINGS.eternalMatchThreshold;
    const depthInput = settings.realtimeInjectionDepth;
    const depth = depthInput == null || (typeof depthInput === 'string' && !depthInput.trim()) ? NaN : Number(depthInput);
    settings.realtimeInjectionDepth = Number.isFinite(depth) ? Math.max(1, Math.min(100, Math.trunc(depth))) : DEFAULT_SETTINGS.realtimeInjectionDepth;
}

function normalizeCollectionType(type) {
    if (type === 'timeline_entry') return 'milestone';
    if (type === 'thread' || type === 'threads' || type === 'timelineThreads' || type === 'timeThreads') return 'timeline';
    // v9.3.3 实时记忆（第五柱）
    if (type === 'rt' || type === 'realtimeMemories' || type === 'realtime_memory') return 'realtime';
    return type;
}

function storageKey(type, chatId) {
    const normalized = normalizeCollectionType(type);
    return STORAGE_KEYS[normalized] + chatId;
}

function legacyStorageKey(type, chatId) {
    const normalized = normalizeCollectionType(type);
    return LEGACY_STORAGE_KEYS[normalized] ? LEGACY_STORAGE_KEYS[normalized] + chatId : '';
}

function normalizeMilestoneEntry(entry = {}) {
    if (!entry || typeof entry !== 'object') return entry;
    return {
        ...entry,
        timelineId: typeof entry.timelineId === 'string' ? entry.timelineId : '',
        injectionMode: entry.injectionMode === 'vector' ? 'vector' : 'resident',
    };
}

/** v9.5.1 现实总结时间只作维护元数据；旧数据不得借用 createdAt/updatedAt。 */
function normalizeTimelineSummaryTime(value) {
    const timestamp = Number(value);
    return Number.isFinite(timestamp) && timestamp > 0 ? Math.trunc(timestamp) : null;
}

function normalizeTimelineEntry(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    entry.lastSummarizedAt = normalizeTimelineSummaryTime(entry.lastSummarizedAt);
    return entry;
}

function looksLikeLegacyMilestoneList(data) {
    if (!Array.isArray(data) || !data.length) return false;
    return data.some(entry =>
        entry && typeof entry === 'object'
        && (entry.event || entry.storyTime || entry.impact)
        && !entry.name
        && !Array.isArray(entry.entries)
    );
}

// ═══════════════════════════════════════════════════════════
//  通用存取
// ═══════════════════════════════════════════════════════════

async function loadCollection(type, chatId) {
    if (!chatId) return [];
    const normalized = normalizeCollectionType(type);
    const lf = getLocalForage();
    const data = await lf.getItem(storageKey(normalized, chatId));
    if (normalized === 'timeline' && looksLikeLegacyMilestoneList(data)) {
        const milestoneKey = storageKey('milestone', chatId);
        const existingMilestones = await lf.getItem(milestoneKey);
        if (!Array.isArray(existingMilestones) || !existingMilestones.length) {
            await lf.setItem(milestoneKey, data.map(normalizeMilestoneEntry));
        }
        const legacyTimeline = await lf.getItem(legacyStorageKey('timeline', chatId));
        const migratedTimeline = Array.isArray(legacyTimeline) ? legacyTimeline : [];
        await lf.setItem(storageKey('timeline', chatId), migratedTimeline);
        return migratedTimeline;
    }
    if (Array.isArray(data)) {
        const loaded = normalized === 'milestone' ? data.map(normalizeMilestoneEntry) : data;
        if (loaded.some(entry => Array.isArray(entry?.embedding) && entry.embedding.length)) {
            const migrated = await convertCollectionEmbeddingsToRefs(chatId, loaded);
            await lf.setItem(storageKey(normalized, chatId), stripRuntimeEmbeddings(migrated));
            return stripRuntimeEmbeddings(migrated);
        }
        return loaded;
    }

    const legacyKey = legacyStorageKey(normalized, chatId);
    if (legacyKey) {
        const legacyData = await lf.getItem(legacyKey);
        if (Array.isArray(legacyData) && legacyData.length) {
            if (normalized === 'milestone' && !looksLikeLegacyMilestoneList(legacyData)) return [];
            const migrated = normalized === 'milestone'
                ? legacyData.map(normalizeMilestoneEntry)
                : legacyData;
            await convertCollectionEmbeddingsToRefs(chatId, migrated);
            await lf.setItem(storageKey(normalized, chatId), stripRuntimeEmbeddings(migrated));
            if (normalized === 'milestone') {
                const legacyTimeline = await lf.getItem(legacyStorageKey('timeline', chatId));
                await lf.setItem(storageKey('timeline', chatId), Array.isArray(legacyTimeline) ? legacyTimeline : []);
            }
            return stripRuntimeEmbeddings(migrated);
        }
    }
    return [];
}

async function saveCollection(type, chatId, data) {
    const lf = getLocalForage();
    const normalized = normalizeCollectionType(type);
    let normalizedData = normalized === 'milestone' && Array.isArray(data)
        ? data.map(normalizeMilestoneEntry)
        : data;
    if (Array.isArray(normalizedData)) {
        normalizedData = await convertCollectionEmbeddingsToRefs(chatId, normalizedData);
        normalizedData = stripRuntimeEmbeddings(normalizedData);
    }
    await lf.setItem(storageKey(normalized, chatId), normalizedData);
}

const SOURCE_ROLLBACK_KEY = '_bbmemSourceRollback';
// 同一聊天可能在一次 DOM 变更中同时删除多个楼层。每次清理都要经历
// “读取整柱 → 修改 → 写回整柱”，若并发执行，后写入的旧快照会复活先前已删条目。
// 因此来源删除必须按 chatId 串行化；不同聊天仍可并行。
const sourceDeleteQueues = new Map();

function deepClonePlain(value) {
    if (!value || typeof value !== 'object') return value;
    try {
        return JSON.parse(JSON.stringify(value));
    } catch {
        return { ...value };
    }
}

function cloneForSourceRollback(entry) {
    const copy = deepClonePlain(entry);
    if (!copy || typeof copy !== 'object') return null;
    delete copy.embedding;
    delete copy[SOURCE_ROLLBACK_KEY];
    return copy;
}

function getSourceRollbackFloorWindow() {
    const value = Number(getSettings().sourceRollbackFloorWindow);
    if (!Number.isFinite(value)) return 10;
    return Math.max(0, Math.min(200, Math.floor(value)));
}

function normalizeSourceFloor(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stripUpdateSourceAttribution(patch) {
    const next = { ...patch };
    delete next.source;
    delete next.sourceExchange;
    delete next.sourceFloor;
    delete next.creationFloor;
    delete next.sourceMessageHash;
    delete next.sourceChatId;
    return next;
}

function pruneStaleSourceRollback(entry, currentFloor) {
    const rollback = entry?.[SOURCE_ROLLBACK_KEY];
    const rollbackFloor = normalizeSourceFloor(rollback?.sourceFloor);
    if (!rollback || rollbackFloor === null || currentFloor === null) return;
    const windowFloors = getSourceRollbackFloorWindow();
    if (rollbackFloor > currentFloor - windowFloors) return;

    const previous = rollback.previous || {};
    if (entry.sourceExchange === rollback.exchange) {
        entry.source = previous.source || entry.source;
        entry.sourceExchange = previous.sourceExchange || '';
        entry.sourceFloor = normalizeSourceFloor(previous.sourceFloor) ?? -1;
        entry.creationFloor = normalizeSourceFloor(previous.creationFloor) ?? entry.creationFloor;
        entry.sourceMessageHash = previous.sourceMessageHash || '';
        entry.sourceChatId = previous.sourceChatId || entry.sourceChatId || '';
    }
    delete entry[SOURCE_ROLLBACK_KEY];
}

function attachSourceRollback(entry, patch) {
    const exchange = patch?.sourceExchange;
    if (!entry || !exchange) return patch;
    const currentFloor = normalizeSourceFloor(patch.sourceFloor);
    pruneStaleSourceRollback(entry, currentFloor);
    if (getSourceRollbackFloorWindow() <= 0) return stripUpdateSourceAttribution(patch);
    if (entry[SOURCE_ROLLBACK_KEY]?.exchange === exchange) return patch;
    return {
        ...patch,
        [SOURCE_ROLLBACK_KEY]: {
            exchange,
            sourceFloor: currentFloor,
            createdAt: Date.now(),
            previous: cloneForSourceRollback(entry),
        },
    };
}

function restoreSourceRollback(current, rollback) {
    const previous = deepClonePlain(rollback?.previous);
    if (!previous || typeof previous !== 'object') return null;
    previous.id = previous.id || current.id;
    if (current.embeddingRef && !previous.embeddingRef) previous.embeddingRef = current.embeddingRef;
    delete previous[SOURCE_ROLLBACK_KEY];
    return previous;
}

function normalizeSourceCriteria(exchangeHash, options = {}) {
    const rawFloor = options.sourceFloor ?? options.floor;
    return {
        exchangeHash: exchangeHash || '',
        sourceFloor: normalizeSourceFloor(rawFloor),
        sourceMessageHash: options.sourceMessageHash || '',
        sourceChatId: options.sourceChatId || '',
    };
}

function sourceChatMatches(entry, criteria) {
    if (!criteria?.sourceChatId || !entry?.sourceChatId) return true;
    return String(entry.sourceChatId) === String(criteria.sourceChatId);
}

function entryMatchesSourceCriteria(entry, criteria) {
    if (!entry || !criteria) return false;
    if (!sourceChatMatches(entry, criteria)) return false;
    if (criteria.exchangeHash && entry.sourceExchange === criteria.exchangeHash) return true;
    if (criteria.sourceMessageHash && entry.sourceMessageHash === criteria.sourceMessageHash) return true;
    if (criteria.sourceFloor !== null) {
        if (normalizeSourceFloor(entry.sourceFloor) === criteria.sourceFloor) return true;
        if (normalizeSourceFloor(entry.creationFloor) === criteria.sourceFloor) return true;
    }
    return false;
}

function rollbackMatchesSourceCriteria(entry, criteria) {
    const rollback = entry?.[SOURCE_ROLLBACK_KEY];
    if (!rollback || !criteria) return false;
    if (!sourceChatMatches(entry, criteria)) return false;
    if (criteria.exchangeHash && rollback.exchange === criteria.exchangeHash) return true;
    if (criteria.sourceFloor !== null && normalizeSourceFloor(rollback.sourceFloor) === criteria.sourceFloor) return true;
    return false;
}

function rollbackCollectionBySource(entries, criteria) {
    let removed = 0;
    let restored = 0;
    let changed = false;
    const next = [];

    for (const entry of entries) {
        if(isProtected(entry)){next.push(entry);continue;}
        const rollback = entry?.[SOURCE_ROLLBACK_KEY];
        if (rollbackMatchesSourceCriteria(entry, criteria)) {
            const restoredEntry = restoreSourceRollback(entry, rollback);
            if (restoredEntry) {
                next.push(restoredEntry);
                restored++;
                changed = true;
                continue;
            }
        }
        if (entryMatchesSourceCriteria(entry, criteria)) {
            removed++;
            changed = true;
            continue;
        }
        next.push(entry);
    }

    return { entries: next, removed, restored, changed };
}

function filterCollectionBySource(entries, criteria) {
    return entries.filter(entry => entryMatchesSourceCriteria(entry, criteria) || rollbackMatchesSourceCriteria(entry, criteria));
}

// ═══ v7.8.0 按聊天存储的日历描述 ═══

const CALENDAR_KEY = 'bb_calendar_chat_';

/**
 * 获取当前聊天的日历描述（per-chat，跟随角色切换）
 */
export function getCalendarDescription(chatId) {
    if (!chatId) return '';
    const lf = getLocalForage();
    // 异步读，但为兼容同步调用者返回 Promise
    return lf.getItem(CALENDAR_KEY + chatId).then(v => (typeof v === 'string') ? v : '');
}

/**
 * 设置当前聊天的日历描述
 */
export async function setCalendarDescription(chatId, value) {
    if (!chatId) return;
    const lf = getLocalForage();
    if (value && value.trim()) {
        await lf.setItem(CALENDAR_KEY + chatId, value.trim());
    } else {
        await lf.removeItem(CALENDAR_KEY + chatId);
    }
}

// ═══════════════════════════════════════════════════════════
//  NPC 档案 CRUD
// ═══════════════════════════════════════════════════════════

export async function getNpcProfiles(chatId) {
    return loadCollection('npc', chatId);
}

export async function addNpcProfile(chatId, data, stage) {
    const profiles = stage?.data.npc ?? await getNpcProfiles(chatId);
    const now = Date.now();
    const entry = {
        ...storyPolicy.fields(data),
        id: generateId(),
        name: data.name || '',
        aliases: normalizeAliases(data.aliases),
        role: data.role || '',
        storyTime: data.storyTime || '',
        personality: data.personality || '',
        biography: String(data.biography || ''),
        appearance: data.appearance || '',
        status: data.status || '',
        location: data.location || '',
        relationships: Array.isArray(data.relationships) ? data.relationships : [],
        notes: Array.isArray(data.notes) ? data.notes : [],
        indexCard: data.indexCard || '',
        embedding: data.embedding ?? null,
        npcTier: normalizeNpcTier(data.npcTier) || 'minor',
        category: data.category || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        hitCount: data.hitCount || 0,
        hitScore: normalizeHitScore(data.hitScore),
        memoryTier: defaultActiveTier(data.memoryTier),
        missStreak: Math.max(0, Number(data.missStreak) || 0),
        archived: data.archived || false,
        createdAt: now,
        updatedAt: now,
        lastHitAt: null,
        source: data.source || 'manual',
        sourceExchange: data.sourceExchange || '',
        sourceFloor: typeof data.sourceFloor === 'number' ? data.sourceFloor : -1,
        creationFloor: typeof data.creationFloor === 'number' ? data.creationFloor : (typeof data.sourceFloor === 'number' ? data.sourceFloor : -1),
        sourceMessageHash: data.sourceMessageHash || '',
        sourceChatId: data.sourceChatId || '',
        dedupReview: data.dedupReview || null,
        mergeCount: Math.max(0, Number(data.mergeCount) || 0),
        mergeSummaryCount: Math.max(0, Number(data.mergeSummaryCount) || 0),
    };
    profiles.push(entry);
    if(stage)return entry;
    await saveCollection('npc', chatId, profiles);
    scheduleAutoBackup(chatId);
    return entry;
}

/**
 * 添加或更新 NPC 档案（按 name 匹配合并）
 */
export async function upsertNpcProfile(chatId, data) {
    const profiles = await getNpcProfiles(chatId);
    const existing = findExactEntityMatch('npc', data, profiles);
    if (existing) {
        return updateNpcProfile(chatId, existing.id, {
            ...data,
            name: existing.name || data.name,
            aliases: mergeEntityAliases(existing, data),
        });
    }
    return addNpcProfile(chatId, data);
}

export async function updateNpcProfile(chatId, id, patch) {
    const profiles = await getNpcProfiles(chatId);
    const entry = profiles.find(p => p.id === id);
    if (!entry) return null;
    patch = attachSourceRollback(entry, patch);
    const normalizedNpcTier = Object.prototype.hasOwnProperty.call(patch, 'npcTier')
        ? normalizeNpcTier(patch.npcTier)
        : '';
    const { id: _id, createdAt: _ca, npcTier: _npcTier, ...safe } = patch;
    Object.assign(entry, safe);
    entry.updatedAt = Date.now();
    if (normalizedNpcTier) entry.npcTier = normalizedNpcTier;
    await saveCollection('npc', chatId, profiles);
    scheduleAutoBackup(chatId);
    return entry;
}

export async function removeNpcProfile(chatId, id) {
    const profiles = await getNpcProfiles(chatId);
    const filtered = profiles.filter(p => p.id !== id);
    if (filtered.length < profiles.length) {
        await saveCollection('npc', chatId, filtered);
        scheduleAutoBackup(chatId);
        return true;
    }
    return false;
}

// ═══════════════════════════════════════════════════════════
//  物品栏 CRUD
// ═══════════════════════════════════════════════════════════

export async function getItems(chatId) {
    return loadCollection('item', chatId);
}

export async function addItem(chatId, data, stage) {
    const items = stage?.data.items ?? await getItems(chatId);
    const now = Date.now();
    const entry = {
        ...storyPolicy.fields(data),
        id: generateId(),
        name: data.name || '',
        aliases: normalizeAliases(data.aliases),
        owner: data.owner || '',
        storyTime: data.storyTime || '',
        location: data.location || '',       // v8.7.0 物品所在地点
        status: data.status || 'held',       // held | used | lost | destroyed
        quantity: Number.isFinite(Number(data.quantity)) ? Math.max(0, Number(data.quantity)) : 1,
        significance: data.significance || '',
        embedding: data.embedding ?? null,
        keepPermanent: data.keepPermanent || false,
        itemTier: normalizeItemTier(data.itemTier) || 'consumable',
        category: data.category || null,
        tags: Array.isArray(data.tags) ? data.tags : [],
        hitCount: data.hitCount || 0,
        hitScore: normalizeHitScore(data.hitScore),
        memoryTier: defaultActiveTier(data.memoryTier),
        archived: data.archived || false,
        createdAt: now,
        updatedAt: now,
        lastHitAt: null,
        source: data.source || 'manual',
        sourceExchange: data.sourceExchange || '',
        sourceFloor: typeof data.sourceFloor === 'number' ? data.sourceFloor : -1,
        creationFloor: typeof data.creationFloor === 'number' ? data.creationFloor : (typeof data.sourceFloor === 'number' ? data.sourceFloor : -1),
        sourceMessageHash: data.sourceMessageHash || '',
        sourceChatId: data.sourceChatId || '',
        dedupReview: data.dedupReview || null,
        mergeCount: Math.max(0, Number(data.mergeCount) || 0),
        mergeSummaryCount: Math.max(0, Number(data.mergeSummaryCount) || 0),
    };
    items.push(entry);
    if(stage)return entry;
    await saveCollection('item', chatId, items);
    scheduleAutoBackup(chatId);
    return entry;
}

/**
 * 添加或更新物品（按 name 匹配合并）
 */
export async function upsertItem(chatId, data) {
    const items = await getItems(chatId);
    const existing = findExactEntityMatch('item', data, items);
    if (existing) {
        return updateItem(chatId, existing.id, {
            ...data,
            name: existing.name || data.name,
            aliases: mergeEntityAliases(existing, data),
        });
    }
    return addItem(chatId, data);
}

export async function updateItem(chatId, id, patch) {
    const items = await getItems(chatId);
    const entry = items.find(i => i.id === id);
    if (!entry) return null;
    patch = attachSourceRollback(entry, patch);
    const normalizedItemTier = Object.prototype.hasOwnProperty.call(patch, 'itemTier')
        ? normalizeItemTier(patch.itemTier)
        : '';
    const { id: _id, createdAt: _ca, itemTier: _itemTier, ...safe } = patch;
    Object.assign(entry, safe);
    entry.updatedAt = Date.now();
    if (normalizedItemTier) entry.itemTier = normalizedItemTier;
    await saveCollection('item', chatId, items);
    scheduleAutoBackup(chatId);
    return entry;
}

export async function removeItem(chatId, id) {
    const items = await getItems(chatId);
    const filtered = items.filter(i => i.id !== id);
    if (filtered.length < items.length) {
        await saveCollection('item', chatId, filtered);
        scheduleAutoBackup(chatId);
        return true;
    }
    return false;
}

// ═══════════════════════════════════════════════════════════
//  里程碑 CRUD
// ═══════════════════════════════════════════════════════════

export async function getMilestones(chatId) {
    return loadCollection('milestone', chatId);
}

export async function addMilestone(chatId, data, stage) {
    const milestones = stage?.data.milestones ?? await getMilestones(chatId);
    const now = Date.now();
    const settings = getSettings();
    const entry = {
        ...storyPolicy.fields(data),
        id: generateId(),
        storyTime: data.storyTime || '',
        storyTimeSort: data.storyTimeSort ?? null,
        timelineId: typeof data.timelineId === 'string' ? data.timelineId : '',
        event: data.event || '',
        summary: data.summary || '',
        participants: Array.isArray(data.participants) ? data.participants : [],
        location: data.location || '',
        isActive: data.isActive !== undefined ? data.isActive : true,
        status: data.status || 'ongoing',   // ongoing | ended | foreshadow
        category: data.category || null,
        impact: data.impact || '',
        tags: Array.isArray(data.tags) ? data.tags : [],
        hitCount: data.hitCount || 0,
        hitScore: normalizeHitScore(data.hitScore),
        memoryTier: defaultActiveTier(data.memoryTier),
        injectionMode: data.injectionMode === 'vector' ? 'vector' : (settings.milestoneDefaultInjectionMode === 'vector' ? 'vector' : 'resident'),
        archived: data.archived || false,
        relatedEventIds: Array.isArray(data.relatedEventIds) ? data.relatedEventIds : [],
        subEntries: Array.isArray(data.subEntries) ? data.subEntries : [],  // v8.0.0 子条目
        embedding: data.embedding ?? null,
        createdAt: now,
        updatedAt: now,
        lastHitAt: null,
        source: data.source || 'manual',
        sourceExchange: data.sourceExchange || '',
        sourceFloor: typeof data.sourceFloor === 'number' ? data.sourceFloor : -1,
        creationFloor: typeof data.creationFloor === 'number' ? data.creationFloor : (typeof data.sourceFloor === 'number' ? data.sourceFloor : -1),
        sourceMessageHash: data.sourceMessageHash || '',
        sourceChatId: data.sourceChatId || '',
        dedupReview: data.dedupReview || null,
    };
    milestones.push(entry);
    // 按 storyTimeSort 排序
    milestones.sort((a, b) => (a.storyTimeSort ?? 0) - (b.storyTimeSort ?? 0));
    if(stage)return entry;
    await saveCollection('milestone', chatId, milestones);
    scheduleAutoBackup(chatId);
    return entry;
}

/**
 * 更新或合并里程碑（按 event 摘要 + isActive 去重）
 */
export async function upsertMilestone(chatId, data) {
    const milestones = await getMilestones(chatId);
    // 查找同名进行中里程碑
    const existing = milestones.find(t =>
        t.isActive && t.event.toLowerCase() === (data.event || '').toLowerCase()
    );
    if (existing) {
        const patch = { ...data };
        if (data.summary) {
            patch.summary = existing.summary + ' → ' + data.summary;
        }
        patch.updatedAt = Date.now();
        return updateMilestone(chatId, existing.id, patch);
    }
    return addMilestone(chatId, data);
}

export async function updateMilestone(chatId, id, patch) {
    const milestones = await getMilestones(chatId);
    const entry = milestones.find(t => t.id === id);
    if (!entry) return null;
    patch = attachSourceRollback(entry, patch);
    const { id: _id, createdAt: _ca, ...safe } = patch;
    Object.assign(entry, safe);
    entry.injectionMode = entry.injectionMode === 'vector' ? 'vector' : 'resident';
    entry.timelineId = typeof entry.timelineId === 'string' ? entry.timelineId : '';
    entry.updatedAt = Date.now();
    if (typeof patch.isActive === 'boolean' && !patch.isActive) {
        entry.isActive = false;
        entry.status = 'ended';
    }
    await saveCollection('milestone', chatId, milestones);
    scheduleAutoBackup(chatId);
    return entry;
}

export async function removeMilestone(chatId, id) {
    const milestones = await getMilestones(chatId);
    const filtered = milestones.filter(t => t.id !== id);
    if (filtered.length < milestones.length) {
        await saveCollection('milestone', chatId, filtered);
        scheduleAutoBackup(chatId);
        return true;
    }
    return false;
}

// v9.2.0 兼容旧时间条目调用名。新代码请使用 Milestone 命名。
export const getTimelineEntries = getMilestones;
export const addTimelineEntry = addMilestone;
export const upsertTimelineEntry = upsertMilestone;
export const updateTimelineEntry = updateMilestone;
export const removeTimelineEntry = removeMilestone;

// ═══════════════════════════════════════════════════════════
//  v9.2.0 时间线系统（原时间线程）
// ═══════════════════════════════════════════════════════════

/**
 * 获取所有时间线
 */
export async function getTimeline(chatId) {
    return (await loadCollection('timeline', chatId)).map(normalizeTimelineEntry);
}

/**
 * 保存时间线（全量替换）
 */
export async function saveTimeline(chatId, timeline) {
    await saveCollection('timeline', chatId, timeline.map(normalizeTimelineEntry));
    scheduleAutoBackup(chatId);
}

/**
 * 更新或新增一条时间线
 * @param {string} chatId
 * @param {object} threadData - { id?, name, type, status, priority, parentThreadId, entries, embedding }
 */
export async function upsertTimeline(chatId, threadData, stage) {
    const timeline = stage?.data.timeline ?? await getTimeline(chatId);
    const now = Date.now();

    if (threadData.id) {
        const existing = timeline.find(t => t.id === threadData.id);
        if (existing) {
            story.validateLine({...existing,...threadData});
            if((threadData.storyKind??existing.storyKind)==='world'&&timeline.some(t=>t!==existing&&t.storyKind==='world'&&!isArchived(t))&&!isArchived({...existing,...threadData}))throw Error('世界主线已存在');
            threadData = attachSourceRollback(existing, threadData);
            const { id: _id, createdAt: _ca, ...safe } = threadData;
            if (safe.lastSummarizedAt !== undefined) safe.lastSummarizedAt = normalizeTimelineSummaryTime(safe.lastSummarizedAt);
            Object.assign(existing, safe);
            existing.updatedAt = now;
            if(!stage)await saveTimeline(chatId, timeline);
            return existing;
        }
    }

    const thread = {
        ...storyPolicy.fields(threadData),
        id: threadData.id || generateId(),
        name: threadData.name || '',
        type: threadData.type || 'plot',        // plot | emotional | side | world
        status: threadData.status || 'ongoing',  // ongoing | paused | ended | archived | resident
        priority: threadData.priority || 'medium', // high | medium | low
        parentThreadId: threadData.parentThreadId || null,
        ...(threadData.storyKind?{storyKind:threadData.storyKind,storyParticipants:structuredClone(threadData.storyParticipants||[]),
            injectionPolicy:threadData.injectionPolicy||'summary'}:{}),
        summary: threadData.summary || '',        // v7.3.0 时间线一句话总结
        lastSummarizedAt: normalizeTimelineSummaryTime(threadData.lastSummarizedAt), // v9.5.1 用户采纳总结时记录
        tags: normalizeTags(threadData.tags || []), // v9.5.1 保留新建/合并时间线的已有标签
        entries: Array.isArray(threadData.entries) ? threadData.entries : [],
        embedding: threadData.embedding || null,
        createdAt: now,
        updatedAt: now,
        source: threadData.source || 'manual',
        sourceExchange: threadData.sourceExchange || '',
        sourceFloor: typeof threadData.sourceFloor === 'number' ? threadData.sourceFloor : -1,
        creationFloor: typeof threadData.creationFloor === 'number' ? threadData.creationFloor : (typeof threadData.sourceFloor === 'number' ? threadData.sourceFloor : -1),
        sourceMessageHash: threadData.sourceMessageHash || '',
        sourceChatId: threadData.sourceChatId || '',
    };
    story.validateLine(thread);
    if(thread.storyKind==='world'&&!isArchived(thread)&&timeline.some(t=>t.storyKind==='world'&&!isArchived(t)))throw Error('世界主线已存在');
    timeline.push(thread);
    if(stage)return thread;
    await saveTimeline(chatId, timeline);
    return thread;
}

/**
 * 删除一条时间线
 */
export async function removeTimeline(chatId, timelineId) {
    const timeline = await getTimeline(chatId);
    const filtered = timeline.filter(t => t.id !== timelineId);
    if (filtered.length < timeline.length) {
        await saveTimeline(chatId, filtered);
        return true;
    }
    return false;
}

// 兼容旧调用名。新代码请使用 Timeline 命名。
export const getStoryThreads = getTimeline;
export const saveStoryThreads = saveTimeline;
export const upsertStoryThread = upsertTimeline;
export const removeStoryThread = removeTimeline;
export const getTimelineThreads = getTimeline;
export const saveTimelineThreads = saveTimeline;
export const upsertTimelineThread = upsertTimeline;
export const removeTimelineThread = removeTimeline;

// ═══════════════════════════════════════════════════════════
//  记忆条目 CRUD
// ═══════════════════════════════════════════════════════════

export async function getMemories(chatId) {
    return loadCollection('mem', chatId);
}

export async function addMemory(chatId, data, stage) {
    const memories = stage?.data.memories ?? await getMemories(chatId);
    const now = Date.now();
    const entry = {
        ...storyPolicy.fields(data),
        id: generateId(),
        title: data.title || '',
        type: data.type || 'event',           // event | emotion | habit | fact
        summary: data.summary || '',
        storyTime: data.storyTime || '',
        storyTimeSort: data.storyTimeSort ?? null,
        content: (data.content || '').trim(),
        verbatim: data.verbatim || '',
        subject: data.subject || '',
        target: data.target || '',
        importance: typeof data.importance === 'number' ? Math.max(0, Math.min(1, data.importance)) : 0.5,
        emotionalWeight: typeof data.emotionalWeight === 'number' ? Math.max(0, Math.min(1, data.emotionalWeight)) : 0.0,
        tags: Array.isArray(data.tags) ? data.tags : [],
        embedding: data.embedding ?? null,
        hiddenNotes: Array.isArray(data.hiddenNotes) ? data.hiddenNotes : [],
        truthStatus: data.truthStatus || 'true',
        hitCount: data.hitCount || 0,
        hitScore: normalizeHitScore(data.hitScore),
        memoryTier: defaultActiveTier(data.memoryTier),
        eternalInjectionPriority: normalizeEternalInjectionPriority(data.eternalInjectionPriority),
        category: data.category || null,
        archived: data.archived || false,
        relatedMemoryIds: Array.isArray(data.relatedMemoryIds) ? data.relatedMemoryIds : [],
        isTimelineSummary: data.isTimelineSummary || false,
        timelineGroupKey: data.timelineGroupKey || '',
        createdAt: now,
        updatedAt: now,
        lastHitAt: null,
        lastPromotedAt: null,                 // 上次升格时间戳（冷却用）
        source: data.source || 'manual',
        sourceMessageIds: Array.isArray(data.sourceMessageIds) ? data.sourceMessageIds : [],
        sourceExchange: data.sourceExchange || '',
        sourceFloor: typeof data.sourceFloor === 'number' ? data.sourceFloor : -1,
        creationFloor: typeof data.creationFloor === 'number' ? data.creationFloor : (typeof data.sourceFloor === 'number' ? data.sourceFloor : -1),
        sourceMessageHash: data.sourceMessageHash || '',
        sourceChatId: data.sourceChatId || '',
        dedupReview: data.dedupReview || null,
    };
    memories.push(entry);
    if(stage)return entry;
    await saveCollection('mem', chatId, memories);
    scheduleAutoBackup(chatId);
    return entry;
}

export async function updateMemory(chatId, id, patch) {
    const memories = await getMemories(chatId);
    const entry = memories.find(m => m.id === id);
    if (!entry) return null;
    patch = attachSourceRollback(entry, patch);
    const { id: _id, createdAt: _ca, ...safe } = patch;
    Object.assign(entry, safe);
    entry.eternalInjectionPriority = normalizeEternalInjectionPriority(entry.eternalInjectionPriority);
    entry.updatedAt = Date.now();
    if (patch.importance !== undefined) {
        entry.importance = Math.max(0, Math.min(1, patch.importance));
    }
    await saveCollection('mem', chatId, memories);
    scheduleAutoBackup(chatId);
    return entry;
}

export async function removeMemory(chatId, id) {
    const memories = await getMemories(chatId);
    const filtered = memories.filter(m => m.id !== id);
    if (filtered.length < memories.length) {
        await saveCollection('mem', chatId, filtered);
        scheduleAutoBackup(chatId);
        return true;
    }
    return false;
}

// ═══════════════════════════════════════════════════════════
//  v9.3.3 实时记忆 CRUD（第五柱）
// ═══════════════════════════════════════════════════════════

/**
 * 实时记忆刻意不带 embedding / hitScore / memoryTier：
 * 它无条件注入、不参与向量检索、不参与升降格，靠 TTL + 场景切换 + 容量结算退场。
 */
export function normalizeRealtimeEntry(data = {}, options = {}) {
    const now = options.now || Date.now();
    const floor = typeof data.createdFloor === 'number' ? data.createdFloor
        : (typeof data.sourceFloor === 'number' ? data.sourceFloor : -1);
    return {
        ...storyPolicy.fields(data),
        id: data.id || generateId(),
        ...(data.manualLock ? {manualLock:data.manualLock}:{}),
        kind: normalizeRealtimeKind(data.kind),
        ...(normalizeRealtimeKind(data.kind) === 'schedule' ? {
            dayKey: String(data.dayKey || ''), dayLabel: String(data.dayLabel || ''),
            dayOrder: Number(data.dayOrder || data.createdAt || now),
            actionOrder: Number(data.actionOrder || data.createdAt || now),
            sourceActionIndex: Number.isInteger(data.sourceActionIndex) ? data.sourceActionIndex : -1,
        } : {}),
        text: String(data.text || '').trim(),
        sceneKey: String(data.sceneKey || '').trim(),
        location: String(data.location || '').trim(),
        storyTime: String(data.storyTime || '').trim(),
        slotKey: String(data.slotKey || '').trim(),
        createdFloor: floor,
        lastSeenFloor: typeof data.lastSeenFloor === 'number' ? data.lastSeenFloor : floor,
        settleState: normalizeSettleState(data.settleState),
        settleReason: String(data.settleReason || '').trim(),
        promotedTo: data.promotedTo && typeof data.promotedTo === 'object' ? data.promotedTo : null,
        createdAt: data.createdAt || now,
        updatedAt: now,
        source: data.source || 'auto',
        sourceExchange: data.sourceExchange || '',
        sourceFloor: typeof data.sourceFloor === 'number' ? data.sourceFloor : -1,
        sourceChatId: data.sourceChatId || '',
        sourceMessageHash: data.sourceMessageHash || '',
    };
}

export async function getRealtimeMemories(chatId) {
    const list = await loadCollection('realtime', chatId);
    return Array.isArray(list) ? list : [];
}

export async function addRealtimeMemory(chatId, data) {
    if (!chatId) return null;
    const entry = normalizeRealtimeEntry(data);
    if (!entry.text) return null;
    const list = await getRealtimeMemories(chatId);
    list.push(entry);
    await saveCollection('realtime', chatId, list);
    scheduleAutoBackup(chatId);
    return entry;
}

/**
 * 批量写入。抓取阶段一次给多条，逐条 add 会反复读写整个集合。
 * @returns {Array<object>} 实际写入的条目
 */
export async function addRealtimeMemories(chatId, entries) {
    if (!chatId || !Array.isArray(entries) || !entries.length) return [];
    const list = await getRealtimeMemories(chatId);
    const added = [];
    for (const data of entries) {
        const entry = normalizeRealtimeEntry(data);
        if (!entry.text) continue;
        list.push(entry);
        added.push(entry);
    }
    if (!added.length) return [];
    await saveCollection('realtime', chatId, list);
    scheduleAutoBackup(chatId);
    return added;
}

export async function updateRealtimeMemory(chatId, id, patch = {}) {
    const list = await getRealtimeMemories(chatId);
    const entry = list.find(e => e.id === id);
    if (!entry) return null;
    const { id: _id, createdAt: _ca, ...safe } = patch;
    Object.assign(entry, safe);
    if (Object.prototype.hasOwnProperty.call(patch, 'kind')) entry.kind = normalizeRealtimeKind(patch.kind);
    if (Object.prototype.hasOwnProperty.call(patch, 'settleState')) entry.settleState = normalizeSettleState(patch.settleState);
    entry.updatedAt = Date.now();
    await saveCollection('realtime', chatId, list);
    scheduleAutoBackup(chatId);
    return entry;
}

/** 批量改状态（结算流程一次标很多条）。 */
export async function updateRealtimeMemories(chatId, ids, patch = {}) {
    const targets = new Set((Array.isArray(ids) ? ids : []).map(String));
    if (!targets.size) return 0;
    const list = await getRealtimeMemories(chatId);
    const now = Date.now();
    let changed = 0;
    for (const entry of list) {
        if (!targets.has(String(entry.id))) continue;
        const { id: _id, createdAt: _ca, ...safe } = patch;
        Object.assign(entry, safe);
        if (Object.prototype.hasOwnProperty.call(patch, 'kind')) entry.kind = normalizeRealtimeKind(patch.kind);
        if (Object.prototype.hasOwnProperty.call(patch, 'settleState')) entry.settleState = normalizeSettleState(patch.settleState);
        entry.updatedAt = now;
        changed++;
    }
    if (changed) {
        await saveCollection('realtime', chatId, list);
        scheduleAutoBackup(chatId);
    }
    return changed;
}

export async function removeRealtimeMemory(chatId, id) {
    const list = await getRealtimeMemories(chatId);
    const filtered = list.filter(e => e.id !== id);
    if (filtered.length === list.length) return false;
    await saveCollection('realtime', chatId, filtered);
    scheduleAutoBackup(chatId);
    return true;
}

export async function removeRealtimeMemories(chatId, ids) {
    const targets = new Set((Array.isArray(ids) ? ids : []).map(String));
    if (!targets.size) return 0;
    const list = await getRealtimeMemories(chatId);
    const filtered = list.filter(e => !targets.has(String(e.id)));
    const removed = list.length - filtered.length;
    if (removed) {
        await saveCollection('realtime', chatId, filtered);
        scheduleAutoBackup(chatId);
    }
    return removed;
}

export async function clearRealtimeMemories(chatId) {
    if (!chatId) return 0;
    const list = await getRealtimeMemories(chatId);
    await saveCollection('realtime', chatId, []);
    scheduleAutoBackup(chatId);
    return list.length;
}

// ═══════════════════════════════════════════════════════════
//  v7.6.0 统一归档系统
// ═══════════════════════════════════════════════════════════

/**
 * 判断条目是否已归档
 * 向后兼容：记忆条目的 status === 'archived' 也视为归档
 */
export function isArchived(entry) {
    if (!entry) return false;
    if (entry.archived === true) return true;
    if (entry.status === 'archived') return true;
    return false;
}

/**
 * 归档指定条目（支持四柱 + 时间线）
 * @param {string} chatId
 * @param {string} type - 'npc' | 'item' | 'milestone' | 'mem' | 'timeline'
 * @param {string} id
 */
export async function archiveEntry(chatId, type, id) {
    switch (type) {
        case 'npc': return updateNpcProfile(chatId, id, { archived: true });
        case 'item': return updateItem(chatId, id, { archived: true });
        case 'milestone':
        case 'timeline_entry': return updateMilestone(chatId, id, { archived: true, isActive: false });
        case 'timeline':
        case 'thread': return upsertTimeline(chatId, { id, status: 'archived' });
        case 'map': { const { archiveLocation } = await import('./map-store.js'); return archiveLocation(chatId, id); }
        default: return updateMemory(chatId, id, { archived: true, status: 'archived' });
    }
}

/**
 * 从归档恢复条目（保持原等级不变）
 * @param {string} chatId
 * @param {string} type - 'npc' | 'item' | 'milestone' | 'mem' | 'timeline'
 * @param {string} id
 */
export async function restoreEntry(chatId, type, id) {
    switch (type) {
        case 'npc': return updateNpcProfile(chatId, id, { archived: false });
        case 'item': return updateItem(chatId, id, { archived: false });
        case 'milestone':
        case 'timeline_entry': return updateMilestone(chatId, id, { archived: false, isActive: true, status: 'ongoing' });
        case 'timeline':
        case 'thread': return upsertTimeline(chatId, { id, status: 'ongoing' });
        case 'map': { const { restoreLocation } = await import('./map-store.js'); return restoreLocation(chatId, id); }
        default: return updateMemory(chatId, id, { archived: false, status: 'active' });
    }
}

/**
 * v9.3.3 按原 id 原样写回条目，供撤销/回滚使用。
 *
 * 与 add* 系列的区别：add* 会生成新 id，会破坏 relatedMemoryIds、线索板 refId 等交叉引用。
 * 撤销必须还原到字面原状，所以这里直接覆写集合。
 *
 * @param {string} chatId
 * @param {string} type - 'npc' | 'item' | 'milestone' | 'mem' | 'timeline'
 * @param {Array<object>} entries 完整条目对象（含 id）
 * @param {object} options { removeIds: string[] } 同时删除的条目 id
 * @returns {{ restored: number, reinserted: number, removed: number }}
 */
export async function restoreEntriesVerbatim(chatId, type, entries, options = {}) {
    if (!chatId) return { restored: 0, reinserted: 0, removed: 0 };
    const normalized = normalizeCollectionType(type);
    if (!STORAGE_KEYS[normalized]) throw new Error(`未知的数据柱：${type}`);

    const collection = await loadCollection(normalized, chatId);
    const list = Array.isArray(collection) ? collection : [];
    const removeIds = new Set((options.removeIds || []).map(id => String(id)));
    const byId = new Map(list.map((entry, index) => [String(entry?.id), index]));

    let restored = 0;
    let reinserted = 0;
    for (const entry of (Array.isArray(entries) ? entries : [])) {
        const id = String(entry?.id || '');
        if (!id) continue;
        removeIds.delete(id); // 既要还原又在删除列表里时，还原优先
        const copy = deepClonePlain(entry);
        const index = byId.get(id);
        if (index === undefined) {
            list.push(copy);
            byId.set(id, list.length - 1);
            reinserted++;
        } else {
            list[index] = copy;
            restored++;
        }
    }

    let removed = 0;
    const finalList = list.filter(entry => {
        if (removeIds.has(String(entry?.id))) { removed++; return false; }
        return true;
    });

    if (normalized === 'milestone') {
        finalList.sort((a, b) => (a.storyTimeSort ?? 0) - (b.storyTimeSort ?? 0));
    }
    await saveCollection(normalized, chatId, finalList);
    scheduleAutoBackup(chatId);
    return { restored, reinserted, removed };
}

// ═══════════════════════════════════════════════════════════
//  v8.6.0 记忆分类管理
// ═══════════════════════════════════════════════════════════

/**
 * 添加新分类
 */
export async function addCategory(categoryName) {
    const name = (categoryName || '').trim();
    if (!name) return false;
    const settings = getSettings();
    if (settings.categories.includes(name)) return false;
    settings.categories = [...settings.categories, name];
    await updateSettings(settings);
    return true;
}

/**
 * 删除分类，所有该分类下的条目恢复为 null（通用）
 */
export async function removeCategory(chatId, categoryName) {
    const settings = getSettings();
    const name = (categoryName || '').trim();
    if (!name) return false;
    settings.categories = settings.categories.filter(c => c !== name);
    delete settings.enabledCategories[name];
    await updateSettings(settings);

    // 将四柱中属于该分类的条目重置为 null
    const pillars = ['npc', 'item', 'milestone', 'mem'];
    for (const type of pillars) {
        const items = await loadCollection(type, chatId);
        let changed = false;
        for (const item of items) {
            if (item.category === name) { item.category = null; changed = true; }
        }
        if (changed) await saveCollection(type, chatId, items);
    }
    return true;
}

/**
 * 重命名分类
 */
export async function renameCategory(chatId, oldName, newName) {
    const settings = getSettings();
    const trimmedNew = (newName || '').trim();
    if (!trimmedNew || !oldName) return false;
    const idx = settings.categories.indexOf(oldName);
    if (idx === -1) return false;

    settings.categories[idx] = trimmedNew;
    if (settings.enabledCategories[oldName] !== undefined) {
        settings.enabledCategories[trimmedNew] = settings.enabledCategories[oldName];
        delete settings.enabledCategories[oldName];
    }
    await updateSettings(settings);

    // 更新四柱中属于该分类的条目
    const pillars = ['npc', 'item', 'milestone', 'mem'];
    for (const type of pillars) {
        const items = await loadCollection(type, chatId);
        let changed = false;
        for (const item of items) {
            if (item.category === oldName) { item.category = trimmedNew; changed = true; }
        }
        if (changed) await saveCollection(type, chatId, items);
    }
    return true;
}

/**
 * 切换分类的注入开关
 */
export async function toggleCategory(categoryName, enabled) {
    const settings = getSettings();
    const name = (categoryName || '').trim();
    if (!name || !settings.categories.includes(name)) return false;
    settings.enabledCategories[name] = !!enabled;
    // 清理不存在的分类残留
    for (const key of Object.keys(settings.enabledCategories)) {
        if (!settings.categories.includes(key)) delete settings.enabledCategories[key];
    }
    await updateSettings(settings);
    return true;
}

/**
 * 获取分类统计信息
 */
export async function getCategoryStats(chatId) {
    const stats = {};
    const pillars = [
        { type: 'npc', label: 'NPC' },
        { type: 'item', label: '物品' },
        { type: 'milestone', label: '里程碑' },
        { type: 'mem', label: '记忆' },
    ];
    for (const p of pillars) {
        const items = await loadCollection(p.type, chatId);
        for (const item of items) {
            const cat = item.category || '(通用)';
            if (!stats[cat]) stats[cat] = { npc: 0, item: 0, milestone: 0, timeline: 0, mem: 0 };
            stats[cat][p.type]++;
            if (p.type === 'milestone') stats[cat].timeline++;
        }
    }
    return stats;
}

// ═══════════════════════════════════════════════════════════
//  升降格系统
// ═══════════════════════════════════════════════════════════

const MEMORY_TIER_ORDER_V905 = ['transient', 'stable', 'core', 'eternal'];
const NPC_TIER_ORDER_V905 = ['background', 'minor', 'important', 'core'];
const ITEM_TIER_ORDER_V905 = ['background', 'consumable', 'clue', 'equipped', 'key'];

function getPositiveSetting(key, fallback) {
    const n = Number(getSettings()[key]);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
}

function isEntryActiveForHitCycle(entry) {
    return entry && !isArchived(entry) && entry.status !== 'deleted';
}

function bumpHitScore(entry, delta, now) {
    const before = normalizeHitScore(entry.hitScore);
    entry.hitScore = normalizeHitScore(before + delta);
    if (delta > 0) {
        entry.hitCount = (entry.hitCount || 0) + 1;
        entry.lastHitAt = now;
    }
    entry.updatedAt = now;
    return entry.hitScore !== before || delta > 0;
}

async function applyMemoryTierScore(chatId, collection, entry, delta, now) {
    if (!isEntryActiveForHitCycle(entry)) return false;
    const tier = entry.memoryTier || 'stable';
    if (tier === 'transient' && delta < 0) return false;
    let changed = bumpHitScore(entry, delta, now);
    if (tier === 'eternal') return changed;

    const promoteThreshold = getPositiveSetting('hitScorePromoteThreshold', 20);
    const eternalThreshold = getPositiveSetting('hitScoreEternalThreshold', 40);
    const demoteThreshold = getPositiveSetting('hitScoreDemoteThreshold', 20);

    if (delta > 0) {
        let nextTier = '';
        const threshold = tier === 'core' ? eternalThreshold : promoteThreshold;
        const cooldownRounds = getPositiveSetting('promotionCooldownRounds', 15);
        const hitCountSincePromotion = entry.hitCount - (entry.hitCountAtLastPromotion || 0);
        if (entry.hitScore >= threshold && hitCountSincePromotion >= cooldownRounds) {
            const idx = MEMORY_TIER_ORDER_V905.indexOf(tier);
            if (idx >= 0 && idx < MEMORY_TIER_ORDER_V905.length - 1) {
                nextTier = MEMORY_TIER_ORDER_V905[idx + 1];
            }
        }
        if (nextTier && await checkDiversityLimit(chatId, collection, entry, nextTier)) {
            entry.memoryTier = nextTier;
            entry.hitScore = 0;
            entry.hitCountAtLastPromotion = entry.hitCount;
            entry.lastPromotedAt = now;
            entry.updatedAt = now;
            changed = true;
            if (getSettings().debugLogging) {
                console.log(`[BB-Memory] tier up: ${entry.name || entry.title || entry.id} -> ${nextTier}`);
            }
        }
    } else if (delta < 0 && entry.hitScore <= -demoteThreshold) {
        const idx = MEMORY_TIER_ORDER_V905.indexOf(tier);
        if (idx > 0) {
            entry.memoryTier = MEMORY_TIER_ORDER_V905[idx - 1];
            entry.hitScore = 0;
            entry.updatedAt = now;
            changed = true;
            if (getSettings().debugLogging) {
                console.log(`[BB-Memory] tier down: ${entry.name || entry.title || entry.id} -> ${entry.memoryTier}`);
            }
        }
    }
    return changed;
}

function applyOrderedEntityTierScore(entry, delta, tierKey, order, now) {
    if (!isEntryActiveForHitCycle(entry)) return false;
    if (entry.keepPermanent && delta < 0) return false;
    const current = entry[tierKey] || order[1];
    const idx = order.indexOf(current);
    if (idx < 0) return false;
    if (idx === 0 && delta < 0) return false;
    let changed = bumpHitScore(entry, delta, now);

    const promoteThreshold = getPositiveSetting('entityTierPromoteThreshold', 20);
    const demoteThreshold = getPositiveSetting('entityTierDemoteThreshold', 20);

    if (delta > 0 && entry.hitScore >= promoteThreshold && idx < order.length - 1) {
        entry[tierKey] = order[idx + 1];
        entry.hitScore = 0;
        entry.updatedAt = now;
        changed = true;
    } else if (delta < 0 && entry.hitScore <= -demoteThreshold && idx > 0) {
        entry[tierKey] = order[idx - 1];
        entry.hitScore = 0;
        entry.updatedAt = now;
        changed = true;
    }
    return changed;
}

function applyItemInjectionScore(entry, delta, now) {
    if (!isEntryActiveForHitCycle(entry)) return false;
    const tier = entry.memoryTier || 'stable';
    if ((entry.keepPermanent || tier === 'eternal') && delta < 0) return false;

    let changed = false;
    if (delta > 0) {
        changed = bumpHitScore(entry, delta, now);
        if (entry.missStreak) {
            entry.missStreak = 0;
            entry.updatedAt = now;
            changed = true;
        }
        const eternalThreshold = getPositiveSetting('hitScoreEternalThreshold', 40);
        if (tier === 'stable' && entry.hitScore >= eternalThreshold) {
            entry.memoryTier = 'eternal';
            entry.hitScore = 0;
            entry.lastPromotedAt = now;
            entry.updatedAt = now;
            changed = true;
        }
        return changed;
    }

    if (tier === 'transient') return false;
    const beforeMiss = Math.max(0, Number(entry.missStreak) || 0);
    entry.missStreak = beforeMiss + 1;
    changed = true;
    bumpHitScore(entry, delta, now);

    const dustyThreshold = getPositiveSetting('itemDustyMissRounds', 30);
    if (entry.missStreak >= dustyThreshold && entry.memoryTier !== 'transient') {
        entry.memoryTier = 'transient';
        entry.hitScore = 0;
        entry.updatedAt = now;
        changed = true;
        if (getSettings().debugLogging) {
            console.log(`[BB-Memory] item dusty: ${entry.name || entry.id}`);
        }
    }
    return changed;
}

async function recordMapHits(chatId, ids, now) {
    if (!ids.size) return false;
    const { getMap, setMap } = await import('./map-store.js');
    const map = await getMap(chatId);
    let changed = false;
    for (const id of ids) {
        const entry = map?.locations?.[String(id)];
        if (!entry || entry.archived) continue;
        entry.hitCount = (entry.hitCount || 0) + 1;
        entry.lastHitAt = now;
        entry.updatedAt = now;
        changed = true;
    }
    if (changed) await setMap(chatId, map);
    return changed;
}

export async function recordHit(chatId, collection, id) {
    const normalized = collection === 'timeline_entry' ? 'milestone' : collection;
    const result = await recordHits(chatId, [{ collection: normalized, id }], { countMisses: false });
    return result?.updated?.find(e => e.collection === normalized && String(e.id) === String(id))?.entry || null;
}

export async function recordHits(chatId, hits, options = {}) {
    const now = Date.now();
    const countMisses = options.countMisses === true;
    const hitSets = {
        npc: new Set(),
        item: new Set(),
        milestone: new Set(),
        mem: new Set(),
        map: new Set(),
    };

    for (const hit of hits || []) {
        const collection = hit?.collection === 'timeline_entry' ? 'milestone' : hit?.collection;
        if (!hit?.id || !hitSets[collection]) continue;
        hitSets[collection].add(String(hit.id));
    }

    const collections = [
        { name: 'npc', loader: getNpcProfiles, saver: (d) => saveCollection('npc', chatId, d), apply: (entry, delta) => applyOrderedEntityTierScore(entry, delta, 'npcTier', NPC_TIER_ORDER_V905, now) },
        { name: 'item', loader: getItems, saver: (d) => saveCollection('item', chatId, d), apply: (entry, delta) => applyItemInjectionScore(entry, delta, now) },
        { name: 'milestone', loader: getMilestones, saver: (d) => saveCollection('milestone', chatId, d), apply: (entry, delta) => applyMemoryTierScore(chatId, 'milestone', entry, delta, now) },
        { name: 'mem', loader: getMemories, saver: (d) => saveCollection('mem', chatId, d), apply: (entry, delta) => applyMemoryTierScore(chatId, 'mem', entry, delta, now) },
    ];

    const updated = [];
    for (const cfg of collections) {
        const items = await cfg.loader(chatId);
        let changed = false;
        const ids = hitSets[cfg.name];
        if (!countMisses && ids.size === 0) continue;

        for (const entry of items) {
            if (!isEntryActiveForHitCycle(entry)) continue;
            const isHit = ids.has(String(entry.id));
            if (!isHit && !countMisses) continue;
            const delta = isHit ? 1 : -1;
            if (await cfg.apply(entry, delta)) {
                changed = true;
                updated.push({ collection: cfg.name, id: entry.id, entry });
            }
        }
        if (changed) await cfg.saver(items);
    }

    const mapChanged = await recordMapHits(chatId, hitSets.map, now);
    if (updated.length || mapChanged) scheduleAutoBackup(chatId);
    return { updated, mapChanged, skipped: false };
}

/**
 * 多样性保护：同一标签的 core 记忆不超上限
 */
async function checkDiversityLimit(chatId, collection, entry, targetTier) {
    if (targetTier !== 'core') return true;
    const settings = getSettings();
    const limit = settings.diversityLimitPerTag || 5;

    // 提取条目标签
    const entryTags = (entry.tags || []).map(t => typeof t === 'string' ? t : t.name).filter(Boolean);
    if (!entryTags.length) return true;

    let allItems;
    switch (collection) {
        case 'npc': allItems = await getNpcProfiles(chatId); break;
        case 'item': allItems = await getItems(chatId); break;
        case 'milestone':
        case 'timeline_entry': allItems = await getMilestones(chatId); break;
        case 'mem': allItems = await getMemories(chatId); break;
        default: return true;
    }

    for (const tag of entryTags) {
        const count = allItems.filter(item => {
            if (item.id === entry.id) return false;
            if (item.memoryTier !== 'core' && item.memoryTier !== 'eternal') return false;
            const itemTags = (item.tags || []).map(t => typeof t === 'string' ? t : t.name);
            return itemTags.includes(tag);
        }).length;
        if (count >= limit) {
            if (getSettings().debugLogging) {
                console.log(`[BB-Memory] 多样性限制: 标签"${tag}"已有 ${count} 条 core，阻止升格`);
            }
            return false;
        }
    }
    return true;
}

// ═══════════════════════════════════════════════════════════
//  批量清除
// ═══════════════════════════════════════════════════════════

export async function clearAllData(chatId,{localOnly=false}={}) {
    const lf = getLocalForage();
    await Promise.all([
        lf.removeItem(storageKey('npc', chatId)),
        lf.removeItem(storageKey('item', chatId)),
        lf.removeItem(storageKey('milestone', chatId)),
        lf.removeItem(legacyStorageKey('milestone', chatId)),
        lf.removeItem(storageKey('mem', chatId)),
        lf.removeItem(storageKey('map', chatId)),
        lf.removeItem(storageKey('timeline', chatId)),
        lf.removeItem(legacyStorageKey('timeline', chatId)),
        lf.removeItem(storageKey('realtime', chatId)),      // v9.3.3 第五柱
        lf.removeItem('bb_clue_board_' + chatId),
        lf.removeItem('bb_review_queue_chat_'+chatId),
        lf.removeItem('bb_review_undo_'+chatId),
        lf.removeItem('bb_library_pending_'+chatId),
        lf.removeItem('bb_library_undo_'+chatId),
        lf.removeItem('bb_calendar_chat_' + chatId),
        lf.removeItem('bb_memory_exchanges_' + chatId),
        lf.removeItem('bb_curate_undo_' + chatId),          // v9.3.3 整理撤销快照
        lf.removeItem('bb_rt_settle_undo_' + chatId),       // v9.3.3 结算撤销快照
        lf.removeItem('bb_joint_summary_draft_chat_' + chatId), // v9.4.9 待审核草稿
        lf.removeItem('bb_extraction_update_drafts_chat_' + chatId), // v9.5.0 提取变更待审核草稿
        lf.removeItem('bb_timeline_organization_draft_chat_' + chatId), // v9.5.1 兼容未分模式草稿
        lf.removeItem('bb_timeline_organization_draft_chat_' + chatId + '_tags'),
        lf.removeItem('bb_timeline_organization_draft_chat_' + chatId + '_merge'),
        lf.removeItem('bb_timeline_organization_draft_latest_chat_' + chatId),
    ]);
    (await import('./extraction-safety.js')).clearTransientIssues(chatId);
    globalThis.bbMemoryRefreshInbox?.(chatId);
    if(localOnly)return;
    const ctx = getContext();
    if (!ctx.chatMetadata) ctx.chatMetadata = {};
    ctx.chatMetadata[BACKUP_METADATA_KEY] = JSON.stringify({
        version: '9.7.0',
        schema: 'bb-memory-vector-ref-v1',
        timestamp: Date.now(),
        embeddingsIncluded: false,
        vectorRefs: 0,
        data: {
            npc: [],
            items: [],
            milestones: [],
            timeline: [],
            memories: [],
            map: { locations: {} },
            clueBoard: { nodes: [], connections: [] },
            realtime: [],
        },
    });
    await saveChatMetadata(ctx);
}

export async function getEntriesBySource(chatId, exchangeHash, options = {}) {
    const criteria = normalizeSourceCriteria(exchangeHash, options);
    if (!criteria.exchangeHash && criteria.sourceFloor === null && !criteria.sourceMessageHash) {
        return { npc: [], items: [], milestones: [], timeline: [], memories: [], map: [] };
    }
    const [npc, items, milestones, timeline, memories] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getMilestones(chatId), getTimeline(chatId), getMemories(chatId),
    ]);

    let mapMatches = [];
    try {
        const { getLocations } = await import('./map-store.js');
        mapMatches = (await getLocations(chatId)).filter(entry => filterCollectionBySource([entry], criteria).length > 0);
    } catch { /* 地图模块不可用时忽略 */ }

    return {
        npc: filterCollectionBySource(npc, criteria),
        items: filterCollectionBySource(items, criteria),
        milestones: filterCollectionBySource(milestones, criteria),
        timeline: filterCollectionBySource(timeline, criteria),
        memories: filterCollectionBySource(memories, criteria),
        map: mapMatches,
    };
}

/**
 * 按 exchange hash / 楼层来源删除关联的记忆条目（支持 ROLL 后清理）
 */
async function deleteByExchangeUnlocked(chatId, exchangeHash, options = {}) {
    const criteria = normalizeSourceCriteria(exchangeHash, options);
    if (!criteria.exchangeHash && criteria.sourceFloor === null && !criteria.sourceMessageHash) {
        return { npc: 0, items: 0, milestones: 0, timeline: 0, memories: 0, map: 0, deleted: {}, restored: {} };
    }
    const [npc, items, milestones, timeline, memories] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getMilestones(chatId), getTimeline(chatId), getMemories(chatId),
    ]);
    const npcResult = rollbackCollectionBySource(npc, criteria);
    const itemResult = rollbackCollectionBySource(items, criteria);
    const milestoneResult = rollbackCollectionBySource(milestones, criteria);
    const timelineResult = rollbackCollectionBySource(timeline, criteria);
    const memoryResult = rollbackCollectionBySource(memories, criteria);
    const removed = {
        npc: npcResult.removed + npcResult.restored,
        items: itemResult.removed + itemResult.restored,
        milestones: milestoneResult.removed + milestoneResult.restored,
        timeline: timelineResult.removed + timelineResult.restored,
        memories: memoryResult.removed + memoryResult.restored,
        map: 0,
        deleted: {
            npc: npcResult.removed,
            items: itemResult.removed,
            milestones: milestoneResult.removed,
            timeline: timelineResult.removed,
            memories: memoryResult.removed,
            map: 0,
        },
        restored: {
            npc: npcResult.restored,
            items: itemResult.restored,
            milestones: milestoneResult.restored,
            timeline: timelineResult.restored,
            memories: memoryResult.restored,
            map: 0,
        },
    };

    try {
        const { getMap, setMap } = await import('./map-store.js');
        const map = await getMap(chatId);
        const locations = map?.locations || {};
        const removedIds = new Set();
        let mapChanged = false;

        for (const [id, loc] of Object.entries(locations)) {
            if(isProtected(loc))continue;
            const rollback = loc?.[SOURCE_ROLLBACK_KEY];
            if (rollbackMatchesSourceCriteria(loc, criteria)) {
                const restoredLoc = restoreSourceRollback(loc, rollback);
                if (restoredLoc) {
                    restoredLoc.id = id;
                    locations[id] = restoredLoc;
                    removed.map++;
                    removed.restored.map++;
                    mapChanged = true;
                    continue;
                }
            }
            if (entryMatchesSourceCriteria(loc, criteria)) {
                delete locations[id];
                removedIds.add(id);
                removed.map++;
                removed.deleted.map++;
                mapChanged = true;
            }
        }

        if (removedIds.size) {
            for (const loc of Object.values(locations)) {
                if (!Array.isArray(loc.edges)) continue;
                const nextEdges = loc.edges.filter(edge => !removedIds.has(edge.toId));
                if (nextEdges.length !== loc.edges.length) {
                    loc.edges = nextEdges;
                    mapChanged = true;
                }
            }
        }

        if (mapChanged) await setMap(chatId, map, { skipBackup: true });
    } catch (e) { globalThis.bbMemoryShowToast?.('地图回滚已暂停 '+e.message,'warning'); }

    const saves = [];
    if (npcResult.changed) saves.push(saveCollection('npc', chatId, npcResult.entries));
    if (itemResult.changed) saves.push(saveCollection('item', chatId, itemResult.entries));
    if (milestoneResult.changed) saves.push(saveCollection('milestone', chatId, milestoneResult.entries));
    if (timelineResult.changed) saves.push(saveCollection('timeline', chatId, timelineResult.entries));
    if (memoryResult.changed) saves.push(saveCollection('mem', chatId, memoryResult.entries));
    if (saves.length) await Promise.all(saves);
    if (saves.length || removed.map) scheduleAutoBackup(chatId);
    return removed;
}

/**
 * 按聊天串行执行楼层来源删除/回滚，防止多个楼层同时删除时发生整柱覆盖竞态。
 */
export async function deleteByExchange(chatId, exchangeHash, options = {}) {
    const queueKey = String(chatId || '__no_chat__');
    const previous = sourceDeleteQueues.get(queueKey) || Promise.resolve();
    const operation = previous
        .catch(() => {})
        .then(() => deleteByExchangeUnlocked(chatId, exchangeHash, options));
    sourceDeleteQueues.set(queueKey, operation);
    try {
        return await operation;
    } finally {
        if (sourceDeleteQueues.get(queueKey) === operation) sourceDeleteQueues.delete(queueKey);
    }
}

async function deleteByExchangeLegacy(chatId, exchangeHash) {
    if (!exchangeHash) return { npc: 0, items: 0, milestones: 0, timeline: 0, memories: 0, map: 0 };
    const [npc, items, milestones, memories] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getMilestones(chatId), getMemories(chatId),
    ]);
    const filterOut = (arr) => arr.filter(e => e.sourceExchange === exchangeHash);
    const removed = {
        npc: filterOut(npc).length,
        items: filterOut(items).length,
        milestones: filterOut(milestones).length,
        timeline: filterOut(milestones).length,
        memories: filterOut(memories).length,
        map: 0,
    };
    try {
        const { getLocations, removeLocation } = await import('./map-store.js');
        const locs = await getLocations(chatId);
        const matchedLocs = locs.filter(e => e.sourceExchange === exchangeHash);
        for (const loc of matchedLocs) {
            if (await removeLocation(chatId, loc.id)) removed.map++;
        }
    } catch { /* 地图模块不可用时忽略 */ }
    await Promise.all([
        saveCollection('npc', chatId, npc.filter(e => e.sourceExchange !== exchangeHash)),
        saveCollection('item', chatId, items.filter(e => e.sourceExchange !== exchangeHash)),
        saveCollection('milestone', chatId, milestones.filter(e => e.sourceExchange !== exchangeHash)),
        saveCollection('mem', chatId, memories.filter(e => e.sourceExchange !== exchangeHash)),
    ]);
    scheduleAutoBackup(chatId);
    return removed;
}

/**
 * v6.1.0: 换楼刷新 — 将当前聊天所有记忆的 sourceFloor 统一设为 -1（旧聊天记忆）
 * 用于玩家"换楼"（开新聊天）后，将旧楼层的记忆标记为无特定楼层来源
 */
export async function refreshAllSourceFloors(chatId) {
    const [npc, items, milestones, memories, realtime] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getMilestones(chatId), getMemories(chatId), getRealtimeMemories(chatId),
    ]);
    const stats = { npc: 0, items: 0, milestones: 0, timeline: 0, memories: 0, realtime: 0 };
    for (const [key, list] of Object.entries({ npc, items, milestones, memories, realtime })) {
        for (const e of list) {
            const fields = key === 'realtime' ? ['sourceFloor', 'createdFloor', 'lastSeenFloor'] : ['sourceFloor'];
            if (!fields.some(field => typeof e[field] === 'number' && e[field] >= 0)) continue;
            for (const field of fields) e[field] = -1;
            if (key === 'realtime') {
                e.sourceExchange = ''; e.sourceMessageHash = '';
                e.updatedAt = Date.now();
            }
            stats[key]++;
        }
    }
    stats.timeline = stats.milestones; // 兼容旧调用方，避免重复计数
    await Promise.all([
        saveCollection('npc', chatId, npc), saveCollection('item', chatId, items),
        saveCollection('milestone', chatId, milestones), saveCollection('mem', chatId, memories),
        saveCollection('realtime', chatId, realtime),
    ]);
    const { rebaseRealtimeSettlementFloors } = await import('./realtime-memory.js');
    await rebaseRealtimeSettlementFloors(chatId);
    scheduleAutoBackup(chatId);
    return stats;
}

// ═══════════════════════════════════════════════════════════
//  统计
// ═══════════════════════════════════════════════════════════

export async function getMemoryStats(chatId) {
    const [npc, items, milestones, memories, timeline, realtime] = await Promise.all([
        getNpcProfiles(chatId),
        getItems(chatId),
        getMilestones(chatId),
        getMemories(chatId),
        getTimeline(chatId),
        getRealtimeMemories(chatId),
    ]);

    const byTier = (arr) => {
        const counts = { transient: 0, stable: 0, core: 0, eternal: 0 };
        for (const e of arr) {
            const t = e.memoryTier || 'transient';
            if (counts[t] !== undefined) counts[t]++;
        }
        return counts;
    };

    return {
        npc: { total: npc.length, byTier: byTier(npc) },
        items: { total: items.length, byTier: byTier(items) },
        milestones: { total: milestones.length, byTier: byTier(milestones) },
        timeline: { total: timeline.length, byTier: byTier(timeline) },
        timelineEntries: { total: milestones.length, byTier: byTier(milestones) },
        memories: { total: memories.length, byTier: byTier(memories) },
        // v9.3.3 第五柱不参与升降格，按结算状态统计
        realtime: {
            total: realtime.length,
            byState: {
                active: realtime.filter(e => e.settleState === 'active').length,
                pending_settle: realtime.filter(e => e.settleState === 'pending_settle').length,
                settled: realtime.filter(e => e.settleState === 'settled').length,
            },
            promoted: realtime.filter(e => e.promotedTo).length,
        },
    };
}

// ═══════════════════════════════════════════════════════════
//  跨设备备份同步
// ═══════════════════════════════════════════════════════════

const BACKUP_METADATA_KEY = 'bb_memory_v5_backup';
const MIN_CHAT_METADATA_BACKUP_KB = 128;
const MAX_CHAT_METADATA_BACKUP_KB = 8192;

function getChatMetadataBackupLimit() {
    const configured = Number(getSettings().chatMetadataBackupMaxKb);
    const kb = Number.isFinite(configured) && configured > 0 ? configured : 2048;
    return Math.max(MIN_CHAT_METADATA_BACKUP_KB, Math.min(MAX_CHAT_METADATA_BACKUP_KB, kb)) * 1024;
}

function countBackupEntries(backup) {
    const source = backup?.schema === 'bb-memory-vector-ref-v1' && backup.data ? backup.data : backup;
    const mapCount = Object.keys(source?.map?.locations || {}).length
        || (Array.isArray(source?.locations) ? source.locations.length : 0);
    const clueCount = Array.isArray(source?.clueBoard?.nodes) ? source.clueBoard.nodes.length : 0;
    const milestones = source?.milestones || [];
    const timeline = source?.timeline || source?.threads || [];
    return (source?.npc?.length || 0)
        + (source?.items?.length || 0)
        + (milestones.length || 0)
        + (source?.memories?.length || 0)
        + (timeline.length || 0)
        + mapCount
        + clueCount
        + (Array.isArray(source?.realtime) ? source.realtime.length : 0);
}

function stripEmbedding(entry) {
    if (!entry || typeof entry !== 'object') return entry;
    const copy = { ...entry };
    delete copy.embedding;
    return copy;
}

function stripEmbeddings(entries) {
    return Array.isArray(entries) ? entries.map(stripEmbedding) : [];
}

function stripMapEmbeddings(map) {
    if (!map || typeof map !== 'object') return map;
    if (!map.locations || typeof map.locations !== 'object') return map;
    const locations = {};
    for (const [id, loc] of Object.entries(map.locations)) {
        locations[id] = stripEmbedding(loc);
    }
    return { ...map, locations };
}

function countBackupEmbeddings(backup) {
    const source = backup?.schema === 'bb-memory-vector-ref-v1' && backup.data ? backup.data : backup;
    const hasEmbedding = (entry) => (Array.isArray(entry?.embedding) && entry.embedding.length > 0) || !!entry?.embeddingRef?.id;
    let count = 0;
    for (const key of ['npc', 'items', 'memories']) {
        count += (source?.[key] || []).filter(hasEmbedding).length;
    }
    count += (source?.milestones || []).filter(hasEmbedding).length;
    count += (source?.timeline || source?.threads || []).filter(hasEmbedding).length;
    count += Object.values(source?.map?.locations || {}).filter(hasEmbedding).length;
    count += (Array.isArray(source?.locations) ? source.locations : []).filter(hasEmbedding).length;
    return count;
}

export async function saveChatMetadata(ctx) {
    if(!ctx)return false;
    await initializeUserStorage({verify:true});
    const fn=ctx.saveMetadata||ctx.saveMetadataDebounced||ctx.saveChat||ctx.saveChatDebounced;
    if(typeof fn!=='function')return false;
    const seconds=Math.min(600,Math.max(1,Number(getSettings().backupTimeoutSeconds)||30));
    let timer;
    try{
        const timeout=new Promise((_,reject)=>{
            timer=setTimeout(()=>reject(Error('酒馆保存超时，未能确认远端状态')),seconds*1000);
        });
        return await Promise.race([Promise.resolve(fn.call(ctx)),timeout])!==false;
    }finally{clearTimeout(timer);}
}

export async function cleanupChatMetadataBloat() {
    // v9.4.9 账号隔离升级后，聊天备份可能是唯一可确认归属的旧资料。
    // 启动不能以体积优化为由删除它们，用户恢复/新备份走各自显式流程。
    return { removed:0, size:0 };
}

export async function exportMemoriesToChatMetadata(chatId, options = {}) {
    if(getSettings().temporarySlots?.some(r=>r.chat===String(chatId)))throw Error('临时档仅在本机保存，请先转长期');
    const [{ getMap }, { getClueBoard }] = await Promise.all([
        import('./map-store.js'),
        import('./clue-board.js'),
    ]);
    const [npc, items, milestones, memories, timeline, map, clueBoard, realtime] = await Promise.all([
        getNpcProfiles(chatId),
        getItems(chatId),
        getMilestones(chatId),
        getMemories(chatId),
        getTimeline(chatId),
        getMap(chatId),
        getClueBoard(chatId),
        getRealtimeMemories(chatId),
    ]);

    await normalizeDataEmbeddingsToRefs(chatId, { npc, items, milestones, timeline, memories, map });
    const cleanData = {
        npc: stripEmbeddings(npc),
        items: stripEmbeddings(items),
        milestones: stripEmbeddings(milestones),
        timeline: stripEmbeddings(timeline),
        memories: stripEmbeddings(memories),
        map: stripMapEmbeddings(map),
        clueBoard,
        // v9.3.3 第五柱不做向量，直接带走
        realtime,
    };
    const backup = {
        version: '9.7.0',
        schema: 'bb-memory-vector-ref-v1',
        timestamp: Date.now(),
        embeddingsIncluded: false,
        vectorRefs: countEmbeddingRefs({ npc, items, milestones, timeline, memories, map }),
        data: cleanData,
    };
    backup.embeddingCount = backup.vectorRefs;

    const json = JSON.stringify(backup);
    const ctx = getContext();

    if (!ctx.chatMetadata) ctx.chatMetadata = {};
    const cleanup = { removed:0, size:0 };
    const limit = getChatMetadataBackupLimit();
    const count = countBackupEntries(backup);

    const byteSize=new Blob([json]).size;
    if (!count && ctx.chatMetadata[BACKUP_METADATA_KEY]) {
        return { count, size:json.length, limit, skipped:true, reason:'empty-local-data', cleanup, embeddingsIncluded:false, embeddingCount:0 };
    }

    if (byteSize > limit) {
        return {
            count,
            size: byteSize,
            limit,
            skipped: true,
            reason: 'size-limit',
            cleanup,
            embeddingsIncluded: false,
            embeddingCount: backup.embeddingCount,
        };
    }

    if(String(ctx.chatId)!==String(chatId))throw Error('聊天已切换，取消写入备份');
    const previous=ctx.chatMetadata[BACKUP_METADATA_KEY];
    ctx.chatMetadata[BACKUP_METADATA_KEY] = json;
    try { if(!await saveChatMetadata(ctx))throw Error('酒馆保存接口不可用'); }
    catch(error){
        if(previous==null)delete ctx.chatMetadata[BACKUP_METADATA_KEY];else ctx.chatMetadata[BACKUP_METADATA_KEY]=previous;
        throw error;
    }

    const settings = getSettings();
    settings.lastBackupTimestamp = Date.now();
    updateSettings({ lastBackupTimestamp: settings.lastBackupTimestamp });

    return { count, size: byteSize, limit, skipped: false, cleanup, embeddingsIncluded: false, embeddingCount: backup.embeddingCount };
}

async function restoreMapBackup(chatId, backupMap) {
    const idMap = new Map();
    if (!backupMap || typeof backupMap !== 'object' || !backupMap.locations) {
        return { restored: 0, skipped: 0, idMap };
    }
    if (Array.isArray(backupMap.locations)) {
        const locations = {};
        for (const loc of backupMap.locations) {
            if (!loc || typeof loc !== 'object') continue;
            const key = loc.id || loc.name || generateId();
            locations[key] = { ...loc, id: loc.id || key };
        }
        backupMap = { ...backupMap, locations };
    }

    const { getMap, setMap } = await import('./map-store.js');
    const current = await getMap(chatId);
    const locations = current?.locations && typeof current.locations === 'object' ? { ...current.locations } : {};
    const existingIds = new Set(Object.keys(locations));
    const existingNames = new Map();
    for (const loc of Object.values(locations)) {
        const key = (loc.name || '').toLowerCase().trim();
        if (key) existingNames.set(key, loc);
    }

    let restored = 0;
    let skipped = 0;
    const addedIds = [];
    for (const raw of Object.values(backupMap.locations || {})) {
        if (!raw || typeof raw !== 'object') continue;
        const oldId = raw.id;
        const nameKey = (raw.name || '').toLowerCase().trim();
        if (oldId && existingIds.has(oldId)) {
            idMap.set(oldId, oldId);
            skipped++;
            continue;
        }
        const duplicate = nameKey ? existingNames.get(nameKey) : null;
        if (duplicate) {
            if (oldId) idMap.set(oldId, duplicate.id);
            skipped++;
            continue;
        }

        const loc = { ...raw };
        if (!loc.id || existingIds.has(loc.id)) loc.id = generateId();
        locations[loc.id] = loc;
        existingIds.add(loc.id);
        if (nameKey) existingNames.set(nameKey, loc);
        if (oldId) idMap.set(oldId, loc.id);
        addedIds.push(loc.id);
        restored++;
    }

    for (const locId of addedIds) {
        const loc = locations[locId];
        if (loc.parentId && idMap.has(loc.parentId)) loc.parentId = idMap.get(loc.parentId);
        if (Array.isArray(loc.edges)) {
            loc.edges = loc.edges
                .map(edge => ({ ...edge, toId: idMap.get(edge.toId) || edge.toId }))
                .filter(edge => edge.toId && locations[edge.toId]);
        } else {
            loc.edges = [];
        }
    }

    await setMap(chatId, { ...backupMap, locations }, { skipBackup: true });
    return { restored, skipped, idMap };
}

async function restoreClueBoardBackup(chatId, backupBoard, idMaps = {}) {
    const nodeIdMap = new Map();
    if (!backupBoard || typeof backupBoard !== 'object') {
        return { restored: 0, skipped: 0, idMap: nodeIdMap };
    }

    const { getClueBoard, setClueBoard } = await import('./clue-board.js');
    const current = await getClueBoard(chatId);
    const nodes = Array.isArray(current?.nodes) ? [...current.nodes] : [];
    const connections = Array.isArray(current?.connections) ? [...current.connections] : [];
    const existingNodeIds = new Set(nodes.map(n => n.id).filter(Boolean));
    const existingNodeKeys = new Map();
    for (const node of nodes) {
        const key = `${node.refType || ''}|${node.refId || ''}|${(node.label || '').toLowerCase().trim()}`;
        existingNodeKeys.set(key, node);
    }

    let restored = 0;
    let skipped = 0;
    for (const raw of (backupBoard.nodes || [])) {
        if (!raw || typeof raw !== 'object') continue;
        const node = { ...raw };
        const refType = node.refType === 'timeline' ? 'milestone' : node.refType;
        const refMap = idMaps[refType];
        if (node.refId && refMap?.has(node.refId)) node.refId = refMap.get(node.refId);
        const oldNodeId = raw.id;
        const key = `${node.refType || ''}|${node.refId || ''}|${(node.label || '').toLowerCase().trim()}`;

        if (oldNodeId && existingNodeIds.has(oldNodeId)) {
            nodeIdMap.set(oldNodeId, oldNodeId);
            skipped++;
            continue;
        }
        const duplicate = existingNodeKeys.get(key);
        if (duplicate) {
            if (oldNodeId) nodeIdMap.set(oldNodeId, duplicate.id);
            skipped++;
            continue;
        }
        if (!node.id || existingNodeIds.has(node.id)) node.id = generateId();
        nodes.push(node);
        existingNodeIds.add(node.id);
        existingNodeKeys.set(key, node);
        if (oldNodeId) nodeIdMap.set(oldNodeId, node.id);
        restored++;
    }

    for (const node of nodes) {
        if (node.parentId && nodeIdMap.has(node.parentId)) node.parentId = nodeIdMap.get(node.parentId);
    }

    const existingConnKeys = new Set(connections.map(c => `${c.fromNodeId}|${c.toNodeId}|${c.type || ''}|${c.label || ''}`));
    for (const raw of (backupBoard.connections || [])) {
        if (!raw || typeof raw !== 'object') continue;
        const conn = {
            ...raw,
            fromNodeId: nodeIdMap.get(raw.fromNodeId) || raw.fromNodeId,
            toNodeId: nodeIdMap.get(raw.toNodeId) || raw.toNodeId,
        };
        if (!existingNodeIds.has(conn.fromNodeId) || !existingNodeIds.has(conn.toNodeId)) {
            skipped++;
            continue;
        }
        const key = `${conn.fromNodeId}|${conn.toNodeId}|${conn.type || ''}|${conn.label || ''}`;
        if (existingConnKeys.has(key)) {
            skipped++;
            continue;
        }
        if (!conn.id || connections.some(c => c.id === conn.id)) conn.id = generateId();
        connections.push(conn);
        existingConnKeys.add(key);
        restored++;
    }

    await setClueBoard(chatId, { nodes, connections, updatedAt: backupBoard.updatedAt || Date.now() }, { skipBackup: true });
    return { restored, skipped, idMap: nodeIdMap };
}

async function restoreBackupPayload(chatId, backup) {
    if (!backup || typeof backup !== 'object') return { restored: 0, skipped: 0, merged: 0 };
    if(backup.schema==='bb-memory-vector-ref-v1'&&['9.6.0','9.6.2','9.6.3','9.6.4','9.6.5','9.6.6','9.6.7','9.6.8','9.6.9','9.7.0'].includes(backup.version)&&backup.data){
        const {readLibrary,commitLibrary}=await import('./library-ops.js');
        const {previewArchive}=await import('./studio-import.js');
        const {watchSource}=await import('./extraction-safety.js');
        const verify=watchSource(getContext().chatId);
        const prev=await readLibrary(chatId);
        const {next,applied,conflicts,skipped}=previewArchive(prev,backup,'append');
        if(conflicts.length)throw Error('关联或保护冲突 '+conflicts.slice(0,3).join('、'));
        const vectors=await importVectorPack(chatId,backup.vectorPack);
        if(applied.length)await commitLibrary(chatId,prev,next,{verify,undo:false});
        return {restored:applied.length,skipped,merged:0,vectorImported:vectors.imported||0,vectorSkipped:vectors.skipped||0};
    }
    const source = backup.schema === 'bb-memory-vector-ref-v1' && backup.data && typeof backup.data === 'object'
        ? backup.data
        : backup;
    const vectorImport = await importVectorPack(chatId, backup.vectorPack || source.vectorPack);
    let restored = 0, skipped = 0, merged = 0;
    const importOptions = { externalInit: isExternalInitPayload(source) };
    const idMaps = {};
    const restorePart = async (type, entries, loader, keyFn, transform = null) => {
        const idMap = new Map();
        idMaps[type] = idMap;
        if (!Array.isArray(entries) || entries.length === 0) return;

        const existing = await loader(chatId);
        const next = [...existing];
        const existingIds = new Set(existing.map(e => e.id).filter(Boolean));
        const existingById = new Map(existing.map(e => [e.id, e]).filter(([id]) => id));
        const existingKeys = new Map();
        for (const entry of existing) {
            const key = keyFn(entry);
            if (key) existingKeys.set(key, entry);
        }

        let changed = false;
        for (const raw of entries) {
            if (!raw || typeof raw !== 'object') continue;
            const oldId = raw.id;
            if (oldId && existingIds.has(oldId)) {
                const duplicate = existingById.get(oldId);
                if (duplicate && mergeImportedEntryInPlace(type, duplicate, transform ? transform({ ...raw }) : raw, importOptions)) {
                    merged++;
                    changed = true;
                } else {
                    skipped++;
                }
                idMap.set(oldId, oldId);
                continue;
            }

            const key = keyFn(raw);
            const duplicate = key ? existingKeys.get(key) : null;
            if (duplicate) {
                if (mergeImportedEntryInPlace(type, duplicate, transform ? transform({ ...raw }) : raw, importOptions)) {
                    merged++;
                    changed = true;
                } else {
                    skipped++;
                }
                if (oldId) idMap.set(oldId, duplicate.id);
                continue;
            }

            const entry = normalizeImportedEntry(type, transform ? transform({ ...raw }) : { ...raw }, importOptions);
            if (!entry.id || existingIds.has(entry.id)) entry.id = generateId();
            existingIds.add(entry.id);
            existingById.set(entry.id, entry);
            const nextKey = keyFn(entry);
            if (nextKey) existingKeys.set(nextKey, entry);
            next.push(entry);
            if (oldId) idMap.set(oldId, entry.id);
            restored++;
            changed = true;
        }

        if (changed) await saveCollection(type, chatId, next);
    };

    await restorePart('npc', source.npc, getNpcProfiles, e => (e.name || '').toLowerCase().trim());
    await restorePart('item', source.items, getItems, e => (e.name || '').toLowerCase().trim());
    const backupMilestones = source.milestones || (looksLikeLegacyMilestoneList(source.timeline) ? source.timeline : []);
    const backupTimeline = source.milestones ? (source.timeline || source.threads) : (looksLikeLegacyMilestoneList(source.timeline) ? source.threads : source.timeline || source.threads);
    await restorePart('milestone', backupMilestones, getMilestones, e => `${(e.event || '').toLowerCase().trim()}|${e.storyTime || ''}`);
    await restorePart('mem', source.memories, getMemories, e => `${(e.title || '').toLowerCase().trim()}|${(e.content || '').toLowerCase().trim().slice(0, 80)}`);
    await restorePart('timeline', backupTimeline, getTimeline, e => (e.name || '').toLowerCase().trim(), timeline => {
        if (timeline.parentThreadId && idMaps.timeline?.has(timeline.parentThreadId)) {
            timeline.parentThreadId = idMaps.timeline.get(timeline.parentThreadId);
        }
        if (Array.isArray(timeline.entries) && idMaps.milestone) {
            timeline.entries = timeline.entries.map(entry => ({
                ...entry,
                refId: idMaps.milestone.get(entry.refId) || entry.refId,
            }));
        }
        return timeline;
    });
    if (idMaps.timeline?.size > 0) {
        const milestones = await getMilestones(chatId);
        let labelsChanged = false;
        for (const entry of milestones) {
            if (entry.timelineId && idMaps.timeline.has(entry.timelineId)) {
                const mapped = idMaps.timeline.get(entry.timelineId);
                if (mapped !== entry.timelineId) { entry.timelineId = mapped; labelsChanged = true; }
            }
        }
        if (labelsChanged) await saveCollection('milestone', chatId, milestones);
        const timeline = await getTimeline(chatId);
        let changed = false;
        for (const item of timeline) {
            if (item.parentThreadId && idMaps.timeline.has(item.parentThreadId)) {
                item.parentThreadId = idMaps.timeline.get(item.parentThreadId);
                changed = true;
            }
        }
        if (changed) await saveCollection('timeline', chatId, timeline);
    }

    const mapResult = await restoreMapBackup(chatId, source.map || source.mapData || (Array.isArray(source.locations) ? { locations: source.locations } : null));
    restored += mapResult.restored;
    skipped += mapResult.skipped;

    const clueResult = await restoreClueBoardBackup(chatId, source.clueBoard || source.clues, {
        ...idMaps,
        items: idMaps.item,
        memory: idMaps.mem,
        memories: idMaps.mem,
        map: mapResult.idMap,
    });
    restored += clueResult.restored;
    skipped += clueResult.skipped;

    const realtimeResult = await restoreRealtimeBackup(chatId, source.realtime, idMaps);
    restored += realtimeResult.restored;
    skipped += realtimeResult.skipped;

    return { restored, skipped, merged, vectorImported: vectorImport.imported || 0, vectorSkipped: vectorImport.skipped || 0 };
}

/**
 * v9.3.3 恢复第五柱。
 *
 * 单独走一条路而不是复用 restorePart：实时记忆没有 embedding / hitScore / memoryTier，
 * 走通用路径会被塞上一堆它不需要的字段。
 * 按 text + sceneKey 去重；promotedTo 里的目标 id 要跟着导入时的 id 重映射，否则
 * 注入过滤会把「已晋升」判断到不存在的条目上。
 */
async function restoreRealtimeBackup(chatId, entries, idMaps = {}) {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) return { restored: 0, skipped: 0 };

    const existing = await getRealtimeMemories(chatId);
    const existingIds = new Set(existing.map(e => String(e.id)));
    const realtimeRestoreKey = e => `${normalizeIdentityText(e.text)}|${e.sceneKey || ''}`
        + (e.kind === 'schedule' ? `|schedule:${e.dayKey || e.dayLabel || ''}` : '');
    const existingKeys = new Set(existing.map(realtimeRestoreKey));
    const pillarMaps = { mem: idMaps.mem, npc: idMaps.npc, item: idMaps.item, milestone: idMaps.milestone };

    const next = existing.slice();
    let restored = 0;
    let skipped = 0;
    for (const raw of list) {
        if (!raw || typeof raw !== 'object') { skipped++; continue; }
        const text = String(raw.text || '').trim();
        if (!text) { skipped++; continue; }
        const key = realtimeRestoreKey({ ...raw, text });
        if (existingKeys.has(key)) { skipped++; continue; }

        const entry = normalizeRealtimeEntry({ ...raw, text });
        if (existingIds.has(entry.id)) entry.id = generateId();
        // 晋升去向的 id 随导入重映射；映射不到就当作未晋升，避免"已晋升"指向空条目
        if (entry.promotedTo?.pillar && entry.promotedTo.id) {
            const map = pillarMaps[entry.promotedTo.pillar];
            const mapped = map?.get?.(entry.promotedTo.id);
            if (mapped) entry.promotedTo = { ...entry.promotedTo, id: mapped };
            else if (map) entry.promotedTo = null;
        }
        existingIds.add(entry.id);
        existingKeys.add(key);
        next.push(entry);
        restored++;
    }

    if (restored) await saveCollection('realtime', chatId, next);
    return { restored, skipped };
}

export async function importMemoriesFromChatMetadata(chatId) {
    if(getSettings().temporarySlots?.some(r=>r.chat===String(chatId)))return {restored:0,skipped:0,merged:0,error:'临时档不自动恢复云端数据'};
    const ctx = getContext();
    const json = ctx.chatMetadata?.[BACKUP_METADATA_KEY];
    if (!json) return { restored: 0, skipped: 0, merged: 0 };

    let backup;
    try {
        backup = JSON.parse(json);
    } catch {
        return { restored: 0, skipped: 0, merged: 0, error: 'JSON 解析失败' };
    }

    const result = await restoreBackupPayload(chatId, backup);
    const source = backup.schema === 'bb-memory-vector-ref-v1' && backup.data ? backup.data : backup;
    result.embeddingsIncluded = false;
    result.embeddingCount = countBackupEmbeddings(source);

    // Other devices still need this backup.
    return result;
}

// ═══════════════════════════════════════════════════════════
//  自动备份调度
// ═══════════════════════════════════════════════════════════

let backupTimers = new Map();
let lastAutoBackupTime = 0;

export function scheduleAutoBackup(chatId) {
    if(getSettings().temporarySlots?.some(r=>r.chat===String(chatId)))return false;
    const settings = getSettings();
    if (!settings.autoBackupEnabled) return;
    if (!chatId) return;

    const existing = backupTimers.get(chatId);
    if (existing) clearTimeout(existing);

    // v8.2.0 防抖延长到 30s，添加最小间隔 5min，减少频繁写入
    const timer = setTimeout(() => {
        const now = Date.now();
        if (now - lastAutoBackupTime < 300000) {
            backupTimers.delete(chatId);
            return;
        }
        lastAutoBackupTime = now;
        exportMemoriesToChatMetadata(chatId).catch(() => {});
        backupTimers.delete(chatId);
    }, 30000);

    backupTimers.set(chatId, timer);
}

// ═══════════════════════════════════════════════════════════
//  v4 → v5 迁移
// ═══════════════════════════════════════════════════════════

const LEGACY_TYPE_MAP = {
    event:        { type: 'event',   category: 'npc' },
    timeline:     { type: 'event',   category: 'timeline' },
    item:         { type: 'fact',    category: 'item' },
    npc:          { type: 'fact',    category: 'npc' },
    location:     { type: 'fact',    category: 'timeline' },
    relationship: { type: 'fact',    category: 'npc' },
};

export async function migrateV4ToV5(chatId) {
    const settings = getSettings();
    if (settings.migratedFromV4) return { migrated: false, reason: '已迁移' };

    const lf = getLocalForage();
    const oldData = await lf.getItem(OLD_STORAGE_KEY + chatId);
    if (!Array.isArray(oldData) || oldData.length === 0) {
        settings.migratedFromV4 = true;
        updateSettings({ migratedFromV4: true });
        return { migrated: false, reason: '无旧数据' };
    }

    const npcMap = new Map();     // name → merged NPC data
    const itemMap = new Map();    // name → merged item data
    const timelineEntries = [];
    const memoryEntries = [];

    for (const entry of oldData) {
        const cp = entry.categoryPath || '';
        const legacy = LEGACY_TYPE_MAP[entry.type] || { type: 'event', category: 'mem' };

        if (cp.startsWith('npc.') || legacy.category === 'npc') {
            // → NPC 档案
            const name = entry.subject || entry.title || '';
            if (!name) {
                // 无名称的 NPC 记忆 → 转为普通记忆
                memoryEntries.push(convertToMemory(entry));
                continue;
            }
            const key = name.toLowerCase();
            if (npcMap.has(key)) {
                const existing = npcMap.get(key);
                existing.notes.push(entry.summary || entry.content);
                if (entry.importance > existing.importance) existing.importance = entry.importance;
                if (entry.npcTier && (!existing.npcTier || existing.npcTier === 'minor')) {
                    existing.npcTier = normalizeNpcTier(entry.npcTier) || existing.npcTier;
                }
                existing.tags = mergeTags(existing.tags, entry.tags);
            } else {
                npcMap.set(key, {
                    name,
                    role: entry.metadata?.role || '',
                    personality: entry.metadata?.personality || '',
                    appearance: entry.metadata?.appearance || '',
                    status: entry.metadata?.status || '',
                    location: entry.location || '',
                    relationships: [],
                    notes: [entry.summary || entry.content].filter(Boolean),
                    indexCard: entry.indexCard || '',
                    npcTier: normalizeNpcTier(entry.npcTier) || 'minor',
                    tags: normalizeTags(entry.tags),
                    hitCount: entry.accessCount || 0,
                    memoryTier: entry.resident ? 'core' : (entry.pinned ? 'eternal' : 'transient'),
                    createdAt: entry.createdAt || Date.now(),
                    updatedAt: entry.updatedAt || Date.now(),
                    lastHitAt: entry.lastAccessedAt || null,
                    source: entry.source || 'migration',
                });
            }
        } else if (cp.startsWith('item.') || legacy.category === 'item') {
            // → 物品栏
            const name = entry.subject || entry.title || '';
            if (!name) {
                memoryEntries.push(convertToMemory(entry));
                continue;
            }
            const key = name.toLowerCase();
            if (itemMap.has(key)) {
                const existing = itemMap.get(key);
                if (entry.itemTier && (!existing.itemTier || existing.itemTier === 'consumable')) {
                    existing.itemTier = normalizeItemTier(entry.itemTier) || existing.itemTier;
                }
                existing.tags = mergeTags(existing.tags, entry.tags);
            } else {
                itemMap.set(key, {
                    name,
                    owner: entry.metadata?.owner || entry.target || '',
                    status: entry.metadata?.status || (entry.status === 'archived' ? 'lost' : 'held'),
                    significance: entry.summary || entry.content,
                    keepPermanent: entry.pinned || false,
                    itemTier: normalizeItemTier(entry.itemTier) || 'consumable',
                    tags: normalizeTags(entry.tags),
                    hitCount: entry.accessCount || 0,
                    memoryTier: entry.resident ? 'core' : (entry.pinned ? 'eternal' : 'transient'),
                    createdAt: entry.createdAt || Date.now(),
                    updatedAt: entry.updatedAt || Date.now(),
                    lastHitAt: entry.lastAccessedAt || null,
                    source: entry.source || 'migration',
                });
            }
        } else if (cp.startsWith('episode.') || cp.startsWith('location.') || legacy.category === 'timeline') {
            // → 时间线
            timelineEntries.push({
                storyTime: entry.storyTime || '',
                storyTimeSort: entry.storyTimeSort ?? (entry.createdAt || Date.now()),
                event: entry.title || entry.summary?.slice(0, 40) || entry.content?.slice(0, 40) || '',
                summary: entry.summary || entry.content,
                participants: [entry.subject, entry.target].filter(Boolean),
                location: entry.location || '',
                isActive: entry.status !== 'archived',
                status: entry.isTimelineSummary ? 'ended' : 'ongoing',
                impact: '',
                tags: normalizeTags(entry.tags),
                hitCount: entry.accessCount || 0,
                memoryTier: entry.resident ? 'core' : (entry.pinned ? 'eternal' : 'transient'),
                relatedEventIds: [],
                createdAt: entry.createdAt || Date.now(),
                updatedAt: entry.updatedAt || Date.now(),
                lastHitAt: entry.lastAccessedAt || null,
                source: entry.source || 'migration',
            });
        } else {
            // → 记忆条目
            memoryEntries.push(convertToMemory(entry));
        }
    }

    // 存储
    const npcList = [...npcMap.values()];
    const itemList = [...itemMap.values()];

    await Promise.all([
        saveCollection('npc', chatId, npcList),
        saveCollection('item', chatId, itemList),
        saveCollection('milestone', chatId, timelineEntries.map(normalizeMilestoneEntry)),
        saveCollection('mem', chatId, memoryEntries),
    ]);

    settings.migratedFromV4 = true;
    updateSettings({ migratedFromV4: true });

    console.log(`[BB-Memory] v4→v5 迁移完成: ${npcList.length} NPC, ${itemList.length} 物品, ${timelineEntries.length} 里程碑, ${memoryEntries.length} 记忆`);
    return {
        migrated: true,
        npc: npcList.length,
        items: itemList.length,
        milestones: timelineEntries.length,
        timeline: timelineEntries.length,
        memories: memoryEntries.length,
    };
}

function convertToMemory(entry) {
    return {
        title: entry.title || '',
        type: entry.cognitiveType || 'event',
        summary: entry.summary || '',
        storyTime: entry.storyTime || '',
        storyTimeSort: entry.storyTimeSort ?? null,
        content: entry.content || '',
        verbatim: entry.verbatim || '',
        subject: entry.subject || '',
        target: entry.target || '',
        importance: entry.importance || 0.5,
        emotionalWeight: entry.emotionalWeight || 0.0,
        tags: normalizeTags(entry.tags),
        embedding: entry.embedding || null,
        hiddenNotes: Array.isArray(entry.hiddenNotes) ? entry.hiddenNotes : [],
        truthStatus: entry.truthStatus || 'true',
        hitCount: entry.accessCount || 0,
        memoryTier: entry.resident ? 'core' : (entry.pinned ? 'eternal' : 'transient'),
        relatedMemoryIds: entry.relatedMemoryIds || [],
        isTimelineSummary: entry.isTimelineSummary || false,
        timelineGroupKey: entry.timelineGroupKey || '',
        createdAt: entry.createdAt || Date.now(),
        updatedAt: entry.updatedAt || Date.now(),
        lastHitAt: entry.lastAccessedAt || null,
        lastPromotedAt: null,
        source: entry.source || 'migration',
        sourceMessageIds: entry.sourceMessageIds || [],
    };
}

function normalizeTags(tags) {
    if (!Array.isArray(tags)) return [];
    return tags.map(t => typeof t === 'string' ? { name: t, weight: 0.6 } : { name: t.name || '', weight: t.weight || 0.6 });
}

function mergeTags(existing, incoming) {
    const names = new Set(existing.map(t => t.name));
    for (const t of normalizeTags(incoming)) {
        if (!names.has(t.name)) {
            existing.push(t);
            names.add(t.name);
        }
    }
    return existing;
}

// ═══════════════════════════════════════════════════════════
//  v5 兼容旧接口（给其他模块过渡用）
// ═══════════════════════════════════════════════════════════

/**
 * 兼容旧的 exportMemories / importMemories JSON 导出
 */
function isExternalInitPayload(data) {
    const version = String(data?.version || '');
    const generator = String(data?.generator || '');
    return version.includes('external-init') || generator.includes('bbmemory-initializer.html');
}

function normalizeStableTier(tier, forceStable = false) {
    if (!forceStable) return tier || 'transient';
    if (tier === 'core' || tier === 'eternal') return tier;
    return 'stable';
}

function normalizeImportedThreadEntries(entries) {
    if (!Array.isArray(entries)) return [];
    return entries.map(entry => {
        if (typeof entry === 'string') {
            const event = entry.trim();
            return event ? { refId: '', period: '', event, status: 'ended', note: '' } : null;
        }
        if (!entry || typeof entry !== 'object') return null;
        const event = String(entry.event || entry.title || entry.summary || entry.note || '').trim();
        if (!event) return null;
        const status = ['ongoing', 'ended', 'milestone'].includes(entry.status) ? entry.status : 'ended';
        return {
            ...entry,
            refId: String(entry.refId || '').trim(),
            period: String(entry.period || entry.storyTime || entry.time || '').trim(),
            event,
            status,
            note: String(entry.note || '').trim(),
        };
    }).filter(Boolean);
}

function normalizeImportedEntry(type, raw, options = {}) {
    const entry = { ...(raw || {}) };
    const forceStable = options.externalInit === true;
    if (Array.isArray(entry.tags)) entry.tags = normalizeTags(entry.tags);
    if (type === 'mem') {
        entry.title = entry.title || entry.summary || '';
        entry.summary = entry.summary || entry.content || entry.title || '';
        entry.content = (entry.content || entry.summary || entry.title || '').trim();
        entry.hiddenNotes = Array.isArray(entry.hiddenNotes) ? entry.hiddenNotes : [];
        entry.memoryTier = normalizeStableTier(entry.memoryTier || entry.tier, forceStable);
        entry.eternalInjectionPriority = normalizeEternalInjectionPriority(entry.eternalInjectionPriority);
        if (forceStable) {
            if (entry.status === 'archived' && entry.archived !== true) entry.status = 'active';
            entry.archived = entry.archived === true ? true : false;
        }
    } else if (type === 'threads' || type === 'timeline') {
        entry.entries = normalizeImportedThreadEntries(entry.entries);
        entry.lastSummarizedAt = normalizeTimelineSummaryTime(entry.lastSummarizedAt);
    } else if (['npc', 'item', 'milestone'].includes(type)) {
        entry.memoryTier = normalizeStableTier(entry.memoryTier, forceStable);
        if (type === 'milestone') entry.injectionMode = entry.injectionMode === 'vector' ? 'vector' : 'resident';
        if (forceStable && entry.archived !== true) entry.archived = false;
    }
    return entry;
}

function mergeTextField(base, incoming) {
    const a = String(base || '').trim();
    const b = String(incoming || '').trim();
    if (!a) return b;
    if (!b || a.includes(b)) return a;
    if (b.includes(a)) return b;
    return `${a}\n${b}`;
}

function mergeUniqueObjects(existing, incoming, keyFn) {
    const out = Array.isArray(existing) ? [...existing] : [];
    const seen = new Set(out.map(keyFn).filter(Boolean));
    for (const item of Array.isArray(incoming) ? incoming : []) {
        const key = keyFn(item);
        if (!key || seen.has(key)) continue;
        out.push(item);
        seen.add(key);
    }
    return out;
}

function tierRank(tier) {
    return ({ transient: 0, stable: 1, core: 2, eternal: 3 })[tier] ?? 0;
}

function mergeImportedEntryInPlace(type, base, incoming, options = {}) {
    let changed = false;
    const normalized = normalizeImportedEntry(type, incoming, options);
    const textFields = {
        npc: ['role', 'personality', 'appearance', 'status', 'location', 'indexCard'],
        item: ['owner', 'status', 'location', 'significance'],
        milestone: ['storyTime', 'event', 'summary', 'location', 'impact'],
        mem: ['title', 'summary', 'content', 'verbatim', 'subject', 'target', 'storyTime'],
        timeline: ['name', 'type', 'status', 'priority', 'summary'],
        threads: ['name', 'type', 'status', 'priority', 'summary'],
    }[type] || [];

    for (const key of textFields) {
        if (normalized[key] === undefined || normalized[key] === '') continue;
        const next = ['summary', 'content', 'significance', 'personality', 'appearance', 'impact'].includes(key)
            ? mergeTextField(base[key], normalized[key])
            : (base[key] || normalized[key]);
        if (next !== base[key]) {
            base[key] = next;
            changed = true;
        }
    }

    if (Array.isArray(normalized.tags)) {
        const before = Array.isArray(base.tags) ? base.tags.length : 0;
        base.tags = mergeTags(Array.isArray(base.tags) ? base.tags : [], normalized.tags);
        if (base.tags.length !== before) changed = true;
    }
    if ((!Array.isArray(base.embedding) || base.embedding.length === 0) && Array.isArray(normalized.embedding) && normalized.embedding.length > 0) {
        base.embedding = normalized.embedding;
        changed = true;
    }
    if (type === 'mem') {
        // 旧条目没有选择时接纳导入值；已有有效选择优先，重复/旧版导入不得重置用户设置。
        if (!['always', 'summary', 'matched'].includes(base.eternalInjectionPriority)) {
            base.eternalInjectionPriority = normalized.eternalInjectionPriority;
            changed = true;
        }
        if (tierRank(normalized.memoryTier) > tierRank(base.memoryTier)) {
            base.memoryTier = normalized.memoryTier;
            changed = true;
        }
        if (typeof normalized.importance === 'number' && normalized.importance > (base.importance || 0)) {
            base.importance = normalized.importance;
            changed = true;
        }
        if (typeof normalized.emotionalWeight === 'number' && normalized.emotionalWeight > (base.emotionalWeight || 0)) {
            base.emotionalWeight = normalized.emotionalWeight;
            changed = true;
        }
        const notes = mergeUniqueObjects(base.hiddenNotes, normalized.hiddenNotes, n => `${n.type || ''}|${n.content || ''}`);
        if (notes.length !== (base.hiddenNotes || []).length) changed = true;
        base.hiddenNotes = notes;
        if (options.externalInit && base.archived && normalized.archived === false) {
            base.archived = false;
            if (base.status === 'archived') base.status = 'active';
            changed = true;
        }
    } else if (type === 'threads' || type === 'timeline') {
        const lastSummarizedAt = Math.max(normalizeTimelineSummaryTime(base.lastSummarizedAt) || 0, normalized.lastSummarizedAt || 0) || null;
        if (lastSummarizedAt !== base.lastSummarizedAt) { base.lastSummarizedAt = lastSummarizedAt; changed = true; }
        const entries = mergeUniqueObjects(base.entries, normalized.entries, e => `${e.period || ''}|${e.event || ''}|${e.status || ''}`);
        if (entries.length !== (base.entries || []).length) changed = true;
        base.entries = entries;
    } else if (type === 'milestone') {
        const participants = mergeUniqueObjects(base.participants, normalized.participants, v => String(v));
        if (participants.length !== (base.participants || []).length) changed = true;
        base.participants = participants;
        if (normalized.status === 'ongoing' || normalized.status === 'foreshadow') {
            if (base.status !== normalized.status) changed = true;
            base.status = normalized.status;
            base.isActive = normalized.status === 'ongoing';
        }
    }
    if (changed) base.updatedAt = Date.now();
    return changed;
}

export async function exportMemories(chatId) {
    const [{ getMap }, { getClueBoard }] = await Promise.all([
        import('./map-store.js'),
        import('./clue-board.js'),
    ]);
    const [npc, items, milestones, memories, timeline, map, clueBoard, realtime] = await Promise.all([
        getNpcProfiles(chatId), getItems(chatId), getMilestones(chatId), getMemories(chatId),
        getTimeline(chatId), getMap(chatId), getClueBoard(chatId), getRealtimeMemories(chatId),
    ]);
    const data = { npc, items, milestones, timeline, memories, map, clueBoard, realtime };
    await normalizeDataEmbeddingsToRefs(chatId, data);
    const vectorPack = await buildVectorPack(chatId, data);
    const settings=getSettings();
    const recentInjections=settings.studioStatsEnabled?(await import('./extraction-context.js')).recentInjections(chatId,getContext().chat,settings.studioStatsWindow):null;
    return JSON.stringify({
        ...(recentInjections?{recentInjections}:{}),
        version: '9.7.0',
        schema: 'bb-memory-vector-ref-v1',
        exportedAt: Date.now(),
        origin:(await import('./library-ops.js')).librarySource(chatId),
        data: stripRuntimeEmbeddings(data),
        vectorPack,
    });
}

export async function importMemories(chatId, jsonString) {
    let data = JSON.parse(jsonString);
    if(data?.schema?.startsWith('bb-studio-'))throw Error('请在管理器中预览 Studio 文件后导入');
    if (Array.isArray(data)) {
        data = { version: 'legacy-array-import', memories: data };
    }
    const result = await restoreBackupPayload(chatId, data);
    return (result.restored || 0) + (result.merged || 0);
}

/**
 * 兼容旧的 updateFactContent（记忆更新 + 历史）
 */
export async function updateFactContent(chatId, id, newContent, options = {}) {
    const memories = await getMemories(chatId);
    const entry = memories.find(m => m.id === id);
    if (!entry) return null;

    entry.hiddenNotes = Array.isArray(entry.hiddenNotes) ? entry.hiddenNotes : [];
    entry.hiddenNotes.push({
        id: generateId(),
        type: 'note',
        content: `[旧版本] ${entry.content}`,
        allowInjection: false,
        createdAt: Date.now(),
    });

    entry.content = newContent.trim();
    if (options.summary) entry.summary = options.summary;
    if (options.truthStatus) entry.truthStatus = options.truthStatus;
    entry.updatedAt = Date.now();

    await saveCollection('mem', chatId, memories);
    scheduleAutoBackup(chatId);
    return entry;
}

export async function addHiddenNote(chatId, memoryId, note) {
    const memories = await getMemories(chatId);
    const entry = memories.find(m => m.id === memoryId);
    if (!entry) return null;
    if (!Array.isArray(entry.hiddenNotes)) entry.hiddenNotes = [];
    const noteEntry = {
        id: generateId(),
        type: note.type || 'note',
        content: note.content || '',
        allowInjection: note.allowInjection !== undefined ? note.allowInjection : true,
        revealPolicy: note.revealPolicy || 'never',
        revealCondition: note.revealCondition || '',
        createdAt: Date.now(),
    };
    entry.hiddenNotes.push(noteEntry);
    await saveCollection('mem', chatId, memories);
    scheduleAutoBackup(chatId);
    return noteEntry;
}

export async function removeHiddenNote(chatId, memoryId, noteId) {
    const memories = await getMemories(chatId);
    const entry = memories.find(m => m.id === memoryId);
    if (!entry) return false;
    if (!Array.isArray(entry.hiddenNotes)) return false;
    const before = entry.hiddenNotes.length;
    entry.hiddenNotes = entry.hiddenNotes.filter(n => n.id !== noteId);
    if (entry.hiddenNotes.length < before) {
        await saveCollection('mem', chatId, memories);
        scheduleAutoBackup(chatId);
        return true;
    }
    return false;
}
