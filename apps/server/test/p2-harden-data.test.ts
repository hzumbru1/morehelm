import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import { AcpHarness } from '../src/acp/acp.js'
import { markdownToPdf, slidesToPdf, MAX_EXPORT_SLIDES } from '../src/artifact-export.js'
import { writeAudit } from '../src/audit.js'
import { createShareeEventRedactor } from '../src/computer-use.js'
import { coldArchiveConversation, withConversationWorkHold } from '../src/conversation-cold-archive.js'
import { newId, nowIso, repairLegacyRowsV42, withTransaction, type Db } from '../src/db.js'
import { buildGitChildEnv } from '../src/device/git-local.js'
import { invalidateSiemConfigCache, stopSiemDeliveryQueue } from '../src/org-governance.js'
import { reconcileResearchRuns } from '../src/research.js'
import { applyMessageTruncation, planMessageTruncation } from '../src/routes/conversations.js'
import { EphemeralEventBuffer, EPHEMERAL_REPLAY_TRUNCATION_MARKER } from '../src/routes/ephemeral.js'
import { createTestDb } from './helpers/db.js'
const FIXTURE=fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs',import.meta.url))
const cmd=(s:string)=>`"${process.execPath}" "${FIXTURE}" --scenario=${s}`
const OLD=new Date(Date.now()-60*86400000).toISOString()
async function seed(db:Db){
 const org=newId(),user=newId(),dev=newId(),conv=newId()
 await db.run('INSERT INTO orgs (id,name,slug,created_at) VALUES ($1,$2,$3,$4)',[org,'O',`o-${org.slice(0,8)}`,OLD])
 await db.run('INSERT INTO users (id,email,name,password_hash,created_at) VALUES ($1,$2,$3,$4,$5)',[user,`${user}@x.com`,'A','x',OLD])
 await db.run('INSERT INTO memberships (org_id,user_id,role) VALUES ($1,$2,$3)',[org,user,'owner'])
 await db.run(`INSERT INTO devices (id,org_id,owner_user_id,name,kind,status,capabilities_json,created_at) VALUES ($1,$2,$3,'M','local','online','[]',$4)`,[dev,org,user,OLD])
 await db.run(`INSERT INTO conversations (id,org_id,user_id,device_id,harness,title,created_at,updated_at) VALUES ($1,$2,$3,$4,'mock','T',$5,$5)`,[conv,org,user,dev,OLD])
 return {org,user,dev,conv}
}
async function msg(db:Db,conv:string,role='user',content='hi',at=OLD){const id=newId();await db.run('INSERT INTO messages (id,conversation_id,role,content,created_at) VALUES ($1,$2,$3,$4,$5)',[id,conv,role,content,at]);return id}

describe('export budgets',()=>{
 it('1MB separators stay bounded',async()=>{
  const pdf=await slidesToPdf('x\n\n---\n\n'.repeat(120000))
  const pages=(pdf.toString('latin1').match(/\/Type \/Page[^s]/g)??[]).length
  expect(pdf.length).toBeLessThan(2_000_000); expect(pages).toBeLessThanOrEqual(MAX_EXPORT_SLIDES+2)
 })
 it('heading flood bounded',async()=>{const pdf=await markdownToPdf('# a\n'.repeat(250000));expect(pdf.length).toBeLessThan(2_000_000)})
})
describe('cold holds and history',()=>{
 it('hold blocks archival; research/finished stay hot',async()=>{
  const db=await createTestDb();try{const s=await seed(db);await msg(db,s.conv)
   const fin=newId();await db.run(`INSERT INTO finished_runs (id,org_id,conversation_id,device_id,user_id,harness,started_at,finished_at,outcome) VALUES ($1,$2,$3,$4,$5,'mock',$6,$6,'completed')`,[fin,s.org,s.conv,s.dev,s.user,OLD])
   await db.run(`INSERT INTO research_runs (id,org_id,user_id,device_id,conversation_id,topic,depth,status,created_at,finished_at,run_id) VALUES ($1,$2,$3,$4,$5,'t','standard','completed',$6,$6,$7)`,[newId(),s.org,s.user,s.dev,s.conv,OLD,fin])
   const opts={cutoff:nowIso(),retentionDays:30}
   await withConversationWorkHold(db,s.org,s.conv,async()=>{expect(await coldArchiveConversation(db,s.org,s.conv,opts)).toBeNull();expect(await db.all('SELECT id FROM messages')).toHaveLength(1)})
   expect(await coldArchiveConversation(db,s.org,s.conv,opts)).toBeTruthy()
   expect(await db.all('SELECT id FROM messages')).toHaveLength(0)
   expect(await db.all('SELECT id FROM finished_runs')).toHaveLength(1)
   expect(await db.all('SELECT id FROM research_runs')).toHaveLength(1)
  }finally{await db.close()}
 })
 it('truncation recheck rejects messages added after plan',async()=>{
  const db=await createTestDb();try{const s=await seed(db);const m=await msg(db,s.conv);const plan=await planMessageTruncation(db,s.org,s.conv,m);await msg(db,s.conv,'assistant','late')
   await expect(withTransaction(db,tx=>applyMessageTruncation(tx,s.org,s.conv,plan))).rejects.toThrow(/changed/)
   expect(await db.all('SELECT id FROM messages')).toHaveLength(2)}finally{await db.close()}
 })
 it('late finished row repairs interrupted research',async()=>{
  const db=await createTestDb();try{const s=await seed(db);const a=await msg(db,s.conv,'assistant','# Report\n\nDone');const fin=newId(),rid=newId()
   await db.run(`INSERT INTO finished_runs (id,org_id,conversation_id,device_id,user_id,harness,started_at,finished_at,outcome,assistant_message_id) VALUES ($1,$2,$3,$4,$5,'mock',$6,$6,'completed',$7)`,[fin,s.org,s.conv,s.dev,s.user,OLD,a])
   await db.run(`INSERT INTO research_runs (id,org_id,user_id,device_id,conversation_id,topic,depth,status,error,created_at,run_id) VALUES ($1,$2,$3,$4,$5,'t','standard','failed','interrupted by hub restart',$6,$7)`,[rid,s.org,s.user,s.dev,s.conv,OLD,fin])
   await reconcileResearchRuns(db,{orgId:s.org})
   expect(await db.get('SELECT status FROM research_runs WHERE id=$1',[rid])).toMatchObject({status:'completed'})}finally{await db.close()}
 })
})
describe('agent',()=>{
 it('slow cancel still records usage',async()=>{
  const ev:StreamEvent[]=[];const h=new AcpHarness({command:cmd('cancel-usage-slow')});let done=false
  await h.start({conversationId:'c',text:'x'},e=>{ev.push(e);if(!done&&e.type==='message.delta'){done=true;h.cancel()}})
  expect(ev).toContainEqual(expect.objectContaining({type:'usage'}))
 })
 it('prepare catches deleted model before prompt',async()=>{
  const h=new AcpHarness({command:cmd('happy')})
  await expect(h.prepare({conversationId:'c',text:'x',model:'gone/model'},()=>{})).rejects.toThrow()
 })
})
describe('siem/audit',()=>{
 it('enqueue is awaited and concurrent order is call order',async()=>{
  const db=await createTestDb();try{const s=await seed(db)
   await db.run(`INSERT INTO org_governance_policies (org_id,siem_webhook_url,updated_at) VALUES ($1,'http://127.0.0.1:1/hook',$2)`,[s.org,nowIso()]);invalidateSiemConfigCache(s.org)
   await Promise.all(Array.from({length:8},(_,i)=>writeAudit(db,{orgId:s.org,action:`a.${i}`})))
   const rows=await db.all<{body:string}>('SELECT body FROM siem_outbox ORDER BY seq ASC')
   expect(rows.map(r=>(JSON.parse(r.body) as any).action)).toEqual(Array.from({length:8},(_,i)=>`a.${i}`))
  }finally{stopSiemDeliveryQueue(db);await db.close()}
 })
})
describe('bounds and lows',()=>{
 it('ephemeral buffer bytes, marker, terminal',()=>{
  const b=new EphemeralEventBuffer(1000,100000)
  for(let i=0;i<200;i++)b.push({type:'tool.result',id:String(i),ok:true,result:'x'.repeat(50000)})
  b.push({type:'usage',usage:{inputTokens:1,outputTokens:2,cacheReadTokens:0,cacheWriteTokens:0,contextUsed:0,durationMs:1,ttftMs:0}});b.push({type:'done'})
  expect(JSON.stringify(b.events).length).toBeLessThan(130000)
  expect(JSON.stringify(b.events)).toContain(EPHEMERAL_REPLAY_TRUNCATION_MARKER)
  expect(b.events.at(-1)).toEqual({type:'done'});expect(b.events.some(e=>e.type==='usage')).toBe(true)
 })
 it('redactor title names and option labels',()=>{
  const r=createShareeEventRedactor()
  expect(r({type:'tool.call',id:'1',name:'Desktop Type: hunter2',args:{text:'hunter2'}})).toMatchObject({name:'desktop_type'})
  const p=r({type:'permission.request',id:'2',tool:'desktop.type',options:[{id:'a',label:'Type hunter2'}],args:{text:'hunter2'}})
  expect(JSON.stringify(p)).not.toContain('hunter2')
 })
 it('git reads disable fsmonitor/hooks',()=>{
  const e=buildGitChildEnv({},'read');expect(Object.values(e)).toContain('core.fsmonitor');expect(Object.values(e)).toContain('core.hooksPath')
 })
 it('v42 cutoff pauses legacy memory, keeps reapproval',async()=>{
  const db=await createTestDb();try{const s=await seed(db);const cut='2026-01-01T00:00:00.000Z'
   for(const [id,at] of [[newId(),'2025-01-01T00:00:00.000Z'],[newId(),'2026-06-01T00:00:00.000Z']] as const)
    await db.run(`INSERT INTO user_memories (id,org_id,user_id,content,source,enabled,created_at,updated_at) VALUES ($1,$2,$3,'x','assistant',1,$4,$4)`,[id,s.org,s.user,at])
   await repairLegacyRowsV42(db,new Date(),cut)
   const rows=await db.all<{enabled:number}>('SELECT enabled FROM user_memories ORDER BY created_at');expect(rows.map(r=>r.enabled)).toEqual([0,1])}finally{await db.close()}
 })
})
