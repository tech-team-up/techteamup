// Step labels through the agent host's lean label bridge.
//
// Wording a run's steps is a small stateless job: up to 40 tool calls in, a JSON list of short
// labels out. Asked through the Hermes API server, every such request ran as a full agent turn
// carrying the whole system prompt (memory, user profile, skills index, project rules), every
// tool schema and the memory recall block: ~95k input tokens for a reply under 200, about 10%
// of all Claude use over two days. The host's forced command (a helper script
// on the agent's host, key LABEL_SSH_KEY) runs the same request through
// Hermes' one-shot mode with its own lean switches instead: same model, same instructions,
// same account pool and fallbacks, ~9k tokens. No credential reaches this app.
import { spawn } from '../../spawner.js'; // never from the app itself
import { describeEnd, endError, runSsh } from '../../bridge.js';

const unavailable = (msg) => Object.assign(new Error(`label model unavailable: ${msg}`), { modelUnavailable: true });
// The bridge could not run this request at all (too large, or text the command line can't carry):
// one bad item, not an outage, so the labeller fails just that session and carries on.
const refused = (msg) => Object.assign(new Error(`label request refused by the bridge: ${msg}`), { badRequest: true });

// Returns complete(system, user) -> the model's reply text. A failed or missing answer (model
// refused or rate-limited, host unreachable, no answer in time) throws with modelUnavailable set,
// which the labeller treats as an outage: the queue pauses and tries again, nothing is dropped.
// A request the bridge refuses (bad_request) throws with badRequest set instead: that item only.
export function sshLabelComplete({ host, key, model, provider, timeoutSec = 300, spawnImpl = spawn }) {
  return async (system, user) => {
    const input = JSON.stringify({ system, user, ...(model ? { model } : {}), ...(provider ? { provider } : {}) });
    const { out, end } = await runSsh(spawnImpl, ['-i', key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'label'], { stdio: ['pipe', 'pipe', 'pipe'], input, timeoutMs: timeoutSec * 1000, timeoutSec });
    if (end.error) throw await endError(end.error.message, end, { make: unavailable });
    if (end.timedOut) throw unavailable(`no answer from the label bridge within ${timeoutSec}s`);
    let d;
    try {
      d = JSON.parse(out.toString('utf8'));
    } catch {
      throw await endError(`label model unavailable: label bridge answered ${describeEnd(end)} with no usable reply`, end, { make: (m) => Object.assign(new Error(m), { modelUnavailable: true }) });
    }
    if (d.bad_request) throw refused(d.error || 'bad request');
    if (d.failed || !String(d.content || '').trim()) throw unavailable(d.error || 'empty reply');
    return String(d.content);
  };
}
