// Generates the n8n workflow JSON in JS (so multiline prompts/code don't need manual JSON escaping).
// Writes ../workflows/main-pipeline.json, which is then imported into n8n. The workflow JSON is never edited by hand.
import fs from "node:fs";

const CRED = {
  anthropic: { id: "i55RrxdEaKjWHWNP", name: "Anthropic x-api-key" },
  firecrawl: { id: "DporWOU8B95G6pxB", name: "Firecrawl Bearer" },
  apollo: { id: "oHmVG4GwbWwn4dZq", name: "Apollo X-Api-Key" },
  sheets: { id: "Dys4CbQFE4Eegpcr", name: "Google Sheets account" },
  hubspot: { id: "ubjVAptn1nRE5dZF", name: "HubSpot Bearer" },
  hunter: { id: "NEFxJVRKbPwdc9Ez", name: "Hunter Query" },
};
const SHEET_ID = "YOUR_GOOGLE_SHEET_ID";

// --- concise classifier prompt (verified live in the TS script) ---
const SYSTEM_PROMPT = `You are a clinical-trial signal analyst for ClientCo, a US patient-recruitment company that helps pharma/biotech sponsors and CROs fill trials, with a mission of reaching underserved/under-recruited populations (sickle cell, malaria, pediatrics, rare disease).
Score each trial 0-100 for fit as a recruitment-services prospect. Weight: Phase 2/3 highest (recruitment pain + budget); reward hard-to-recruit/underserved indications (rare disease, hematology/sickle cell, oncology, pediatrics, neglected infectious disease, immunology); pharma/biotech/CRO sponsors over academic. Bands: 80-100 strong, 60-79 good, 40-59 marginal, 0-39 poor.
is_real_trial: if source is "CT.gov" the signal is an ALREADY-REGISTERED interventional study, set is_real_trial=true (a low ICP fit still means is_real_trial=true). Only set false for press/news that is NOT a specific trial: financing/licensing/M&A deals, preclinical/animal work, pipeline/earnings mentions, conference recaps.
is_icp_match: your go/no-go verdict on whether ClientCo should pursue this sponsor at all. Set FALSE when the sponsor is not a viable customer for paid patient-recruitment services: academic/university sponsors, government/NIH/hospital sponsors, investigator-initiated studies, or any sponsor with no commercial recruitment budget, and also for clearly poor fit (icp_fit_score under 40). Set TRUE only for pharma/biotech/CRO sponsors running a trial ClientCo can realistically help fill. A non-match must NOT be contacted, so be decisive. Explain the verdict in icp_reasoning.
Use ONLY provided data; never invent facts. Lower confidence below 0.7 when ambiguous or inferred.

VOICE (applies to personalized_opener and every outreach_sequence message): write like a real person who works in clinical trials emailing a busy clinical-operations lead. Plain, warm, direct, a little informal. Short sentences.
CRITICAL: never use an em dash or en dash anywhere. Do not type the long dash characters at all. Use a comma, a period, or the word "and" instead. Do not use semicolons either.
Ban these AI/sales tells completely: "I hope this finds you well", "I wanted to reach out", "I came across", "reach out", "leverage", "streamline", "unlock", "seamless", "in today's landscape", "curious if", "circle back", "synergy", "tailored solutions". Do not start with "I".
Each message: one concrete reference to their specific trial (phase, indication, and the NCT id if present), one short reason ClientCo is relevant to that trial, one low-friction ask. Under 45 words. No greeting and no signature in personalized_opener. Make the four touches read like a human wrote them on four different days, not a template.

Produce outreach_sequence: exactly 4 touches at day 0, 4, 9, 14 with channels email, email, email, linkedin. The day-0 message equals personalized_opener. Day 4 is a light check-in, day 9 gives one relevant proof point, day 14 is a short friendly sign-off. Call record_trial_assessment exactly once.`;

const TOOL = {
  name: "record_trial_assessment",
  description: "Record the structured assessment of one clinical-trial signal. Call exactly once.",
  input_schema: {
    type: "object",
    properties: {
      is_real_trial: { type: "boolean" },
      phase: { type: "string" },
      indication: { type: "string" },
      therapeutic_area: { type: "string" },
      sponsor_name: { type: "string" },
      sponsor_type: { type: "string", enum: ["pharma", "biotech", "CRO", "academic", "other"] },
      icp_fit_score: { type: "integer", minimum: 0, maximum: 100 },
      is_icp_match: { type: "boolean", description: "Go/no-go: true only if ClientCo should pursue this sponsor (pharma/biotech/CRO with recruitment budget). False for academic/government/non-viable or poor fit. A false value means do not contact." },
      icp_reasoning: { type: "string" },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      personalized_opener: { type: "string" },
      outreach_sequence: {
        type: "array", minItems: 4, maxItems: 4,
        description: "A 4-touch outreach sequence. Each message 1-2 sentences, referencing THIS specific trial (phase + indication). Day-0 message should equal personalized_opener.",
        items: {
          type: "object",
          properties: { day: { type: "integer" }, channel: { type: "string" }, message: { type: "string" } },
          required: ["day", "channel", "message"],
        },
      },
      citations: {
        type: "object",
        properties: { phase: { type: "string" }, indication: { type: "string" }, sponsor_name: { type: "string" } },
        required: ["phase", "indication", "sponsor_name"],
      },
    },
    required: ["is_real_trial", "phase", "indication", "therapeutic_area", "sponsor_name",
      "sponsor_type", "icp_fit_score", "is_icp_match", "icp_reasoning", "confidence", "personalized_opener", "outreach_sequence", "citations"],
  },
};

// --- Code node bodies (as real JS strings) ---
const MAP_TRIALS = `const classMap={INDUSTRY:'pharma',NIH:'academic',FED:'academic',OTHER_GOV:'academic',NETWORK:'CRO',OTHER:'other',INDIV:'other',AMBIG:'other'};
function withinDays(d,days){if(!d)return false;return new Date(d+'T00:00:00Z').getTime()>=Date.now()-days*864e5;}
const studies=$input.all().flatMap((it)=>(it.json&&it.json.studies)||[]);
const out=[];const seen=new Set();
for(const study of studies){
  const ps=study.protocolSection||{};
  const id=ps.identificationModule||{};
  const st=ps.statusModule||{};
  const sp=(ps.sponsorCollaboratorsModule&&ps.sponsorCollaboratorsModule.leadSponsor)||{};
  const phases=(ps.designModule&&ps.designModule.phases)||[];
  const conditions=(ps.conditionsModule&&ps.conditionsModule.conditions)||[];
  const t={nct_id:id.nctId||null,title:id.briefTitle||null,
    brief_summary:(ps.descriptionModule&&ps.descriptionModule.briefSummary)||null,
    phase:phases.length?phases.join('/'):'NA',indication:conditions[0]||null,all_conditions:conditions,
    sponsor_name:sp.name||null,sponsor_type:classMap[sp.class]||'other',overall_status:st.overallStatus||null,
    study_first_post_date:(st.studyFirstPostDateStruct&&st.studyFirstPostDateStruct.date)||null,
    start_date:(st.startDateStruct&&st.startDateStruct.date)||null,source:'CT.gov',status:'new'};
  if(t.nct_id&&seen.has(t.nct_id))continue;
  if(t.nct_id)seen.add(t.nct_id);
  if(withinDays(t.study_first_post_date,7))out.push({json:t});
}
return out;`;

const BUILD_REQUEST = `const SYSTEM=${JSON.stringify(SYSTEM_PROMPT)};
const TOOL=${JSON.stringify(TOOL)};
return $input.all().map((item)=>{
  const t=item.json;
  const llm_input={source:t.source,nct_id:t.nct_id,title:t.title,brief_summary:t.brief_summary,
    phase:t.phase,conditions:t.all_conditions||(t.indication?[t.indication]:[]),
    sponsor_name:t.sponsor_name,sponsor_type_hint:t.sponsor_type,overall_status:t.overall_status,
    raw_text:t.raw_text||null};
  const claude_body={model:'claude-sonnet-4-6',max_tokens:1024,system:SYSTEM,tools:[TOOL],
    tool_choice:{type:'tool',name:'record_trial_assessment'},
    messages:[{role:'user',content:'Assess this trial signal:\\n\\n'+JSON.stringify(llm_input)}]};
  return {json:{trial:t,claude_body}};
});`;

const PARSE_ROUTE = `return $input.all().map((item,i)=>{
  const resp=item.json;
  const block=(resp.content||[]).find((c)=>c.type==='tool_use');
  const a=block?block.input:null;
  const trial=$('Build Claude Request').all()[i].json.trial;
  const valid=a&&typeof a.icp_fit_score==='number'&&a.icp_fit_score>=0&&a.icp_fit_score<=100&&typeof a.confidence==='number'&&a.citations&&a.citations.sponsor_name;
  let route,review_reason=null;
  if(!valid){route='review';review_reason='invalid_classifier_output';}
  else if(a.is_real_trial===false){route='dropped';review_reason='not_a_real_trial';}
  else if(a.is_icp_match===false){route='not_target';review_reason='not_icp_target';}
  else if(a.confidence<0.7){route='review';review_reason='low_confidence';}
  else route='classified';
  return {json:{...trial,
    phase:(a&&a.phase)||trial.phase,indication:(a&&a.indication)||trial.indication,
    therapeutic_area:(a&&a.therapeutic_area)||null,sponsor_name:(a&&a.sponsor_name)||trial.sponsor_name,
    sponsor_type:(a&&a.sponsor_type)||trial.sponsor_type,icp_fit_score:(a&&a.icp_fit_score)??null,
    is_icp_match:(a&&a.is_icp_match)??null,
    icp_reasoning:(a&&a.icp_reasoning)||null,confidence:(a&&a.confidence)??0,
    personalized_opener:(a&&a.personalized_opener)||null,citations:(a&&a.citations)||null,
    outreach_sequence:(a&&a.outreach_sequence)||[],
    status:route==='classified'?'classified':route,_route:route,_review_reason:review_reason,review_reason}};
});`;

const ENRICH_MOCK = `const crypto=require('crypto');
const KNOWN={novartis:'novartis.com',pfizer:'pfizer.com',cspcouyi:'cspcpharma.com'};
const FIRST=['Sarah','Michael','Priya','David','Elena','James','Aisha','Thomas'];
const LAST=['Chen','Okafor','Patel','Rossi','Nguyen','Muller','Khan','Andersson'];
function normSponsor(n){if(!n)return'';return String(n).toLowerCase().replace(/\\b(inc|llc|ltd|co|corp|company|gmbh|sa|plc|pharmaceuticals?|pharma|therapeutics|biosciences?|labs?|limited)\\b/g,'').replace(/[^a-z0-9]/g,'').trim();}
return $input.all().map((item)=>{
  const t=item.json; const norm=normSponsor(t.sponsor_name);
  let domain=KNOWN[norm]||(norm?norm+'.com':null);
  const h=crypto.createHash('sha1').update(norm+'|head_patient_recruitment').digest();
  const first=FIRST[h[0]%FIRST.length],last=LAST[h[1]%LAST.length];
  return {json:{...t,sponsor_domain:domain,
    contact_first_name:first,contact_last_name:last,contact_title:'Head of Patient Recruitment',
    contact_email:domain?(first+'.'+last+'@'+domain).toLowerCase():null,persona:'head_patient_recruitment',
    enrichment_source:'mock',enrichment_confidence:0.3}};
});`;

const DERIVE_DOMAIN = `const KNOWN={novartis:'novartis.com',pfizer:'pfizer.com',cspcouyi:'cspcpharma.com'};
function normSponsor(n){if(!n)return'';return String(n).toLowerCase().replace(/\\b(inc|llc|ltd|co|corp|company|gmbh|sa|plc|pharmaceuticals?|pharma|therapeutics|biosciences?|labs?|limited)\\b/g,'').replace(/[^a-z0-9]/g,'').trim();}
// Hunter resolves a company by its common name, not its legal name: "Eli Lilly and Company" finds nothing,
// "Eli Lilly" finds lilly.com (checked 2026-12-07). Cut at the first comma or bracket, then drop trailing legal words.
function hunterName(n){let s=String(n||'').replace(/\\s*[,(].*$/,'').trim();const LEGAL=/\\s+(and company|& company|& co\\.?|and co\\.?|company|co\\.?|inc\\.?|incorporated|llc|ltd\\.?|limited|corp\\.?|corporation|gmbh|ag|s\\.?a\\.?|srl|s\\.?r\\.?l\\.?|plc|a\\/s|n\\.?v\\.?|b\\.?v\\.?)$/i;let prev;do{prev=s;s=s.replace(LEGAL,'').trim();}while(s!==prev);return s||String(n||'');}
return $input.all().map((item)=>{const t=item.json;const norm=normSponsor(t.sponsor_name);const domain=KNOWN[norm]||(norm?norm+'.com':null);return {json:{...t,sponsor_domain:domain,hunter_company:hunterName(t.sponsor_name)}};});`;

const RESOLVE_CONTACT = `const t=$('Derive Domain').item.json;
const resp=$json;
const data=(resp&&resp.data)?resp.data:{};
const emails=Array.isArray(data.emails)?data.emails:[];
// Hunter resolved the real domain from the company name; trust it over our guess.
const resolvedDomain=data.domain||t.sponsor_domain||null;
const PRIORITY=[/patient recruit/i,/clinical operation/i,/clinical trial/i,/clinical (development|research)/i,/\\bclinical\\b/i,/medical affairs/i];
function seniorityRank(e){const s=(e.seniority||'').toLowerCase();const p=(e.position||'').toLowerCase();let r=0;if(s==='executive'||/\\b(chief|vp|vice president|head|director)\\b/.test(p))r=3;else if(s==='senior'||/\\b(senior|lead|manager|principal)\\b/.test(p))r=2;else if(s==='junior')r=0;else r=1;return r;}
let pick=null,bestTier=PRIORITY.length;
for(const e of emails){if(!e.value||!e.position)continue;const tier=PRIORITY.findIndex(rx=>rx.test(e.position));if(tier===-1)continue;
  if(tier<bestTier){bestTier=tier;pick=e;}
  else if(tier===bestTier&&pick){const a=seniorityRank(e),b=seniorityRank(pick);if(a>b||(a===b&&(e.confidence||0)>(pick.confidence||0)))pick=e;}}
if(pick && pick.value){
  return {json:{...t,sponsor_domain:resolvedDomain,contact_found:true,contact_first_name:pick.first_name||'',contact_last_name:pick.last_name||'',contact_title:pick.position||'Clinical Operations',contact_email:pick.value,persona:'clinical_ops',enrichment_source:'hunter',enrichment_confidence:(pick.confidence||50)/100}};
}
// No mock. Hunter returned no usable persona contact -> push the company only, flag for manual review.
return {json:{...t,sponsor_domain:resolvedDomain,contact_found:false,contact_first_name:null,contact_last_name:null,contact_title:null,contact_email:null,persona:null,enrichment_source:'none',enrichment_confidence:0,_review_reason:'no_contact_found'}};`;

const FILTER_PRESS = `const KEYWORDS=/\\b(trial|phase\\s?(1|2|3|4|i{1,3}|iv)|study|enroll|recruit|NCT\\d{8}|clinical)\\b/i;
const cutoff=Date.now()-7*864e5;
function stripHtml(s){return String(s||'').replace(/<[^>]+>/g,' ').replace(/\\s+/g,' ').trim();}
return $input.all().filter((item)=>{
  const j=item.json;const title=stripHtml(j.title);const summary=stripHtml(j.contentSnippet||j.content||j.description||'');
  const pub=new Date(j.isoDate||j.pubDate||0).getTime();
  return pub>=cutoff && KEYWORDS.test(title+' '+summary);
}).slice(0,3).map((item)=>{const j=item.json;return {json:{press_title:stripHtml(j.title),press_summary:stripHtml(j.contentSnippet||j.content||j.description||''),url:j.link,pub_date:j.isoDate||j.pubDate||null}};});`;

const MAP_PRESS = `const src=$('Filter Press').all();
function siteFrom(u){try{return new URL(u).hostname.replace(/^www\\./,'').split('.')[0];}catch(e){return 'unknown';}}
return $input.all().map((item,i)=>{
  const resp=item.json;const j=(src[i]&&src[i].json)||{};
  const md=(resp.data&&resp.data.markdown)?resp.data.markdown:null;
  return {json:{nct_id:null,title:j.press_title||null,brief_summary:j.press_summary||null,
    raw_text:(md||j.press_summary||'').slice(0,8000),url:j.url||null,pub_date:j.pub_date||null,
    start_date:j.pub_date||null,phase:'UNKNOWN',indication:null,all_conditions:[],
    sponsor_name:null,sponsor_type:'other',source:'press/'+siteFrom(j.url||''),status:'new'}};
});`;

const BUILD_ROW = `const crypto=require('crypto');
function normSponsor(n){if(!n)return'';return String(n).toLowerCase().replace(/\\b(inc|llc|ltd|co|corp|company|gmbh|sa|plc|pharmaceuticals?|pharma|therapeutics|biosciences?|labs?|limited)\\b/g,'').replace(/[^a-z0-9]/g,'').trim();}
function normIndication(s){if(!s)return'';return String(s).toLowerCase().replace(/[^a-z0-9]/g,'');}
function month(d){if(!d)return'';return String(d).slice(0,7);}
return $input.all().map((item)=>{
  const t=item.json;
  const sn=normSponsor(t.sponsor_name);
  const dedup_key=t.nct_id?String(t.nct_id).toUpperCase():'h_'+crypto.createHash('sha1').update([sn,(t.phase||'').toUpperCase(),normIndication(t.indication),month(t.start_date||t.study_first_post_date)].join('|')).digest('hex').slice(0,16);
  const fuzzy_bucket=normIndication(t.indication)+'|'+month(t.start_date||t.study_first_post_date);
  const now=new Date().toISOString();
  const row={
    nct_id:t.nct_id||'', sponsor_name:t.sponsor_name||'', sponsor_domain:t.sponsor_domain||'',
    phase:t.phase||'', indication:t.indication||'', therapeutic_area:t.therapeutic_area||'',
    sponsor_type:t.sponsor_type||'', overall_status:t.overall_status||'',
    icp_fit_score:t.icp_fit_score==null?'':t.icp_fit_score, confidence:t.confidence==null?'':t.confidence,
    status:t.status||'', source:t.source||'',
    contact_first_name:t.contact_first_name||'', contact_last_name:t.contact_last_name||'',
    contact_title:t.contact_title||'', contact_email:t.contact_email||'', enrichment_source:t.enrichment_source||'',
    persona:t.persona||'', outreach_status:t.outreach_status||'',
    hubspot_company_id:t.hubspot_company_id||'', hubspot_contact_id:t.hubspot_contact_id||'',
    personalized_opener:t.personalized_opener||'', review_reason:t._review_reason||'',
    first_seen_at:now, last_run_at:now, dedup_key
  };
  return {json:row};
});`;

const PREP_HS = `const t=$json;
const phase=(t.phase||'').replace('_','/');
const subject='Recruitment timing for your '+phase+' '+(t.indication||'trial')+' trial';
const opener=t.personalized_opener||'';
const html='<p>'+opener+'</p><p>ClientCo helps sponsors hit enrollment timelines for hard-to-recruit indications, including the underserved populations that usually slow trials down. Worth a 15-minute call to see if there is a fit?</p><p>Best,<br/>Ahmed @ ClientCo</p><hr/><p style="font-size:12px;color:#888">ClientCo, 123 Market St, Philadelphia, PA 19106, USA. You are receiving this as a clinical-operations contact at '+(t.sponsor_name||'your organization')+'. Reply STOP to unsubscribe.</p>';
const task_subject='Review and approve outreach: '+(t.nct_id||t.dedup_key||'')+' ('+(t.sponsor_name||'')+')';
const task_body='Agent ICP score '+t.icp_fit_score+' (confidence '+t.confidence+'). Opener: '+opener+' | Approve: set outreach_status=approved. Reject/correct: set agent_classification_override with the reason.';
return {json:{...t, render_subject:subject, render_html:html, task_subject, task_body}};`;

const COMPANY_DECIDE = `const search=$json; const t=$('Prep HS').item.json;
const found=(search.results && search.results.length)?search.results[0].id:null;
return {json:{...t, company_id:found, needs_company_create:!found}};`;

const CAP_COMPANY_CREATED = `const t=$('Company Decide').item.json;
return {json:{...t, company_id:$json.id}};`;

const CAP_COMPANY_UPDATED = `return {json:$('Company Decide').item.json};`;

const CAP_CONTACT = `const p=$('Company Merge').item.json;
const id=($json.results && $json.results[0]) ? $json.results[0].id : ($json.id||null);
return {json:{...p, contact_id:id}};`;

const BUILD_TOUCH_TASKS = `const c=$('Cap Contact').item.json;
const seq=Array.isArray(c.outreach_sequence)?c.outreach_sequence:[];
const now=Date.now();
const inputs=seq.map((touch,i)=>({
  properties:{
    hs_timestamp:new Date(now+((touch.day!=null?touch.day:i*5))*86400000).toISOString(),
    hs_task_subject:'Outreach Touch '+(i+1)+' (Day '+(touch.day)+', '+(touch.channel||'email')+'): '+(c.nct_id||c.dedup_key||''),
    hs_task_body:touch.message||'', hs_task_status:'NOT_STARTED', hs_task_priority:'LOW', hs_task_type:'TODO'
  },
  associations:[{to:{id:c.contact_id},types:[{associationCategory:'HUBSPOT_DEFINED',associationTypeId:204}]}]
}));
return {json:{...c, touch_count:inputs.length, batch_body:{inputs}}};`;

const CAP_CRM = `const c=$('Cap Contact').item.json;
return {json:{...c, hubspot_company_id:c.company_id||'', hubspot_contact_id:c.contact_id, outreach_status:'awaiting_approval', status:'pushed'}};`;

const CAP_COMPANY_ONLY = `return $input.all().map((i)=>({json:{...i.json, hubspot_company_id:i.json.company_id||'', hubspot_contact_id:'', outreach_status:'needs_contact', status:'company_no_contact', _route:'review', _review_reason:i.json._review_reason||'no_contact_found'}}));`;

const FILTER_REVIEW = `return $input.all().filter((i)=>['review','dropped','company_no_contact','not_target'].includes(i.json.status));`;

const BUILD_REVIEW_ROW = `return $input.all().map((i)=>{const t=i.json;return {json:{
  flagged_at:new Date().toISOString(), nct_id:t.nct_id||'', source:t.source||'', sponsor_name:t.sponsor_name||'',
  phase:t.phase||'', indication:t.indication||'', icp_fit_score:t.icp_fit_score==null?'':t.icp_fit_score,
  confidence:t.confidence==null?'':t.confidence, route:t.status||'', review_reason:t.review_reason||'',
  personalized_opener:t.personalized_opener||''}};});`;

// --- node + connection helpers ---
let X = -600;
const node = (name, type, typeVersion, parameters, extra = {}) => ({
  parameters, id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, type, typeVersion,
  position: [(X += 220), 0], ...extra,
});

const nodes = [
  node("Webhook Test", "n8n-nodes-base.webhook", 2, { httpMethod: "GET", path: "ctgov-test", responseMode: "responseNode", options: {} }),
  node("Manual Trigger", "n8n-nodes-base.manualTrigger", 1, {}),
  node("Schedule Daily 7am", "n8n-nodes-base.scheduleTrigger", 1.2, { rule: { interval: [{ field: "cronExpression", expression: "0 7 * * *" }] } }),
  node("CT.gov Fetch", "n8n-nodes-base.httpRequest", 4.2, {
    url: "https://clinicaltrials.gov/api/v2/studies",
    sendQuery: true,
    queryParameters: { parameters: [
      { name: "filter.overallStatus", value: "NOT_YET_RECRUITING,RECRUITING" },
      { name: "query.term", value: "AREA[StudyType]INTERVENTIONAL" },
      { name: "sort", value: "StudyFirstPostDate:desc" },
      { name: "fields", value: "NCTId,BriefTitle,BriefSummary,Phase,Condition,LeadSponsorName,LeadSponsorClass,OverallStatus,StudyFirstPostDate,StartDate" },
      { name: "pageSize", value: "8" },
    ] },
    options: { response: { response: { neverError: false } } },
  }, { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }),
  node("CT.gov Fetch Industry", "n8n-nodes-base.httpRequest", 4.2, {
    url: "https://clinicaltrials.gov/api/v2/studies",
    sendQuery: true,
    queryParameters: { parameters: [
      { name: "filter.overallStatus", value: "NOT_YET_RECRUITING,RECRUITING" },
      { name: "query.term", value: "AREA[StudyType]INTERVENTIONAL" },
      { name: "filter.advanced", value: "AREA[LeadSponsorClass]INDUSTRY" },
      { name: "sort", value: "StudyFirstPostDate:desc" },
      { name: "fields", value: "NCTId,BriefTitle,BriefSummary,Phase,Condition,LeadSponsorName,LeadSponsorClass,OverallStatus,StudyFirstPostDate,StartDate" },
      { name: "pageSize", value: "8" },
    ] },
    options: { response: { response: { neverError: false } } },
  }, { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }),
  node("Map Trials", "n8n-nodes-base.code", 2, { jsCode: MAP_TRIALS }),
  // FierceBiotech started returning 403 to all automated fetches (checked 2026-12-07), so the second press source is
  // PR Newswire's clinical-trials feed. Both feed nodes continue on error so one dead feed never stops a run.
  node("RSS PRN Clinical Trials", "n8n-nodes-base.rssFeedRead", 1.1, { url: "https://www.prnewswire.com/rss/health-latest-news/clinical-trials-medical-discoveries-list.rss", options: {} }, { onError: "continueRegularOutput" }),
  node("RSS PRNewswire", "n8n-nodes-base.rssFeedRead", 1.1, { url: "https://www.prnewswire.com/rss/health-latest-news/health-latest-news-list.rss", options: {} }, { onError: "continueRegularOutput" }),
  node("Filter Press", "n8n-nodes-base.code", 2, { jsCode: FILTER_PRESS }),
  node("Firecrawl Scrape", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.firecrawl.dev/v1/scrape",
    authentication: "genericCredentialType",
    genericAuthType: "httpHeaderAuth",
    sendBody: true,
    specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ url: $json.url, formats: ['markdown'], onlyMainContent: true }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.firecrawl }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("Map Press", "n8n-nodes-base.code", 2, { jsCode: MAP_PRESS }),
  node("Merge Sources", "n8n-nodes-base.merge", 3, { mode: "append", numberInputs: 2 }),
  node("Build Claude Request", "n8n-nodes-base.code", 2, { jsCode: BUILD_REQUEST }),
  node("Claude Classify", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.anthropic.com/v1/messages",
    authentication: "genericCredentialType",
    genericAuthType: "httpHeaderAuth",
    sendHeaders: true,
    headerParameters: { parameters: [
      { name: "anthropic-version", value: "2023-06-01" },
      { name: "content-type", value: "application/json" },
    ] },
    sendBody: true,
    specifyBody: "json",
    jsonBody: "={{ JSON.stringify($json.claude_body) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.anthropic }, retryOnFail: true, maxTries: 3, waitBetweenTries: 3000 }),
  node("Parse + Route", "n8n-nodes-base.code", 2, { jsCode: PARSE_ROUTE }),
  node("Derive Domain", "n8n-nodes-base.code", 2, { jsCode: DERIVE_DOMAIN }),
  node("Hunter Search", "n8n-nodes-base.httpRequest", 4.2, {
    method: "GET",
    url: "https://api.hunter.io/v2/domain-search",
    sendQuery: true,
    queryParameters: { parameters: [
      { name: "company", value: "={{ $json.hunter_company || $json.sponsor_name }}" },
      { name: "limit", value: "10" },
      // The free plan returns 10 emails per search. At a large sponsor an unfiltered 10 is a random sample of
      // thousands, so narrow to senior people in the departments where clinical-ops titles sit.
      { name: "seniority", value: "senior,executive" },
      { name: "department", value: "health,research,operations" },
    ] },
    authentication: "genericCredentialType", genericAuthType: "httpQueryAuth",
    options: {},
  }, { credentials: { httpQueryAuth: CRED.hunter }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("Resolve Contact", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: RESOLVE_CONTACT }),
  node("Is Classified", "n8n-nodes-base.if", 2, {
    conditions: {
      options: { caseSensitive: true, leftValue: "", typeValidation: "loose" },
      combinator: "and",
      conditions: [{ id: "c1", leftValue: "={{ $json._route }}", rightValue: "classified", operator: { type: "string", operation: "equals" } }],
    },
    options: {},
  }),
  node("Prep HS", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: PREP_HS }),
  node("HS Company Search", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.hubapi.com/crm/v3/objects/companies/search",
    authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ filterGroups: [{ filters: [{ propertyName: 'domain', operator: 'EQ', value: $json.sponsor_domain || 'no-domain.invalid' }] }], properties: ['domain','name'], limit: 1 }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("Company Decide", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: COMPANY_DECIDE }),
  node("IF Company", "n8n-nodes-base.if", 2, {
    conditions: {
      options: { caseSensitive: true, leftValue: "", typeValidation: "loose" },
      combinator: "and",
      conditions: [{ id: "cc", leftValue: "={{ $json.needs_company_create }}", rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
    },
    options: {},
  }),
  node("HS Company Create", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.hubapi.com/crm/v3/objects/companies",
    authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ properties: { name: $json.sponsor_name || 'Unknown Sponsor', domain: $json.sponsor_domain || '', trial_nct_id: $json.nct_id || '', trial_phase: $json.phase || '', trial_indication: $json.indication || '', trial_status: $json.status || '', icp_fit_score: String($json.icp_fit_score), classification_confidence: String($json.confidence), signal_source: $json.source || '' } }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 }),
  node("Cap Company Created", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: CAP_COMPANY_CREATED }),
  node("HS Company Update", "n8n-nodes-base.httpRequest", 4.2, {
    method: "PATCH",
    url: "=https://api.hubapi.com/crm/v3/objects/companies/{{ $json.company_id }}",
    authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ properties: { name: $json.sponsor_name || 'Unknown Sponsor', trial_nct_id: $json.nct_id || '', trial_phase: $json.phase || '', trial_indication: $json.indication || '', trial_status: $json.status || '', icp_fit_score: String($json.icp_fit_score), classification_confidence: String($json.confidence), signal_source: $json.source || '' } }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("Cap Company Updated", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: CAP_COMPANY_UPDATED }),
  node("Company Merge", "n8n-nodes-base.merge", 3, { mode: "append", numberInputs: 2 }),
  node("IF Contact Found", "n8n-nodes-base.if", 2, {
    conditions: {
      options: { caseSensitive: true, leftValue: "", typeValidation: "loose" },
      combinator: "and",
      conditions: [{ id: "cf", leftValue: "={{ $json.contact_found }}", rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
    },
    options: {},
  }),
  node("Cap Company Only", "n8n-nodes-base.code", 2, { jsCode: CAP_COMPANY_ONLY }),
  node("HS Contact Upsert", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.hubapi.com/crm/v3/objects/contacts/batch/upsert",
    authentication: "genericCredentialType",
    genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ inputs: [{ idProperty: 'email', id: $json.contact_email, properties: { email: $json.contact_email, firstname: $json.contact_first_name, lastname: $json.contact_last_name, jobtitle: $json.contact_title, agent_opener: $json.personalized_opener, outreach_status: 'awaiting_approval', trial_nct_id: $json.nct_id || '', trial_phase: $json.phase || '', trial_indication: $json.indication || '', icp_fit_score: String($json.icp_fit_score) } }] }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }),
  node("Cap Contact", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: CAP_CONTACT }),
  node("HS Associate", "n8n-nodes-base.httpRequest", 4.2, {
    method: "PUT",
    url: "=https://api.hubapi.com/crm/v4/objects/contacts/{{ $json.contact_id }}/associations/default/companies/{{ $json.company_id }}",
    authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("HS Note", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.hubapi.com/crm/v3/objects/notes",
    authentication: "genericCredentialType",
    genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ properties: { hs_timestamp: new Date().toISOString(), hs_note_body: '<b>DRAFT first-touch (awaiting BDR approval)</b><br/><b>Subject:</b> ' + $('Cap Contact').item.json.render_subject + '<br/><br/>' + $('Cap Contact').item.json.render_html }, associations: [{ to: { id: $('Cap Contact').item.json.contact_id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] }] }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 }),
  node("HS Task", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.hubapi.com/crm/v3/objects/tasks",
    authentication: "genericCredentialType",
    genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify({ properties: { hs_timestamp: new Date(Date.now() + 86400000).toISOString(), hs_task_subject: $('Cap Contact').item.json.task_subject, hs_task_body: $('Cap Contact').item.json.task_body, hs_task_status: 'NOT_STARTED', hs_task_priority: ($('Cap Contact').item.json.icp_fit_score >= 80 ? 'HIGH' : 'MEDIUM'), hs_task_type: 'TODO' }, associations: [{ to: { id: $('Cap Contact').item.json.contact_id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 204 }] }] }) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000 }),
  node("Build Touch Tasks", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: BUILD_TOUCH_TASKS }),
  node("HS Tasks Batch", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST",
    url: "https://api.hubapi.com/crm/v3/objects/tasks/batch/create",
    authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json",
    jsonBody: "={{ JSON.stringify($json.batch_body) }}",
    options: {},
  }, { credentials: { httpHeaderAuth: CRED.hubspot }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("Cap CRM", "n8n-nodes-base.code", 2, { mode: "runOnceForEachItem", jsCode: CAP_CRM }),
  node("Final Merge", "n8n-nodes-base.merge", 3, { mode: "append", numberInputs: 3 }),
  node("Build Sheet Row", "n8n-nodes-base.code", 2, { jsCode: BUILD_ROW }),
  node("Write Trials", "n8n-nodes-base.googleSheets", 4.5, {
    operation: "appendOrUpdate",
    documentId: { __rl: true, value: SHEET_ID, mode: "id" },
    sheetName: { __rl: true, value: "Trials", mode: "name" },
    columns: {
      mappingMode: "autoMapInputData",
      matchingColumns: ["dedup_key"],
      schema: [],
      attemptToConvertTypes: false,
      convertFieldsToString: true,
    },
    options: {},
  }, { credentials: { googleSheetsOAuth2Api: CRED.sheets }, retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 }),
  node("Filter Needs Review", "n8n-nodes-base.code", 2, { jsCode: FILTER_REVIEW }),
  node("Build Review Row", "n8n-nodes-base.code", 2, { jsCode: BUILD_REVIEW_ROW }),
  node("Write Review", "n8n-nodes-base.googleSheets", 4.5, {
    operation: "append",
    documentId: { __rl: true, value: SHEET_ID, mode: "id" },
    sheetName: { __rl: true, value: "Review", mode: "name" },
    columns: { mappingMode: "autoMapInputData", schema: [], attemptToConvertTypes: false, convertFieldsToString: true },
    options: {},
  }, { credentials: { googleSheetsOAuth2Api: CRED.sheets }, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, onError: "continueRegularOutput" }),
  node("Respond", "n8n-nodes-base.respondToWebhook", 1.1, { respondWith: "allIncomingItems", options: {} }),
];

const to = (node, index = 0) => ({ node, type: "main", index });
const fanOut = ["CT.gov Fetch", "CT.gov Fetch Industry", "RSS PRN Clinical Trials", "RSS PRNewswire"].map((n) => to(n));
const connections = {
  "Webhook Test": { main: [fanOut] },
  "Manual Trigger": { main: [fanOut] },
  "Schedule Daily 7am": { main: [fanOut] },
  "CT.gov Fetch": { main: [[to("Map Trials")]] },
  "CT.gov Fetch Industry": { main: [[to("Map Trials")]] },
  "RSS PRN Clinical Trials": { main: [[to("Filter Press")]] },
  "RSS PRNewswire": { main: [[to("Filter Press")]] },
  "Filter Press": { main: [[to("Firecrawl Scrape")]] },
  "Firecrawl Scrape": { main: [[to("Map Press")]] },
  "Map Trials": { main: [[to("Merge Sources", 0)]] },
  "Map Press": { main: [[to("Merge Sources", 1)]] },
  "Merge Sources": { main: [[to("Build Claude Request")]] },
  "Build Claude Request": { main: [[to("Claude Classify")]] },
  "Claude Classify": { main: [[to("Parse + Route")]] },
  "Parse + Route": { main: [[to("Is Classified")]] },
  "Is Classified": { main: [[to("Derive Domain")], [to("Final Merge", 2)]] },
  "Derive Domain": { main: [[to("Hunter Search")]] },
  "Hunter Search": { main: [[to("Resolve Contact")]] },
  "Resolve Contact": { main: [[to("Prep HS")]] },
  "Prep HS": { main: [[to("HS Company Search")]] },
  "HS Company Search": { main: [[to("Company Decide")]] },
  "Company Decide": { main: [[to("IF Company")]] },
  "IF Company": { main: [[to("HS Company Create")], [to("HS Company Update")]] },
  "HS Company Create": { main: [[to("Cap Company Created")]] },
  "Cap Company Created": { main: [[to("Company Merge", 0)]] },
  "HS Company Update": { main: [[to("Cap Company Updated")]] },
  "Cap Company Updated": { main: [[to("Company Merge", 1)]] },
  "Company Merge": { main: [[to("IF Contact Found")]] },
  "IF Contact Found": { main: [[to("HS Contact Upsert")], [to("Cap Company Only")]] },
  "Cap Company Only": { main: [[to("Final Merge", 1)]] },
  "HS Contact Upsert": { main: [[to("Cap Contact")]] },
  "Cap Contact": { main: [[to("HS Associate")]] },
  "HS Associate": { main: [[to("HS Note")]] },
  "HS Note": { main: [[to("HS Task")]] },
  "HS Task": { main: [[to("Build Touch Tasks")]] },
  "Build Touch Tasks": { main: [[to("HS Tasks Batch")]] },
  "HS Tasks Batch": { main: [[to("Cap CRM")]] },
  "Cap CRM": { main: [[to("Final Merge", 0)]] },
  "Final Merge": { main: [[to("Build Sheet Row")]] },
  "Build Sheet Row": { main: [[to("Write Trials")]] },
  "Write Trials": { main: [[to("Filter Needs Review")]] },
  "Filter Needs Review": { main: [[to("Build Review Row")]] },
  "Build Review Row": { main: [[to("Write Review")]] },
  "Write Review": { main: [[to("Respond")]] },
};

// Canvas layout: x by longest-path depth from the triggers, y spread per column, so branches are
// visible instead of all 45 nodes sitting on one line. Purely cosmetic, no effect on execution.
{
  const children = {}, indeg = {};
  for (const n of nodes) { children[n.name] = []; indeg[n.name] = 0; }
  for (const [from, o] of Object.entries(connections))
    for (const outs of o.main) for (const c of outs || []) { children[from].push(c.node); indeg[c.node]++; }
  const depth = {}, order = [];
  const queue = nodes.filter((n) => indeg[n.name] === 0).map((n) => n.name);
  for (const r of queue) depth[r] = 0;
  const left = { ...indeg };
  while (queue.length) {
    const cur = queue.shift(); order.push(cur);
    for (const ch of children[cur]) {
      depth[ch] = Math.max(depth[ch] ?? 0, depth[cur] + 1);
      if (--left[ch] === 0) queue.push(ch);
    }
  }
  const cols = {};
  for (const name of order) (cols[depth[name]] ||= []).push(name);
  const byName = Object.fromEntries(nodes.map((n) => [n.name, n]));
  for (const [d, names] of Object.entries(cols))
    names.forEach((name, k) => { byName[name].position = [d * 240, Math.round((k - (names.length - 1) / 2) * 200)]; });
}

const workflow = { name: "Clinical Trial LeadGen - BUILD", settings: { executionOrder: "v1", errorWorkflow: "Z4QHwV2Tfw7dwZLm" }, nodes, connections };
fs.writeFileSync(new URL("../workflows/main-pipeline.json", import.meta.url), JSON.stringify(workflow, null, 2));
console.log("wrote workflows/main-pipeline.json with", nodes.length, "nodes");
