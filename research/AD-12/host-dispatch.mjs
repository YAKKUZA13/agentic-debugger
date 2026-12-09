// Inputs are owner-selected, correlated evidence for one attempt. Missing events stay unknown.
const beforeDispatch = new Set(['unavailable', 'denied', 'approval-timeout']);
const transportFailures = new Set(['TRANSPORT_TIMEOUT', 'TRANSPORT_DISCONNECTED']);
const safeJobId = /^job-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function assessDispatch({ hostDispatch, hostOutcome, transportCode, serverOutcome, jobId } = {}) {
  const dispatched = hostDispatch === true ? 'confirmed' : hostDispatch === false ? 'not-dispatched' : 'unknown';
  const checkpoint = safeJobId.test(jobId ?? '') ? { jobId } : null;
  let outcome = 'unknown';
  if (hostDispatch === false && beforeDispatch.has(hostOutcome) && serverOutcome === undefined && transportCode === undefined) {
    outcome = 'host-' + hostOutcome;
  } else if (hostDispatch !== false && serverOutcome === 'TIMEOUT') {
    outcome = 'server-timeout';
  } else if (hostDispatch !== false && transportFailures.has(transportCode)) {
    outcome = transportCode === 'TRANSPORT_DISCONNECTED' ? 'transport-disconnected' : 'transport-timeout';
  }
  return { outcome, dispatched, checkpoint };
}
