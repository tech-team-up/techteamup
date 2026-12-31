// Tools that need something set up on this install before they can work, and what each says where it isn't.
//
// The one rule for all of them (mcp.js): a tool is never offered as if it worked where its set-up is
// missing. Its description then opens by saying so with what to do instead, or, when there is nothing
// useful to say, it is left out of the list. A call to it all the same (an agent keeps the list it read
// when it started) is answered in words with that same advice, never an unknown-tool error, and is no
// fault in the app's error log. Each is judged for the agent calling, at every call, so set-up added later
// works at once. A new tool that depends on set-up belongs here, and in test/tool-setup.test.js.
//
//   on(agent)   whether it works for that agent ('main', or an added agent's key)
//   why(agent)  what is missing, one sentence
//   instead     what to do about it
//   nothing     what did not happen, for the refusal
//   hide        true = left out of the list where it isn't set up
//   partly      true = the rest of the tool works, so calls go ahead
const noConnect = (connect) => ({
  on: () => !!connect,
  why: () => 'This install has no systems of its own to connect (CONNECT_COMMAND).',
  instead: 'For a system that gives out a key, use key_request with the steps for getting it. For one that is only a website, use browser_sign_in where you have it.',
  hide: true,
});
export function toolNeeds({ keyAsks = null, gate = null, signIns = null, whatsapp = null, hasBrowser = () => false, connect = null, repeats = null, workers = null }) {
  const key = {
    why: (agent) => keyAsks?.missing(agent) || 'TechTeamUp can\'t hand keys to you on this install.',
    instead: 'Look for the key in the password vault you already use, if you have one. If it isn\'t there, set the task Needs you, asking for it to be saved in that vault, or for an admin to put it in your own settings on the server under the name you will read it from. Never ask anyone to put a key, token or password in a chat, task, note, card or email.',
    nothing: 'Nothing was asked for.',
  };
  return {
    key_request: { ...key, on: (agent) => !!keyAsks?.configured(agent) },
    // Keys given before the set-up was taken away are still in the agent's settings.
    keys_list: { ...key, on: (agent) => !!keyAsks && (keyAsks.configured(agent) || keyAsks.names(agent).length > 0), nothing: 'Nothing was looked up.', hide: true },
    action_request: {
      on: (agent) => !!gate?.canAsk(agent).length,
      why: () => 'No system is set up for approvals here, so there is nothing to ask for with this.',
      instead: 'For something you will do yourself once a person says yes, use task_update with status needs_you, context and action. An owner sets systems up in Admin settings > Approvals; once there is one, this works straight away.',
      nothing: 'Nothing was done.',
    },
    browser_sign_in: {
      on: (agent) => !!signIns && hasBrowser(agent),
      why: () => 'You have no browser here that a person can sign in to for you.',
      instead: 'Use a login from the password vault you already use, if you have one, or set the task Needs you saying which site you need to read and why. Never ask anyone for a password.',
      nothing: 'Nothing was asked for.',
      hide: true,
    },
    whatsapp_read: {
      on: () => !!whatsapp?.on,
      why: () => 'WhatsApp is not set up on this install.',
      instead: 'Ask the person to paste the message or attach a screenshot to the task.',
      nothing: 'Nothing was looked up.',
      hide: true,
    },
    connections: { ...noConnect(connect), nothing: 'Nothing was looked up.' },
    connection_request: { ...noConnect(connect), nothing: 'Nothing was asked for.' },
    task_repeat: {
      on: () => !!repeats?.on,
      why: () => 'TechTeamUp\'s own repeating jobs are switched off on this install (REPEATING_JOBS).',
      instead: 'Use a scheduled job of your own if you can make one. If you can\'t, say in your reply that work can\'t be repeated by itself here yet, and that an admin can switch it on.',
      nothing: 'Nothing was set up.',
      hide: true,
    },
    worker_attach: {
      on: () => !workers || !!workers.seesProcesses,
      why: () => 'TechTeamUp can\'t see processes on your machine from this install (PROCS_SSH_KEY).',
      instead: `${PROCESS_BY_HAND} Progress files and the heartbeats of hermes -z runs aren't read either: say how far it is in the task's summary. What follows holds where they can be.`,
      partly: true,
    },
  };
}

// Without the process bridge nothing tells the app that a process has ended.
export const PROCESS_BY_HAND = 'A background process you attach stays Running until you end it yourself with worker_update (status finished or failed).';

// The opening of the description where it isn't set up, and the answer to a call.
export const notSetUp = (need, agent) => `Not set up here, so don't call it. ${need.why(agent)} ${need.instead}`;
export const partlySetUp = (need, agent, description) => `Not all set up here. ${need.why(agent)} ${need.instead}\n\n${description}`;
export const notSetUpRefusal = (need, agent) => `${need.why(agent)} ${need.nothing} ${need.instead}`;
