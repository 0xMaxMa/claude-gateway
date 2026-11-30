import {EventEmitter} from 'events';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {randomUUID} from 'crypto';
import {AgentOrchestrationRuntime} from '../../../src/orchestration/runtime';
import {MAX_SCREENSHOT_BASE64} from '../../../src/orchestration/gateway-tasks/computer';
import {SessionStore} from '../../../src/session/store';
import {HistoryDB} from '../../../src/history/db';
import type {SessionProcess} from '../../../src/session/process';
import type {AgentConfig,GatewayConfig} from '../../../src/types';

// A computer screenshot rides on the same request as the resumed transcript, but is attached
// only after the CLI session is chosen; the size ladder must count it when it decides.
test.each([['computer',true],['ordinary worker',false]] as const)('a %s task reporting this turn is reserved in the resume size check',async(_label,computer)=>{
 const root=mkdtempSync(join(tmpdir(),'screenshot-reserve-')),dir=join(root,'a'),workspace=join(dir,'workspace');
 mkdirSync(workspace,{recursive:true});writeFileSync(join(workspace,'CLAUDE.md'),'Identity');
 const agent={id:'a',description:'fixture',env:'',workspace,claude:{model:'fixture',extraFlags:[]}} as AgentConfig;
 const gateway={gateway:{orchestration:true,headless:true},agents:[agent]} as GatewayConfig;
 const sessions=new SessionStore(root),history=HistoryDB.forAgent(root,'a'),sid=randomUUID();
 await sessions.ensureApiSession('a','chat',sid);
 const runtime=await AgentOrchestrationRuntime.open(agent,gateway,dir,sessions,history,{
  createAgentSession:async()=>Object.assign(new EventEmitter(),{start:async()=>{},stop:async()=>{},sendMessage:function(this:EventEmitter){
   this.emit('output',JSON.stringify({type:'result',result:'{"display_text":"Seen."}'}));
  }}) as unknown as SessionProcess,releaseAgentSession:async()=>{},
 });
 const scope={agentId:'a',agentSessionId:sid,source:'api' as const,accountId:'owner',chatId:'chat',threadKey:'',principalId:'owner'};
 const resolve=jest.spyOn((runtime as any).cliSessions,'resolve');
 try{
  const input=runtime.store.acceptInput({scope,text:'Search'}),decision=runtime.decisions.begin(input.conversationId,'owner',[input.inputId]);
  const task=runtime.tasks.spawn({...input,...decision,principalId:'owner',execute:true,writeMemory:false,actionId:'spawn'},{title:'Search',instructions:'Search',targetProfile:'default-worker'});
  const attempt=runtime.tasks.claim(task.taskId)!;
  runtime.tasks.finish(attempt.attemptId,attempt.generation,{type:'completed',result:{summary:'Step settled',artifactIds:[]}});
  const settled=runtime.store.task(task.taskId)!;
  runtime.store.transaction(()=>{settled.state='waiting_input';if(computer)settled.gatewayTarget={adapter:'computer',sessionId:'device',name:'Computer'};runtime.store.saveTask(settled,settled.stateVersion);runtime.store.run('UPDATE notifications SET task_state_version=? WHERE task_id=?',settled.stateVersion,task.taskId);});
  runtime.decisions.finish(decision,'Working');
  runtime.store.run("UPDATE notifications SET status='pending',decision_id=NULL WHERE task_id=?",task.taskId);
  const notification=runtime.store.get('SELECT id FROM notifications WHERE task_id=?',task.taskId)!;
  resolve.mockClear();
  await runtime.send({scope,text:'Report',storeUserMessage:false,ingressKey:'notification:'+notification.id},{execute:false,writeMemory:false},{timeoutMs:3000});
  expect(resolve).toHaveBeenCalled();
  expect(resolve.mock.calls[0][3]).toBe(computer?MAX_SCREENSHOT_BASE64:0);
 }finally{resolve.mockRestore();await runtime.close();(history as any).db.close();HistoryDB.evict(root,'a');rmSync(root,{recursive:true,force:true});}
});
