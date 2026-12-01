import {EventEmitter} from 'events';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {randomUUID} from 'crypto';
import {AgentOrchestrationRuntime} from '../../../src/orchestration/runtime';
import {SessionStore} from '../../../src/session/store';
import {HistoryDB} from '../../../src/history/db';
import type {SessionProcess} from '../../../src/session/process';
import type {AgentConfig,GatewayConfig} from '../../../src/types';
import {UNREADABLE_DISPLAY_NOTICE} from '../../../src/orchestration/speech';

// #704: an automatic task-report turn that declares nothing new must publish nothing,
// instead of the "could not produce a readable reply" notice in chat and voice.
type Case = {
  name: string; reply: string; turn?: 'notification' | 'user' | 'question-review'; mixed?: boolean; failed?: boolean;
  expected: string; silent: boolean; schemaCode?: string; noReportEvent?: boolean;
};
const cases: Case[] = [
  // Real payloads from the reported occurrences.
  {name:'notify_user false (2026-12-01 race)',reply:'{"display_text":"","notify_user":false,"spoken_text":""}',expected:'',silent:true},
  {name:'notify_user false, keys reordered, no spoken_text',reply:'{"notify_user":false,"display_text":""}',expected:'',silent:true},
  // A bare empty reply is silenced, but stays visible to operators as a schema warning.
  {name:'empty reply with follow_up none (2026-10-28)',reply:'{"display_text":"","follow_up":"none"}',expected:'',silent:true,schemaCode:'RESPONSE_DISPLAY_EMPTY'},
  {name:'fenced empty reply',reply:'```json\n{"display_text":"","follow_up":"none"}\n```',expected:'',silent:true,schemaCode:'RESPONSE_DISPLAY_EMPTY'},
  // A failure is always news: it is never silenced.
  {name:'failed task report is never silenced',reply:'{"display_text":"","notify_user":false}',failed:true,expected:UNREADABLE_DISPLAY_NOTICE,silent:false,schemaCode:'RESPONSE_DISPLAY_EMPTY'},
  // A display_text streams live, so it is published rather than withdrawn.
  {name:'notify_user false with a display_text is published',reply:'{"notify_user":false,"display_text":"Already reported."}',expected:'Already reported.',silent:false},
  {name:'mixed batch: supervised running + terminal task (2026-11-19)',reply:'{"display_text":"","notify_user":false,"spoken_text":""}',mixed:true,expected:'',silent:true},
  // Guards: real failures and real reports are unchanged.
  {name:'truncated payload stays loud',reply:'{"display_text":"ab',expected:UNREADABLE_DISPLAY_NOTICE,silent:false,schemaCode:'RESPONSE_PAYLOAD_UNREADABLE'},
  {name:'empty reply with an unknown key stays loud',reply:'{"display_text":"","extra":1}',expected:UNREADABLE_DISPLAY_NOTICE,silent:false,schemaCode:'RESPONSE_DISPLAY_EMPTY'},
  {name:'notify_user true report is published',reply:'{"notify_user":true,"display_text":"Build finished.","follow_up":"asks_user"}',expected:'Build finished.',silent:false},
  {name:'wording alone never silences',reply:'{"display_text":"Nothing new to report."}',expected:'Nothing new to report.',silent:false},
  {name:'prose streamed before the payload is published',reply:'Already covered above.\n{"display_text":"","notify_user":false}',expected:'Already covered above.',silent:false,schemaCode:'RESPONSE_DISPLAY_EMPTY'},
  // A question review is silent by design and is no longer recorded as a schema failure (AC14).
  {name:'question review silence is not a schema failure',reply:'{"display_text":""}',turn:'question-review',expected:'',silent:true,noReportEvent:true},
  {name:'user turn keeps today\'s behaviour',reply:'{"display_text":"","notify_user":false}',turn:'user',expected:UNREADABLE_DISPLAY_NOTICE,silent:false,schemaCode:'RESPONSE_DISPLAY_EMPTY'},
];

test.each(cases)('task-report silence: $name', async ({reply,turn='notification',mixed,failed,expected,silent,schemaCode,noReportEvent}) => {
  const root=mkdtempSync(join(tmpdir(),'report-silence-')),dir=join(root,'a'),workspace=join(dir,'workspace');
  mkdirSync(workspace,{recursive:true});writeFileSync(join(workspace,'CLAUDE.md'),'Identity');
  const agent={id:'a',description:'fixture',env:'',workspace,claude:{model:'fixture',extraFlags:[]}} as AgentConfig;
  const gateway={gateway:{orchestration:true,headless:true},agents:[agent]} as GatewayConfig;
  const sessions=new SessionStore(root),history=HistoryDB.forAgent(root,'a'),sid=randomUUID();
  await sessions.ensureApiSession('a','chat',sid);
  let inferenceCalls=0;
  const runtime=await AgentOrchestrationRuntime.open(agent,gateway,dir,sessions,history,{
    createAgentSession:async(_id,profile)=>Object.assign(new EventEmitter(),{runtimeProfile:profile,start:async()=>{},stop:async()=>{},sendMessage:function(this:EventEmitter){
      inferenceCalls++;
      this.emit('output',JSON.stringify({type:'system',subtype:'init',tools:[]}));
      this.emit('output',JSON.stringify({type:'result',result:reply}));
    }}) as unknown as SessionProcess,releaseAgentSession:async()=>{},
  });
  const scope={agentId:'a',agentSessionId:sid,source:'api' as const,accountId:'owner',chatId:'chat',threadKey:'',principalId:'owner'};
  try{
    const input=runtime.store.acceptInput({scope,text:'Build it'}),decision=runtime.decisions.begin(input.conversationId,'owner',[input.inputId]);
    const conversationId=input.conversationId;
    const spawn=(title:string,actionId:string)=>runtime.tasks.spawn({...input,...decision,principalId:'owner',execute:true,writeMemory:false,actionId},{title,instructions:title,targetProfile:'default-worker'});
    const done=spawn('Build','spawn-a');
    const attempt=runtime.tasks.claim(done.taskId)!;
    runtime.tasks.finish(attempt.attemptId,attempt.generation,failed?{type:'failed',failure:{code:'BUILD_FAILED',message:'Build failed',observedAt:Date.now()}}:{type:'completed',result:{summary:'Build finished',artifactIds:[]}});
    if(mixed){
      // A supervised running task next to a terminal one is not a progress review.
      const running=spawn('Watch','spawn-b');runtime.tasks.claim(running.taskId);
      const current=runtime.store.task(running.taskId)!;
      current.state='running';current.supervision={id:'s',reason:'stale_progress',observedAt:Date.now(),message:'stale'};
      runtime.store.transaction(()=>runtime.store.saveTask(current,current.stateVersion));
      runtime.store.run('INSERT INTO notifications(id,conversation_id,task_id,task_state_version,originating_binding_id) VALUES(?,?,?,?,(SELECT binding_id FROM conversation_inputs WHERE id=?)) ON CONFLICT(task_id,task_state_version) DO NOTHING',
        randomUUID(),conversationId,running.taskId,current.stateVersion,input.inputId);
    }
    runtime.decisions.finish(decision,'Working on it');
    runtime.store.run("UPDATE notifications SET status='pending',decision_id=NULL");
    const notification=runtime.store.get('SELECT id FROM notifications WHERE task_id=? ORDER BY task_state_version DESC LIMIT 1',done.taskId)!;
    const heard=jest.fn(),seen=jest.fn(),unsubscribe=runtime.subscribeVoiceResults(sid,'owner',heard);
    const result=await runtime.send({scope,text:'Report the task result',storeUserMessage:turn==='user',...(turn==='notification'?{ingressKey:'notification:'+notification.id}:turn==='question-review'?{ingressKey:'question-review:'+conversationId+':1'}:{})},{execute:false,writeMemory:false},{timeoutMs:3000,onText:seen});
    unsubscribe();
    expect(inferenceCalls).toBe(1);
    expect(result).toBe(expected);
    const events=(type:string)=>runtime.store.all('SELECT payload_json FROM conversation_events WHERE conversation_id=? AND type=?',conversationId,type).map(row=>JSON.parse(String(row.payload_json)).payload);
    const response=runtime.store.get("SELECT id,generated_text,state FROM assistant_responses WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1",conversationId)!;
    expect(response.state).toBe('completed');
    expect(events('response.schema_unstructured').map(event=>event.code)).toEqual(schemaCode?[schemaCode]:[]);
    if(silent){
      expect(response.generated_text).toBe('');
      expect(seen).not.toHaveBeenCalled();
      expect(heard).not.toHaveBeenCalled();
      expect(runtime.store.all('SELECT response_id FROM response_speech WHERE response_id=?',response.id)).toHaveLength(0);
      if(noReportEvent){expect(events('response.report_silent')).toHaveLength(0);return;}
      expect(runtime.store.all("SELECT id FROM notifications WHERE status!='handled'")).toHaveLength(0);
      const [event]=events('response.report_silent');
      expect(event).toMatchObject({responseId:response.id,tasks:expect.arrayContaining([expect.objectContaining({taskId:done.taskId})])});
      expect(events('response.report_silent')).toHaveLength(1);
      expect(runtime.store.task(done.taskId)?.result?.summary).toBe('Build finished');
    }else{
      expect(response.generated_text).toBe(expected);
      expect(events('response.report_silent')).toHaveLength(0);
    }
  }finally{await runtime.close();(history as any).db.close();HistoryDB.evict(root,'a');rmSync(root,{recursive:true,force:true});}
});

// #704 race (2026-12-01): task B ends after the report turn for task A began. The turn shows and
// reports B, so B's notification belongs to that turn instead of waking a second report turn.
test.each([
  {name:'plain report turn claims the late result',user:false,claimed:true},
  {name:'user turn leaves the late result pending',user:true,claimed:false},
])('task-report race: $name', async ({user,claimed}) => {
  const root=mkdtempSync(join(tmpdir(),'report-race-')),dir=join(root,'a'),workspace=join(dir,'workspace');
  mkdirSync(workspace,{recursive:true});writeFileSync(join(workspace,'CLAUDE.md'),'Identity');
  const agent={id:'a',description:'fixture',env:'',workspace,claude:{model:'fixture',extraFlags:[]}} as AgentConfig;
  const gateway={gateway:{orchestration:true,headless:true},agents:[agent]} as GatewayConfig;
  const sessions=new SessionStore(root),history=HistoryDB.forAgent(root,'a'),sid=randomUUID();
  await sessions.ensureApiSession('a','chat',sid);
  let finishLate=()=>{},prompts:string[]=[];
  const runtime=await AgentOrchestrationRuntime.open(agent,gateway,dir,sessions,history,{
    createAgentSession:async(_id,profile)=>{finishLate();return Object.assign(new EventEmitter(),{runtimeProfile:profile,start:async()=>{},stop:async()=>{},sendMessage:function(this:EventEmitter,prompt:string){
      prompts.push(prompt);
      this.emit('output',JSON.stringify({type:'system',subtype:'init',tools:[]}));
      this.emit('output',JSON.stringify({type:'result',result:'{"display_text":"Both builds finished.","follow_up":"none"}'}));
    }}) as unknown as SessionProcess;},releaseAgentSession:async()=>{},
  });
  const scope={agentId:'a',agentSessionId:sid,source:'api' as const,accountId:'owner',chatId:'chat',threadKey:'',principalId:'owner'};
  try{
    const input=runtime.store.acceptInput({scope,text:'Build both'}),decision=runtime.decisions.begin(input.conversationId,'owner',[input.inputId]);
    const spawn=(title:string,actionId:string)=>runtime.tasks.spawn({...input,...decision,principalId:'owner',execute:true,writeMemory:false,actionId},{title,instructions:title,targetProfile:'default-worker'});
    const a=spawn('Build A','spawn-a'),b=spawn('Build B','spawn-b');
    const attemptA=runtime.tasks.claim(a.taskId)!,attemptB=runtime.tasks.claim(b.taskId)!;
    runtime.tasks.finish(attemptA.attemptId,attemptA.generation,{type:'completed',result:{summary:'A done',artifactIds:[]}});
    runtime.decisions.finish(decision,'Working on it');
    runtime.store.run("UPDATE notifications SET status='handled' WHERE task_id=? AND task_state_version<(SELECT state_version FROM tasks WHERE id=?)",a.taskId,a.taskId);
    runtime.store.run("UPDATE notifications SET status='handled' WHERE task_id=?",b.taskId);
    runtime.store.run("UPDATE notifications SET status='pending',decision_id=NULL WHERE task_id=? AND status!='handled'",a.taskId);
    const notificationA=runtime.store.get("SELECT id FROM notifications WHERE task_id=? AND status='pending'",a.taskId)!;
    finishLate=()=>{finishLate=()=>{};runtime.tasks.finish(attemptB.attemptId,attemptB.generation,{type:'completed',result:{summary:'B done',artifactIds:[]}});};
    await runtime.send({scope,text:user?'Status?':'Report the task result',storeUserMessage:user,...(user?{}:{ingressKey:'notification:'+notificationA.id})},{execute:false,writeMemory:false},{timeoutMs:3000});
    const notificationB=runtime.store.get("SELECT n.status,n.decision_id FROM notifications n JOIN tasks t ON t.id=n.task_id WHERE n.task_id=? AND n.task_state_version=t.state_version",b.taskId)!;
    expect(runtime.store.task(b.taskId)?.state).toBe('completed');
    if(claimed){
      expect(notificationB.status).toBe('handled');
      expect(prompts.at(-1)).toContain(b.taskId);
      const turn=runtime.store.get('SELECT notification_ids_json FROM conversation_decisions WHERE id=?',String(notificationB.decision_id))!;
      const lateId=runtime.store.get("SELECT n.id FROM notifications n JOIN tasks t ON t.id=n.task_id WHERE n.task_id=? AND n.task_state_version=t.state_version",b.taskId)!.id;
      expect(JSON.parse(String(turn.notification_ids_json))).toEqual(expect.arrayContaining([notificationA.id,lateId]));
      expect(runtime.store.all("SELECT id FROM notifications WHERE status!='handled'")).toHaveLength(0);
    }else expect(notificationB.status).toBe('pending');
  }finally{await runtime.close();(history as any).db.close();HistoryDB.evict(root,'a');rmSync(root,{recursive:true,force:true});}
});
