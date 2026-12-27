// Display names: the account owner's own name (My settings) and the main agent's (Admin settings >
// Agents). Both are read from the database each time they are used (readNamesFrom), so a change shows
// at once; until then, and with none given, they read as below.
//
// With several agents, a request about one task names the agent that works it (withAgentName, set for
// every /t/<ref>... request and the voice service's calls about a task); words not about one task use
// names.agents: the one agent's name, or a word for them all.
import { AsyncLocalStorage } from 'node:async_hooks';
import { refPattern } from './refs.js';

const reads = { owner: () => '', assistant: () => '', several: () => false };
const agentHere = new AsyncLocalStorage();
export const names = {
  get owner() {
    return reads.owner() || 'the owner';
  },
  get assistant() {
    return agentHere.getStore()?.name || reads.assistant() || 'Assistant';
  },
  // Whether more than one agent is connected to the workspace (for a member allowed only one: no).
  get several() {
    return agentHere.getStore()?.only ? false : !!reads.several();
  },
  // Where no one task is meant: the agent's name with one agent, else "your agents".
  get agents() {
    return reads.several() ? 'your agents' : names.assistant;
  },
  baseUrl: '',
};

// Runs fn with names.assistant reading as this agent's name (the agent working the task in hand).
// only: it is the one agent the person looking may use, so nothing names "your agents".
export const withAgentName = (name, fn, { only = false } = {}) => (name ? agentHere.run({ name: String(name), only: !!only || !!agentHere.getStore()?.only }, fn) : fn());

export function setNames({ baseUrl } = {}) {
  if (baseUrl) names.baseUrl = baseUrl;
}

// Where the names come from: functions returning the current name ('' when none).
export function readNamesFrom({ owner, assistant, several } = {}) {
  if (owner) reads.owner = owner;
  if (assistant) reads.assistant = assistant;
  if (several) reads.several = several;
}

// Task refs (SYS-12, SYS-12/1) are never shown: a known one reads as the task's title. One inside
// an address (a link to /t/SYS-12, ?ref=SYS-12) is left alone, so the link still works.
const REFS = refPattern((ref) => `(?<![/=#?&\\w-])(${ref})(?:/\\d+)?\\b`, 'g');
export function refsToTitles(text, title) {
  return String(text ?? '').replace(REFS(), (m, ref) => {
    const t = title(ref);
    return t ? `“${t}”` : m;
  });
}
