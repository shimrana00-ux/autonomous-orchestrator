export class CircuitOpenError extends Error {
 constructor(skill,retryAt){super(`Circuit breaker is open for skill "${skill}". Retry after ${new Date(retryAt).toISOString()}.`);this.name="CircuitOpenError";this.code="CIRCUIT_OPEN";this.retryAt=retryAt;}
}
export class CircuitBreaker {
 constructor({failureThreshold=5,resetTimeoutMs=30000,clock=()=>Date.now()}={}){
  if(!Number.isInteger(failureThreshold)||failureThreshold<1||failureThreshold>100)throw new RangeError("failureThreshold must be an integer from 1 to 100.");
  if(!Number.isFinite(resetTimeoutMs)||resetTimeoutMs<1000||resetTimeoutMs>3600000)throw new RangeError("resetTimeoutMs must be between 1000 and 3600000.");
  this.failureThreshold=failureThreshold;this.resetTimeoutMs=resetTimeoutMs;this.clock=clock;this.state="closed";this.failures=0;this.openedAt=null;this.probeInFlight=false;
 }
 get retryAt(){return this.state==="open"?this.openedAt+this.resetTimeoutMs:null;}
 canExecute(){if(this.state==="closed")return true;if(this.state==="open"&&this.clock()>=this.retryAt){this.state="half-open";this.probeInFlight=false;}if(this.state==="half-open"&&!this.probeInFlight){this.probeInFlight=true;return true;}return false;}
 recordSuccess(){this.state="closed";this.failures=0;this.openedAt=null;this.probeInFlight=false;}
 recordFailure(){this.failures++;if(this.state==="half-open"||this.failures>=this.failureThreshold){this.state="open";this.openedAt=this.clock();this.probeInFlight=false;}}
 snapshot(){return {state:this.state,failures:this.failures,retryAt:this.retryAt};}
}
