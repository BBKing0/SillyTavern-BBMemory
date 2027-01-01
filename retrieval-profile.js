// This allowlist is the entire boundary of the portable profile. Never export API settings.
const profileFields = `storyMode storyBiographyEnabled storyDepth storyMonths storyReviewThreshold tokenBudget tokenBudgetMode maxResults minScoreThreshold floorRecentWindow
eternalInjectionMode eternalUnmatchedMode eternalMatchThreshold dailyMemoryScoreMultiplier dailyMemoryFullSimilarity
npcInjectionMax itemInjectionMax entityDetailInjectionMaxChars itemResidentHitCountThreshold
itemFallbackInjectionProbability itemFallbackInjectionMax timelineEndedMax milestoneVectorMax mapInjectionMax mapFallbackInjectionMax
mapNeighborDepth mapRootNeighborLimit mapBranchLimit mapDescriptionMaxChars timelineSummaryEnabled maxActiveTimeline
clueBoardInjectionEnabled clueNarrative realtimeEnabled scheduleAllDays realtimeScheduleActionsPerDay realtimeScheduleActionChars realtimeScheduleEnabled realtimeScheduleDays realtimeScheduleTokenCap
realtimeTtlFloors realtimeMaxEntries realtimeSceneChangeSettle realtimeInjectionMax realtimeInjectionTokenCap realtimeInjectionDepth
realtimeTransportSlots realtimeOutfitSlots realtimePresentSlots realtimePreferenceSlots realtimePositionSlots realtimeStateSlots
realtimeObjectSlots realtimeTimeSlots realtimeEnvironmentSlots realtimeDetailSlots embeddingEnabled embeddingModel worldEnabled`.split(/\s+/);
export const profileSchema='bb-studio-retrieval-v1';
export function retrievalProfile(settings, context={}){
    const values={};
    for(const key of profileFields){
        const value=settings[key];
        if(typeof value==='boolean'||Number.isFinite(value)||typeof value==='string'&&value.length<=128)values[key]=value;
    }
    if(settings.storyView)values.storyView={actor:String(settings.storyView.actor||''),time:String(settings.storyView.time||'')};
    values.enabledCategories=Object.fromEntries(Object.entries(settings.enabledCategories||{})
        .filter(([k,v])=>!['__proto__','prototype','constructor'].includes(k)&&v===true));
    const display=settings.memoryDisplay||{};
    const modes=['auto','body','summary','quote','timeBody','timeSummary','fields','literal','off'];
    values.memoryDisplay={
        mode:modes.includes(display.mode)?display.mode:'auto',
        fallback:['body','auto'].includes(display.fallback)?display.fallback:'skip',
        fields:Array.isArray(display.fields)?display.fields.filter(f=>['title','content','summary','storyTime','verbatim','subject','target','indexCard','truthStatus'].includes(f)):[]
    };
    return {schema:profileSchema,settings:values,
        chatLength:Math.max(0,Math.floor(Number(context.chat?.length)||0)),
        fuse:!!(context.libs?.Fuse||globalThis.SillyTavern?.libs?.Fuse),
        customText:!!(display.mode==='literal'||settings.injectionTemplate&&settings.injectionTemplate!=='<BBMemory>\n{{memories}}\n</BBMemory>'||settings.worldRealWorldRef||Object.keys(settings.customPromptTemplates||{}).some(k=>k.startsWith('injection.')))};
}
