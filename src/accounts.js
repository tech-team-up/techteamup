// The account names the nav usage badge uses (the usage bridge's display_name). Claude accounts are
// named by their email address. A host may have recorded the same account under older labels: an
// install lists those as aliases (meta 'account_aliases', a JSON object of label -> name, read at
// start), so older ledger rows still name the right account.
let accountAliases = {};
export function loadAccountAliases(db) {
  try {
    const v = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'account_aliases'").get()?.value || '{}');
    setAccountAliases(v);
  } catch {
    setAccountAliases({});
  }
}
export function setAccountAliases(map) {
  accountAliases = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}
// The one name a Claude account goes by. Agents record the same account under an older label, another
// agent's '<agent>:<label>' and its email, so everything that groups or labels by account goes
// through this.
export function claudeAccountId(label) {
  const a = String(label || '').replace(/^[a-z]+:/, ''); // other agents prefix the pool account with their id
  return (Object.hasOwn(accountAliases, a) && String(accountAliases[a])) || a;
}
export const accountAliasesNow = () => accountAliases;
