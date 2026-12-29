import { createStep, createWorkflow } from '@mastra/core/workflows';
import { Mastra } from '@mastra/core';
import { InMemoryStore } from '@mastra/core/storage';
import { z } from 'zod/v4';

export const entered: string[] = [];

const before = createStep({
  id: 'before',
  inputSchema: z.object({ n: z.number() }),
  outputSchema: z.object({ n: z.number() }),
  execute: async ({ inputData }) => { entered.push('before'); return { n: inputData.n }; },
});

const after = createStep({
  id: 'after',
  inputSchema: z.any(),
  outputSchema: z.object({ done: z.string() }),
  execute: async ({ inputData }) => {
    entered.push(`after(${JSON.stringify(inputData ?? null)})`);
    return { done: 'done' };
  },
});

const gate = createStep({
  id: 'gate',
  inputSchema: z.any(),
  outputSchema: z.object({ n: z.number() }),
  resumeSchema: z.object({ approved: z.boolean() }),
  suspendSchema: z.object({ why: z.string() }),
  execute: async ({ resumeData, suspend }) => {
    entered.push(`gate(${JSON.stringify(resumeData ?? null)})`);
    if (resumeData === undefined) return await suspend({ why: 'need-approval' });
    return { n: 1 };
  },
});

const wf = createWorkflow({ id: 'canceled', inputSchema: z.object({ n: z.number() }), outputSchema: z.any() })
  .then(before)
  .then(gate)
  .then(after)
  .commit();

const mastra = new Mastra({ workflows: { canceled: wf }, storage: new InMemoryStore() });
const workflow = mastra.getWorkflow('canceled') as any;

const statuses = (snap: any) =>
  JSON.stringify(Object.fromEntries(
    Object.entries(snap?.context ?? {}).filter(([k]) => k !== 'input').map(([k, v]: any) => [k, v?.status]),
  ));
const stepKeys = (snap: any) =>
  JSON.stringify(Object.keys(snap?.context ?? {}).filter((k: string) => k !== 'input'));
const msg = (e: any) => String(e?.message ?? e).slice(0, 140);

let defects = 0;
let unexpected = 0;
const expectDefect = (cond: boolean, label: string) => {
  if (cond) defects++; else unexpected++;
  console.log(`    ${cond ? 'CONFIRMED' : 'NOT REPRODUCED'}  ${label}`);
};
const expectHealthy = (cond: boolean, label: string) => {
  if (!cond) unexpected++;
  console.log(`    ${cond ? 'OK        ' : 'UNEXPECTED'}  ${label}`);
};

console.log('core version =', (await import('@mastra/core/package.json', { with: { type: 'json' } })).default.version);
console.log('workflow     = before -> gate (suspends) -> after');
console.log('');

async function canceled(runId: string) {
  const run = await workflow.createRun({ runId });
  entered.length = 0;
  const first: any = await run.start({ inputData: { n: 1 } });
  const stored: any = await run.runStorage.loadFull();
  console.log(`    start -> ${first?.status}; stored steps = ${stepKeys(stored)}`);
  await run.cancel();
  const ac: any = await run.runStorage.loadFull();
  console.log(`    cancel -> ${ac?.status}; stored steps = ${stepKeys(ac)}`);
  console.log(`    handle.abortController.signal.aborted = ${run.abortController.signal.aborted}`);
  return run;
}

// --- defect 1: start() on the same handle wipes the stored run ---
console.log('--- defect 1: SAME handle after cancel(), then start() ---');
{
  const run = await canceled('d1');
  entered.length = 0;
  let result: any = null, threw: any = null;
  try { result = await run.start({ inputData: { n: 2 } }); } catch (e) { threw = e; }
  const snap: any = await run.runStorage.loadFull();
  console.log(`    start() -> ${threw ? 'THREW ' + msg(threw) : result?.status}   entered = ${JSON.stringify(entered)}`);
  console.log(`    stored steps = ${stepKeys(snap)}   run status = ${snap?.status}`);

  expectDefect(threw === null, 'start() resolves instead of throwing');
  expectDefect(result?.status === 'canceled', "it reports status 'canceled' with no error");
  expectDefect(entered.length === 0, 'no step ran');
  expectDefect(stepKeys(snap) === '[]', 'every recorded step result is gone from storage');

  const fresh = await workflow.createRun({ runId: 'd1' });
  let r2: any = null, t2: any = null;
  try { r2 = await fresh.resume({ step: 'gate', resumeData: { approved: true } }); } catch (e) { t2 = e; }
  console.log(`    fresh resume({ step: 'gate' }) -> ${t2 ? 'THREW ' + msg(t2) : r2?.status}`);
  expectDefect(t2 !== null, 'the suspended approval can no longer be resumed');
}
console.log('');

// --- defect 2: timeTravel() on the same handle leaves a step running forever ---
console.log('--- defect 2: SAME handle after cancel(), then timeTravel() ---');
{
  const run = await canceled('d2');
  entered.length = 0;
  let result: any = null, threw: any = null;
  try { result = await run.timeTravel({ step: 'after' }); } catch (e) { threw = e; }
  const snap: any = await run.runStorage.loadFull();
  console.log(`    timeTravel() -> ${threw ? 'THREW ' + msg(threw) : result?.status}   entered = ${JSON.stringify(entered)}`);
  console.log(`    stored ${statuses(snap)}   run status = ${snap?.status}`);

  expectDefect(threw === null, 'timeTravel() resolves instead of throwing');
  expectDefect(result?.status === 'canceled', "it reports status 'canceled' with no error");
  expectDefect(entered.length === 0, 'no step ran');
  expectDefect(snap?.context?.after?.status === 'running', 'the target step is left recorded as running');
}
console.log('');

// --- control A: a fresh handle for the same runId works ---
console.log('--- control A: FRESH handle after cancel() ---');
{
  await canceled('c1');
  const fresh = await workflow.createRun({ runId: 'c1' });
  console.log(`    fresh handle aborted = ${fresh.abortController.signal.aborted}`);
  entered.length = 0;
  let result: any = null, threw: any = null;
  try { result = await fresh.timeTravel({ step: 'after' }); } catch (e) { threw = e; }
  console.log(`    timeTravel() -> ${threw ? 'THREW ' + msg(threw) : result?.status}   entered = ${JSON.stringify(entered)}`);
  expectHealthy(threw === null && result?.status === 'success', 'a fresh handle re-runs the target step');
  expectHealthy(entered.length === 1, 'the target step actually ran');
}
console.log('');

// --- control B: a handle that was never canceled is fine ---
console.log('--- control B: handle never canceled ---');
{
  const run = await workflow.createRun({ runId: 'c2' });
  entered.length = 0;
  const first: any = await run.start({ inputData: { n: 1 } });
  console.log(`    start -> ${first?.status}; aborted = ${run.abortController.signal.aborted}`);
  expectHealthy(first?.status === 'suspended', 'the run suspends normally');
  expectHealthy(run.abortController.signal.aborted === false, 'the handle is not aborted');
}
console.log('');

// --- control C: restart() on the same handle is refused ---
console.log('--- control C: SAME handle after cancel(), then restart() ---');
{
  const run = await canceled('c3');
  let threw: any = null;
  try { await run.restart(); } catch (e) { threw = e; }
  const snap: any = await run.runStorage.loadFull();
  console.log(`    restart() -> ${threw ? 'THREW ' + msg(threw) : 'resolved'}`);
  console.log(`    stored steps = ${stepKeys(snap)}`);
  expectHealthy(threw !== null, 'restart() is refused');
  expectHealthy(stepKeys(snap) === '["before","gate"]', 'restart() left the stored run intact');
}
console.log('');

console.log(`defects confirmed = ${defects}/9`);
console.log(`unexpected results = ${unexpected}`);
process.exit(0);
