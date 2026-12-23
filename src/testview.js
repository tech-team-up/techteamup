import { AsyncLocalStorage } from 'node:async_hooks';

// Test tasks: throwaway tasks an automated live check files and drives (task_create
// test=true). The owner never sees them: they are left out of every list, count, badge and alert,
// so a check never puts a card in the owner's Needs you or review queue or buzzes their phone.
// A browser the check signs in with opts in to see them (GET /tests/view?on=1 sets the cookie),
// so the check can still tap them on the real lists. Anything outside a request (alerts, voice,
// background work) sees them hidden.
const view = new AsyncLocalStorage();
export const TESTS_COOKIE = 'ttu_tests';
export const showTests = () => view.getStore()?.tests === true;
export const withTests = (on, fn) => view.run({ tests: !!on }, fn);
// The SQL that leaves test and deleted tasks out (alias = the tasks table's alias), or nothing in a test view.
export const notTest = (alias = 't') => `${showTests() ? '1 = 1' : `COALESCE(${alias}.test, 0) = 0`} AND ${alias}.deleted_at IS NULL`;
// A task nothing may start, tell anyone about or list: a test task, or one a person deleted (manage.js).
export const isHidden = (t) => !!(t?.test || t?.deleted_at);
