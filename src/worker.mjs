import { randomUUID } from "node:crypto";
import { CircuitBreaker, CircuitOpenError } from "./circuit-breaker.mjs";
import { createStructuredLogger } from "./observability.mjs";
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export class WorkerRuntime {
 constructor({queue,registry,workerId=`worker-${randomUUID()}`,tenantId=process.env.TENANT_ID||"eleanor-ridge",leaseSeconds=60,pollIntervalMs=1500,heartbeatIntervalMs=15000,circuitFailureThreshold=5,circuitResetTimeoutMs=30000,logger=createStructuredLogger({service:"eleanor-ridge-worker"}),clock=()=>Date.now(),telemetry=null,tracer=null,logger=createStructuredLogger({service:"eleanor-ridge-worker"})}={}){
  if(!queue||!registry)throw new Error("queue and registry are required.");
  this.queue=queue;this.registry=registry;this.workerId=workerId;this.tenantId=tenantId;this.leaseSeconds=Math.max(15,Math.min(900,leaseSeconds));this.pollIntervalMs=Math.max(100,pollIntervalMs);this.heartbeatIntervalMs=Math.max(5000,heartbeatIntervalMs);
  this.circuitFailureThreshold=circuitFailureThreshold;this.circuitResetTimeoutMs=circuitResetTimeoutMs;this.circuits=new Map();this.logger=logger;this.clock=clock;this.telemetry=telemetry;this.tracer=tracer;this.stopping=false;this.running=false;this.currentTask=null;this.startedAt=new Date(this.clock()).toISOString();this.lastTaskId=null;this.lastTaskOutcome=null;this.heartbeatTimer=null;this.heartbeatBusy=false;
 }
 circuitFor(skill){if(!this.circuits.has(skill))this.circuits.set(skill,new CircuitBreaker({failureThreshold:this.circuitFailureThreshold,resetTimeoutMs:this.circuitResetTimeoutMs,clock:this.clock}));return this.circuits.get(skill);}
 async register(){const skills=this.registry.list().map(s=>s.name);if(!skills.length)throw new Error("A worker must register at least one executable skill.");const registered=await this.queue.registerAgent({id:this.workerId,role:"autonomous-worker",skills,tenantId:this.tenantId});await this.heartbeat("online");return registered;}
 async heartbeat(status=this.stopping?"draining":(this.currentTask?"busy":"online")){
  if(typeof this.queue.heartbeatWorker!=="function"||this.heartbeatBusy)return null;this.heartbeatBusy=true;
  try{const result=await this.queue.heartbeatWorker({workerId:this.workerId,tenantId:this.tenantId,status,skills:this.registry.list().map(s=>s.name),currentTaskId:this.currentTask?.id??null,lastTaskId:this.lastTaskId,lastTaskOutcome:this.lastTaskOutcome,startedAt:this.startedAt,metadata:{runtime:"worker-runtime",traceId:this.currentTask?.traceId??null,circuitBreakers:Object.fromEntries([...this.circuits].map(([n,b])=>[n,b.snapshot()]))}});this.telemetry?.recordHeartbeat(true);return result;}
  catch(error){this.telemetry?.recordHeartbeat(false);this.logger.error?.("Worker heartbeat failed",{workerId:this.workerId,error:error.message});return null;}finally{this.heartbeatBusy=false;}
 }
 async runOnce(){
  const task=await this.queue.claimTask({workerId:this.workerId,leaseSeconds:this.leaseSeconds,tenantId:this.tenantId});if(!task)return {claimed:false};
  const leaseToken=task.lease_token;const traceId=task.trace_id||randomUUID().replaceAll("-","");const taskStartedAt=this.clock();const taskSpan=this.tracer?.startSpan({traceId,parentSpanId:task.trace_parent_span_id,name:"worker.task "+task.skill,kind:1,attributes:{"messaging.operation":"process","messaging.destination.name":task.skill,"eleanor.task.id":task.id,"eleanor.worker.id":this.workerId}});const queueWaitMs=task.created_at?Math.max(0,taskStartedAt-new Date(task.created_at).getTime()):null;if(!leaseToken)throw new Error("Claimed task did not include a lease token.");this.telemetry?.recordClaim(task.skill,queueWaitMs);this.currentTask={id:task.id,leaseToken,traceId,spanId:taskSpan?.spanId??null};await this.heartbeat("busy");
  const skill=this.registry.get(task.skill);const circuitKey=skill?.providerKey||task.skill;const breaker=this.circuitFor(circuitKey);
  let probeToken=null,distributedPermit=null,coordinationError=null;
  if(skill&&typeof this.queue.acquireCircuitPermit==="function"){
   try{
    distributedPermit=await this.queue.acquireCircuitPermit({skill:circuitKey,workerId:this.workerId,tenantId:this.tenantId,failureThreshold:this.circuitFailureThreshold,resetTimeoutMs:this.circuitResetTimeoutMs,probeLeaseSeconds:Math.max(30,Math.min(900,this.leaseSeconds*2))});
    probeToken=distributedPermit?.probe_token??null;
   }catch(error){coordinationError=error;this.logger.error?.("Distributed circuit coordination unavailable; refusing provider execution",{taskId:task.id,traceId,skill:task.skill,error:error.message});}
  }
  const permitted=skill&&(typeof this.queue.acquireCircuitPermit==="function"?!coordinationError&&distributedPermit?.allowed===true:breaker.canExecute());if(skill&&!permitted)this.telemetry?.recordCircuitDenied();
  if(!skill||!permitted){
   const retryAt=distributedPermit?.retry_at?new Date(distributedPermit.retry_at).getTime():breaker.retryAt;
   const error=!skill?new Error(`Worker does not have registered skill: ${task.skill}`):coordinationError||new CircuitOpenError(task.skill,retryAt);
   const retryAfterSeconds=Math.max(1,Math.min(3600,Math.ceil(((retryAt??(this.clock()+5000))-this.clock())/1000)));const settled=skill&&typeof this.queue.deferTaskForCircuit==="function"?await this.queue.deferTaskForCircuit({taskId:task.id,workerId:this.workerId,leaseToken,tenantId:this.tenantId,retryAfterSeconds}):await this.queue.failTask({taskId:task.id,workerId:this.workerId,leaseToken,tenantId:this.tenantId,error:error.message,failureClass:skill?"circuit_open":"unsupported_skill"});
   this.currentTask=null;this.lastTaskId=task.id;this.lastTaskOutcome=skill?(coordinationError?"circuit-coordination-unavailable":"circuit-open"):"unsupported-skill";this.telemetry?.recordTask(skill?"deferred":"unsupported",task.skill,0);taskSpan?.end({attributes:{"eleanor.task.outcome":this.lastTaskOutcome},statusCode:skill?1:2,statusMessage:skill?"":"unsupported skill"});await this.heartbeat(this.stopping?"draining":"online");
   if(skill)this.logger.warn?.("Skill execution deferred by shared circuit breaker",{taskId:task.id,traceId,skill:task.skill,state:distributedPermit?.state??"unavailable",retryAt});
   return {claimed:true,settled:Boolean(settled),taskId:task.id,traceId,outcome:this.lastTaskOutcome};
  }
  let leaseLost=false,renewBusy=false;const timer=setInterval(async()=>{if(renewBusy||leaseLost)return;renewBusy=true;try{if(!await this.queue.renewTask({taskId:task.id,workerId:this.workerId,leaseToken,leaseSeconds:this.leaseSeconds,tenantId:this.tenantId})){leaseLost=true;this.telemetry?.recordLeaseRenewalFailure();}}catch(error){leaseLost=true;this.telemetry?.recordLeaseRenewalFailure();this.logger.error?.("Worker lease renewal failed",{taskId:task.id,traceId,workerId:this.workerId,error:error.message});}finally{renewBusy=false;}},Math.max(5000,Math.floor(this.leaseSeconds*1000/3)));timer.unref?.();
  try{
   const result=await skill.handler(task.input??{},{taskId:task.id,traceId,parentSpanId:taskSpan?.spanId??null,workerId:this.workerId,tenantId:this.tenantId});if(leaseLost){this.lastTaskOutcome="lease-lost";this.telemetry?.recordTask("leaseLost",task.skill,this.clock()-taskStartedAt);return {claimed:true,settled:false,taskId:task.id,traceId,outcome:"lease-lost"};}
   const settled=await this.queue.completeTask({taskId:task.id,workerId:this.workerId,leaseToken,tenantId:this.tenantId,result});if(settled){if(typeof this.queue.recordCircuitSuccess==="function")await this.queue.recordCircuitSuccess({skill:circuitKey,probeToken,tenantId:this.tenantId});else breaker.recordSuccess();}this.lastTaskOutcome=settled?"completed":"lease-lost";this.telemetry?.recordTask(settled?"completed":"leaseLost",task.skill,this.clock()-taskStartedAt);return {claimed:true,settled:Boolean(settled),taskId:task.id,traceId,outcome:this.lastTaskOutcome};
  }catch(error){
   if(leaseLost){this.lastTaskOutcome="lease-lost";this.telemetry?.recordTask("leaseLost",task.skill,this.clock()-taskStartedAt);return {claimed:true,settled:false,taskId:task.id,outcome:"lease-lost"};}
   if(typeof this.queue.recordCircuitFailure==="function"){
    try{await this.queue.recordCircuitFailure({skill:circuitKey,probeToken,failureThreshold:this.circuitFailureThreshold,resetTimeoutMs:this.circuitResetTimeoutMs,tenantId:this.tenantId});}
    catch(circuitError){this.logger.error?.("Failed to persist distributed circuit failure",{taskId:task.id,traceId,skill:task.skill,error:circuitError.message});}
   }else breaker.recordFailure();
   const failureClass=error?.retryable===false?"permanent":"execution";
   const settled=await this.queue.failTask({taskId:task.id,workerId:this.workerId,leaseToken,tenantId:this.tenantId,error:error instanceof Error?error.message:String(error),failureClass});
   this.lastTaskOutcome=settled?"failed":"lease-lost";this.telemetry?.recordTask(settled?"failed":"leaseLost",task.skill,this.clock()-taskStartedAt);if((typeof this.queue.acquireCircuitPermit==="function"&&probeToken)||breaker.snapshot().state==="open")this.logger.error?.("Shared provider circuit breaker failure recorded",{taskId:task.id,traceId,skill:task.skill,provider:circuitKey,...breaker.snapshot()});
   return {claimed:true,settled:Boolean(settled),taskId:task.id,outcome:this.lastTaskOutcome};
  }finally{clearInterval(timer);this.currentTask=null;this.lastTaskId=task.id;if(leaseLost)this.lastTaskOutcome="lease-lost";taskSpan?.end({attributes:{"eleanor.task.outcome":this.lastTaskOutcome||"unknown"},statusCode:this.lastTaskOutcome==="completed"?1:2,statusMessage:this.lastTaskOutcome==="completed"?"":this.lastTaskOutcome||"task outcome unknown"});await this.heartbeat(this.stopping?"draining":"online");}
 }
 async start(){if(this.running)return;this.stopping=false;this.running=true;try{await this.register();this.heartbeatTimer=setInterval(()=>{void this.heartbeat();},this.heartbeatIntervalMs);this.heartbeatTimer.unref?.();this.logger.info?.("Worker registered",{workerId:this.workerId,skills:this.registry.list().map(s=>s.name)});while(!this.stopping){try{const result=await this.runOnce();if(!result.claimed)await sleep(this.pollIntervalMs);else this.logger.info?.("Worker task outcome",result);}catch(error){this.logger.error?.("Worker loop error",{workerId:this.workerId,error:error.message});await sleep(this.pollIntervalMs);}}}finally{if(this.heartbeatTimer)clearInterval(this.heartbeatTimer);this.heartbeatTimer=null;this.running=false;await this.heartbeat("draining");}}
 stop(){this.stopping=true;void this.heartbeat("draining");}
}
