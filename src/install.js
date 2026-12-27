// The install's own settings as one plain object. Worker threads start with fresh modules, so the
// threads that work things out for the app (run owners, routine costs, the Usage report) are given
// these with every job and apply them first: the agent the add-on bridges call this app's own, the
// clock, the names, the older account labels and the workspace keys a ref can have.
import { appClock, setClock } from './clock.js';
import { names, readNamesFrom } from './names.js';
import { selfAgent, setSelfAgent } from './self.js';
import { accountAliasesNow, setAccountAliases } from './accounts.js';
import { noteKeys, otherKeys } from './refs.js';

export function installSnapshot() {
  return { self: selfAgent.id, clock: { ...appClock }, owner: names.owner, assistant: names.assistant, aliases: accountAliasesNow(), keys: otherKeys() };
}

export function applyInstall(s) {
  if (!s) return;
  setSelfAgent(s.self);
  setClock(s.clock);
  readNamesFrom({ owner: () => s.owner, assistant: () => s.assistant });
  setAccountAliases(s.aliases);
  noteKeys(s.keys || []);
}
